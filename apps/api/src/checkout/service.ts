import { appendSystemMessage } from "../chat/service.js";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { CheckoutCreateInput, CheckoutCreatedReceipt, CheckoutPreviewDTO, CheckoutPreviewInput, DemoConfirmInput, DemoPaymentReceipt, PaymentAttemptReceipt } from "@marketplace/shared";
import { Prisma, type CartItem, type CheckoutOrder } from "../generated/prisma/client.js";
import { db } from "../db.js";
import { writeStockNotifications } from "../notifications/stock.js";
import { runIdempotentOperation } from "../common/idempotency.js";
import { writeCheckoutStarted } from "../analytics-events/writers.js";
import { assertCommerceAvailable, lockCommerceAdmission } from "../platform-settings/maintenance.js";
import { buildSnapshot, canonical, checkPrices, decodeOptions, readQuoteSnapshot, reject, selectedOptionsSchema, type QuoteSnapshot } from "./snapshot.js";
import { canAdvance, commission, dbNow, discover, identity, lockCart, lockCatalog, lockIds, lockUsers, missing,
  type IdentityContext, type OperationContext, type Tx } from "./locks.js";
import { expiredRejection, expireLocked } from "./expiry.js";
export type { IdentityContext, OperationContext } from "./locks.js";
export { expireCheckoutIfDue, startCheckoutSweep, stopCheckoutSweep, sweepCheckoutExpiry } from "./expiry.js";

const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");
async function selected(tx: Tx, buyerId: string, sourceCartItemIds?: string[]) {
  const cart = await tx.cart.findUnique({ where: { userId: buyerId } });
  if (!cart) {
    if (sourceCartItemIds) throw missing();
    reject("CHECKOUT_SELECTION_EMPTY", "Виберіть товари в кошику.");
  }
  // Explicit Buy now scope never changes selection flags and never admits rows from another cart.
  const items = await tx.cartItem.findMany({ where: { cartId: cart.id,
    ...(sourceCartItemIds ? { id: { in: sourceCartItemIds } } : { isSelected: true }) }, orderBy: { id: "asc" } });
  if (sourceCartItemIds && items.length !== sourceCartItemIds.length) throw missing();
  if (!items.length) reject("CHECKOUT_SELECTION_EMPTY", "Виберіть товари в кошику.");
  return { cart, items };
}
function sameSelection(items: CartItem[], expected: { id: string; productId: string; variantId: string | null; quantity: number }[]) {
  if (items.length !== expected.length || items.some((item, index) => {
    const previous = expected[index]!;
    return item.id !== previous.id || item.productId !== previous.productId || item.variantId !== previous.variantId || item.quantity !== previous.quantity;
  })) reject("VERSION_CONFLICT", "Вибір у кошику змінився. Перегляньте замовлення ще раз.");
}
function assertCartVersion(actual: number, expected: number) {
  if (actual !== expected) reject("VERSION_CONFLICT", "Кошик змінився. Оновіть його та перегляньте замовлення.");
}
async function parent(tx: Tx, checkoutId: string, buyerId: string): Promise<CheckoutOrder> {
  await tx.$queryRaw`SELECT "id" FROM "CheckoutOrder" WHERE "id" = ${checkoutId}::uuid FOR UPDATE`;
  const checkout = await tx.checkoutOrder.findUnique({ where: { id: checkoutId } });
  if (!checkout || checkout.buyerId !== buyerId) throw missing();
  return checkout;
}
async function preflightParent(context: IdentityContext, checkoutId: string) {
  await identity(db, context);
  const checkout = await db.checkoutOrder.findUnique({ where: { id: checkoutId }, select: { buyerId: true } });
  if (!checkout || checkout.buyerId !== context.actorId) throw missing();
}
function pending(checkout: CheckoutOrder) {
  if (checkout.status !== "PENDING_PAYMENT" || checkout.successfulPaymentId !== null || checkout.paidAt !== null)
    reject("STATUS_CONFLICT", "Це замовлення вже не очікує оплати.");
}
export async function previewCheckout(context: IdentityContext, input: CheckoutPreviewInput): Promise<CheckoutPreviewDTO> {
  await identity(db, context);
  return db.$transaction(async tx => {
    await tx.$executeRaw`SET LOCAL transaction_timeout = '15s'`;
    const found = await selected(tx, context.actorId, input.sourceCartItemIds), refs = await discover(tx, found.items);
    await lockUsers(tx, context, refs);
    const maintenanceMode = await lockCommerceAdmission(tx);
    await identity(tx, context);
    assertCommerceAvailable(maintenanceMode);
    const rate = await commission(tx), source = await lockCatalog(tx, refs, found.items);
    const cart = await lockCart(tx, context, found.cart.id, found.items.map(row => row.id));
    assertCartVersion(cart.version, input.expectedCartVersion);
    const current = await selected(tx, context.actorId, input.sourceCartItemIds); sameSelection(current.items, found.items);
    const snapshot = buildSnapshot(current.items, source, input.delivery, rate, input.sourceCartItemIds);
    const now = await dbNow(tx), expiresAt = new Date(now.getTime() + 300000), token = randomBytes(32).toString("base64url");
    const quote = await tx.checkoutQuote.create({ data: { buyerId: context.actorId, sourceCartId: cart.id,
      cartVersion: cart.version, tokenHash: hashToken(token), snapshot: snapshot as Prisma.InputJsonValue, createdAt: now, expiresAt } });
    return { quoteId: quote.id, quoteToken: token, expiresAt: expiresAt.toISOString(), serverNow: now.toISOString(),
      cartId: cart.id, cartVersion: cart.version, currency: "UAH", delivery: snapshot.delivery, totalAmountMinor: snapshot.totalAmountMinor,
      ...(snapshot.sourceCartItemIds ? { sourceCartItemIds: snapshot.sourceCartItemIds } : {}),
      stores: snapshot.stores.map(store => ({ storeId: store.storeId, storeName: store.storeName, itemsSubtotalMinor: store.itemsSubtotalMinor,
        items: store.items.map(({ sourceCartItemId, ...line }) => ({ ...line, cartItemId: sourceCartItemId })) })) };
  }, { isolationLevel: "ReadCommitted", maxWait: 2000, timeout: 10000 });
}
export async function createCheckout(context: OperationContext, input: CheckoutCreateInput) {
  await identity(db, context);
  const preflight = await db.checkoutQuote.findUnique({ where: { id: input.quoteId }, select: { buyerId: true } });
  if (preflight && preflight.buyerId !== context.actorId) throw missing();
  return runIdempotentOperation({ actorUserId: context.actorId, scope: "CHECKOUT_CREATE", key: context.key,
    requestId: context.requestId, payload: input, execute: async (tx, claim) => {
      const discoveredQuote = await tx.checkoutQuote.findUnique({ where: { id: input.quoteId } });
      if (!discoveredQuote || discoveredQuote.buyerId !== context.actorId) throw missing();
      if (!timingSafeEqual(Buffer.from(discoveredQuote.tokenHash, "hex"), Buffer.from(hashToken(input.quoteToken), "hex"))) throw missing();
      const agreement = readQuoteSnapshot(discoveredQuote.snapshot), agreedLines = agreement.stores.flatMap(store => store.items);
      const refs = await discover(tx, agreedLines); await lockUsers(tx, context, refs);
      const maintenanceMode = await lockCommerceAdmission(tx);
      await identity(tx, context);
      assertCommerceAvailable(maintenanceMode);
      const rate = await commission(tx);
      await tx.$queryRaw`SELECT "id" FROM "CheckoutQuote" WHERE "id" = ${input.quoteId}::uuid FOR UPDATE`;
      const quote = await tx.checkoutQuote.findUnique({ where: { id: input.quoteId } });
      if (!quote || quote.buyerId !== context.actorId) throw missing();
      if (!timingSafeEqual(Buffer.from(quote.tokenHash, "hex"), Buffer.from(hashToken(input.quoteToken), "hex"))) throw missing();
      const used = await tx.checkoutOrder.findUnique({ where: { quoteId: quote.id }, select: { id: true } });
      if (used) reject("CHECKOUT_QUOTE_USED", "Це погодження вже використано.", { checkoutId: used.id });
      if (await dbNow(tx) >= quote.expiresAt) reject("CHECKOUT_QUOTE_EXPIRED", "Строк попереднього перегляду завершився. Перегляньте замовлення знову.");
      const source = await lockCatalog(tx, refs, agreedLines);
      const cart = await lockCart(tx, context, quote.sourceCartId, agreedLines.map(line => line.sourceCartItemId));
      assertCartVersion(cart.version, quote.cartVersion);
      const current = await selected(tx, context.actorId, agreement.sourceCartItemIds);
      const expected = agreedLines.map(line => ({ id: line.sourceCartItemId, productId: line.productId, variantId: line.variantId, quantity: line.quantity })).sort((a, b) => a.id.localeCompare(b.id));
      sameSelection(current.items, expected);
      checkPrices(agreedLines, source);
      const rebuilt = buildSnapshot(current.items, source, agreement.delivery, rate, agreement.sourceCartItemIds);
      if (canonical(rebuilt) !== canonical(agreement)) reject("CHECKOUT_QUOTE_STALE", "Дані замовлення змінилися. Перегляньте їх знову.");
      const now = await dbNow(tx);
      if (now >= quote.expiresAt) reject("CHECKOUT_QUOTE_EXPIRED", "Строк попереднього перегляду завершився. Перегляньте замовлення знову.");
      const checkout = await tx.checkoutOrder.create({ data: { buyerId: context.actorId, quoteId: quote.id,
        sourceCartId: cart.id, totalAmountMinor: BigInt(agreement.totalAmountMinor), idempotencyKey: context.key,
        createdAt: now, expiresAt: new Date(now.getTime() + 1800000) } });
      await tx.checkoutDeliverySnapshot.create({ data: { checkoutOrderId: checkout.id, ...agreement.delivery } });
      for (const [index, group] of agreement.stores.entries()) {
        const order = await tx.storeOrder.create({ data: { checkoutOrderId: checkout.id, buyerId: context.actorId,
          storeId: group.storeId, storeNameSnapshot: group.storeName, publicNumber: `${checkout.publicNumber}-${index + 1}`,
          sequenceNumber: index + 1, itemsSubtotalMinor: BigInt(group.itemsSubtotalMinor), commissionRateBps: agreement.commission.rateBps,
          platformFeeMinor: BigInt(group.platformFeeMinor), sellerAmountMinor: BigInt(group.sellerAmountMinor) } });
        await tx.orderItem.createMany({ data: group.items.map(line => ({ ...line, storeOrderId: order.id, storeId: group.storeId,
          selectedOptions: { schemaVersion: 1, options: line.selectedOptions }, regularUnitPriceMinor: BigInt(line.regularUnitPriceMinor),
          unitPriceMinor: BigInt(line.unitPriceMinor), discountMinor: BigInt(line.discountMinor), lineTotalMinor: BigInt(line.lineTotalMinor) })) });
        await tx.orderStatusHistory.create({ data: { storeOrderId: order.id, toStatus: "PENDING_PAYMENT", actorType: "BUYER", actorUserId: context.actorId } });
        await appendSystemMessage(tx, { storeOrderId: order.id, type: "ORDER_CREATED", entityId: order.id, eventVersionOrId: "created", occurredAt: now });
        await writeCheckoutStarted(tx, context, { operationId: claim.recordId, storeId: group.storeId, checkoutOrderId: checkout.id });
      }
      const payment = await tx.payment.create({ data: { checkoutOrderId: checkout.id, totalAmountMinor: checkout.totalAmountMinor,
        idempotencyKey: `${claim.recordId}:initial` } });
      await tx.notification.create({ data: { recipientUserId: context.actorId, type: "CHECKOUT_CREATED", context: "BUYER",
        title: "Замовлення створено", body: "Підтвердьте оплату протягом 30 хвилин.",
        entityType: "CHECKOUT_ORDER", entityId: checkout.id, actionUrl: `/checkout/${checkout.id}`,
        deduplicationKey: `CHECKOUT_CREATED:${checkout.id}:${context.actorId}` } });
      const receipt: CheckoutCreatedReceipt = { checkoutId: checkout.id, checkoutPublicNumber: checkout.publicNumber.toString(),
        paymentId: payment.id, expiresAt: checkout.expiresAt.toISOString() };
      return { status: 201, body: { data: receipt } };
    } });
}
export async function retryPayment(context: OperationContext, checkoutId: string) {
  await preflightParent(context, checkoutId);
  return runIdempotentOperation({ actorUserId: context.actorId, scope: "CHECKOUT_PAYMENT_RETRY", key: context.key,
    requestId: context.requestId, payload: { checkoutId }, execute: async (tx, claim) => {
      await lockUsers(tx, context);
      const maintenanceMode = await lockCommerceAdmission(tx);
      const checkout = await parent(tx, checkoutId, context.actorId);
      await identity(tx, context);
      if (await expireLocked(tx, checkout)) return expiredRejection();
      assertCommerceAvailable(maintenanceMode);
      pending(checkout);
      const latest = await tx.payment.findFirst({ where: { checkoutOrderId: checkout.id }, orderBy: { publicNumber: "desc" } });
      const openAttempt = await tx.payment.findFirst({ where: { checkoutOrderId: checkout.id, status: { in: ["PENDING", "PROCESSING"] } } });
      await lockIds(tx, "Payment", [latest?.id, openAttempt?.id].filter((id): id is string => id !== undefined));
      await identity(tx, context);
      if (await expireLocked(tx, checkout)) return expiredRejection();
      if (openAttempt) reject("PAYMENT_ATTEMPT_PENDING", "Попередня спроба оплати ще відкрита.");
      if (latest?.status !== "FAILED") reject("STATUS_CONFLICT", "Нову спробу можна створити після невдалої оплати.");
      const payment = await tx.payment.create({ data: { checkoutOrderId: checkout.id, totalAmountMinor: checkout.totalAmountMinor,
        idempotencyKey: `${claim.recordId}:retry` } });
      const receipt: PaymentAttemptReceipt = { checkoutId, paymentId: payment.id };
      return { status: 201, body: { data: receipt } };
    } });
}
async function cleanupCart(tx: Tx, checkout: CheckoutOrder, items: { sourceCartItemId: string | null; productId: string; variantId: string | null; quantity: number }[]) {
  const cart = await tx.cart.findUniqueOrThrow({ where: { id: checkout.sourceCartId! } });
  const current = await tx.cartItem.findMany({ where: { cartId: cart.id, id: { in: items.flatMap(item => item.sourceCartItemId ? [item.sourceCartItemId] : []) } } });
  const changed = current.filter(row => items.some(item => item.sourceCartItemId === row.id && item.productId === row.productId && item.variantId === row.variantId));
  if (!changed.length) return { cartId: cart.id, version: cart.version, changed: false };
  canAdvance(cart.version, true);
  for (const row of changed) {
    const purchased = items.find(item => item.sourceCartItemId === row.id)!;
    const quantity = row.quantity - Math.min(row.quantity, purchased.quantity);
    if (quantity === 0) await tx.cartItem.delete({ where: { id: row.id } });
    else await tx.cartItem.update({ where: { id: row.id }, data: { quantity } });
  }
  const updated = await tx.cart.update({ where: { id: cart.id }, data: { version: { increment: 1 } } });
  return { cartId: cart.id, version: updated.version, changed: true };
}
async function captureAgreement(tx: Tx, checkout: CheckoutOrder, orders: Awaited<ReturnType<typeof captureOrders>>) {
  if (!checkout.quoteId || !checkout.sourceCartId || orders.some(order => order.items.some(item => !item.sourceCartItemId)))
    reject("CHECKOUT_QUOTE_STALE", "Для цього замовлення потрібне нове погодження кошика.");
  const quote = await tx.checkoutQuote.findUnique({ where: { id: checkout.quoteId } });
  if (!quote || quote.buyerId !== checkout.buyerId || quote.sourceCartId !== checkout.sourceCartId) reject("CHECKOUT_QUOTE_STALE", "Потрібне нове погодження кошика.");
  const agreement = readQuoteSnapshot(quote.snapshot);
  const delivery = await tx.checkoutDeliverySnapshot.findUnique({ where: { checkoutOrderId: checkout.id } });
  if (!delivery || orders.some(order => order.items.some(item => !selectedOptionsSchema.safeParse(item.selectedOptions).success)))
    reject("CHECKOUT_QUOTE_STALE", "Потрібне нове погодження замовлення.");
  const actual: QuoteSnapshot = { ...agreement, totalAmountMinor: checkout.totalAmountMinor.toString(),
    delivery: { recipientFirstName: delivery.recipientFirstName, recipientLastName: delivery.recipientLastName,
      recipientPhone: delivery.recipientPhone, recipientEmail: delivery.recipientEmail, city: delivery.city,
      deliveryMethod: delivery.deliveryMethod, requestedCarrier: delivery.requestedCarrier, branchNumber: delivery.branchNumber,
      addressLine: delivery.addressLine, postalCode: delivery.postalCode, deliveryNote: delivery.deliveryNote },
    stores: [...orders].sort((a, b) => a.storeId.localeCompare(b.storeId)).map(order => ({ storeId: order.storeId,
      storeName: order.storeNameSnapshot ?? "", itemsSubtotalMinor: order.itemsSubtotalMinor.toString(),
      platformFeeMinor: order.platformFeeMinor.toString(), sellerAmountMinor: order.sellerAmountMinor.toString(),
      items: [...order.items].sort((a, b) => a.sourceCartItemId!.localeCompare(b.sourceCartItemId!)).map(item => ({
        sourceCartItemId: item.sourceCartItemId!, productId: item.productId, variantId: item.variantId,
        productName: item.productName, productSlug: item.productSlug, variantName: item.variantName,
        selectedOptions: decodeOptions(item.selectedOptions), sku: item.sku, imageUrl: item.imageUrl, quantity: item.quantity,
        regularUnitPriceMinor: item.regularUnitPriceMinor.toString(), unitPriceMinor: item.unitPriceMinor.toString(),
        discountMinor: item.discountMinor.toString(), lineTotalMinor: item.lineTotalMinor.toString(), currency: "UAH" as const,
      })) })) };
  if (orders.some(order => order.commissionRateBps !== agreement.commission.rateBps) || canonical(actual) !== canonical(agreement))
    reject("CHECKOUT_QUOTE_STALE", "Дані погодженого замовлення не узгоджені. Оформіть нове замовлення.");
}
function captureOrders(tx: Tx, checkoutId: string) {
  return tx.storeOrder.findMany({ where: { checkoutOrderId: checkoutId }, include: { items: true }, orderBy: { id: "asc" } });
}
export async function confirmDemoPayment(context: OperationContext, paymentId: string, input: DemoConfirmInput) {
  await identity(db, context);
  const preflight = await db.payment.findUnique({ where: { id: paymentId }, select: { checkoutOrderId: true, checkoutOrder: { select: { buyerId: true } } } });
  if (!preflight || preflight.checkoutOrder.buyerId !== context.actorId) throw missing();
  return runIdempotentOperation({ actorUserId: context.actorId, scope: "PAYMENT_CONFIRM_DEMO", key: context.key,
    requestId: context.requestId, payload: { paymentId, ...input }, execute: async tx => {
      // Discover the complete owner set before acquiring any User; reciprocal own-store purchases have one order.
      const discoveredOrders = input.outcome === "SUCCESS" ? await captureOrders(tx, preflight.checkoutOrderId) : [];
      const discoveredItems = discoveredOrders.flatMap(order => order.items);
      const refs = input.outcome === "SUCCESS" ? await discover(tx, discoveredItems) : [];
      await lockUsers(tx, context, refs);
      const maintenanceMode = await lockCommerceAdmission(tx);
      const checkout = await parent(tx, preflight.checkoutOrderId, context.actorId);
      await identity(tx, context);
      if (await expireLocked(tx, checkout)) return expiredRejection();
      assertCommerceAvailable(maintenanceMode);
      pending(checkout);
      await lockIds(tx, "Payment", [paymentId]);
      const payment = await tx.payment.findUniqueOrThrow({ where: { id: paymentId } });
      await identity(tx, context);
      if (await expireLocked(tx, checkout)) return expiredRejection();
      if (payment.checkoutOrderId !== checkout.id || payment.provider !== "DEMO" || payment.status !== "PENDING")
        reject("STATUS_CONFLICT", "Ця спроба оплати вже завершена.");
      canAdvance(payment.version);
      if (input.outcome === "FAILURE") {
        const now = await dbNow(tx);
        if (await expireLocked(tx, checkout, now)) return expiredRejection();
        await tx.payment.update({ where: { id: payment.id }, data: { status: "FAILED", failedAt: now,
          failureCode: "DEMO_DECLINED", failureMessage: "Оплату відхилено. Можна створити нову спробу.", version: { increment: 1 } } });
        await tx.notification.create({ data: { recipientUserId: context.actorId, type: "PAYMENT_FAILED", context: "BUYER",
          title: "Оплату відхилено", body: "Можна повторити спробу до завершення строку оплати.",
          entityType: "CHECKOUT_ORDER", entityId: checkout.id, actionUrl: `/checkout/${checkout.id}`,
          deduplicationKey: `PAYMENT_FAILED:${payment.id}:${context.actorId}` } });
        const receipt: DemoPaymentReceipt = { checkoutId: checkout.id, paymentId, outcome: "FAILURE", checkoutStatus: "PENDING_PAYMENT", paymentStatus: "FAILED", cart: null };
        return { status: 200, body: { data: receipt } };
      }
      const orders = await captureOrders(tx, checkout.id);
      await lockIds(tx, "StoreOrder", orders.map(order => order.id));
      const allocations = await tx.paymentAllocation.findMany({ where: { checkoutOrderId: checkout.id }, select: { id: true } });
      await lockIds(tx, "PaymentAllocation", allocations.map(row => row.id));
      await identity(tx, context);
      if (await expireLocked(tx, checkout)) return expiredRejection();
      if (allocations.length || !orders.length || orders.some(order => order.status !== "PENDING_PAYMENT")) reject("STATUS_CONFLICT", "Стан замовлення змінився.");
      await captureAgreement(tx, checkout, orders);
      const items = orders.flatMap(order => order.items);
      if (canonical(items.map(item => [item.id, item.productId, item.variantId]).sort()) !== canonical(discoveredItems.map(item => [item.id, item.productId, item.variantId]).sort()))
        reject("CHECKOUT_QUOTE_STALE", "Склад замовлення змінився.");
      const source = await lockCatalog(tx, refs, items, true);
      await lockCart(tx, context, checkout.sourceCartId!, items.map(item => item.sourceCartItemId!));
      const captureAt = await dbNow(tx);
      if (await expireLocked(tx, checkout, captureAt)) return expiredRejection();
      checkPrices(items.map(item => ({ ...item, orderItemId: item.id, sourceCartItemId: undefined,
        regularUnitPriceMinor: item.regularUnitPriceMinor.toString(), unitPriceMinor: item.unitPriceMinor.toString() })), source);
      canAdvance(checkout.version); orders.forEach(order => canAdvance(order.version));
      for (const product of source.products.values()) canAdvance(product.version);
      // Conditional target writes remain a final database backstop even while all parents and variants are locked.
      for (const item of [...items].sort((a, b) => a.productId.localeCompare(b.productId) || (a.variantId ?? "").localeCompare(b.variantId ?? ""))) {
        const before = item.variantId ? source.variants.get(item.variantId)!.stockQuantity : source.products.get(item.productId)!.stockQuantity!;
        const changed = item.variantId
          ? await tx.productVariant.updateMany({ where: { id: item.variantId, productId: item.productId, isActive: true, stockQuantity: { gte: item.quantity } }, data: { stockQuantity: { decrement: item.quantity } } })
          : await tx.product.updateMany({ where: { id: item.productId, hasVariants: false, stockQuantity: { gte: item.quantity } }, data: { stockQuantity: { decrement: item.quantity } } });
        if (changed.count !== 1) reject("INSUFFICIENT_STOCK", "Недостатньо товару для погодженої кількості.");
        const movement = await tx.inventoryMovement.create({ data: { storeId: item.storeId, productId: item.variantId ? null : item.productId,
          variantId: item.variantId, orderItemId: item.id, reason: "PAYMENT_CAPTURE", quantityBefore: before,
          quantityDelta: -item.quantity, quantityAfter: before - item.quantity, operationKey: `payment:${payment.id}:${item.id}`, actorUserId: context.actorId } });
        await writeStockNotifications(tx, movement.id);
      }
      await tx.product.updateMany({ where: { id: { in: [...source.products.keys()] } }, data: { version: { increment: 1 } } });
      await tx.payment.update({ where: { id: payment.id }, data: { status: "PAID", paidAt: captureAt, version: { increment: 1 } } });
      await tx.checkoutOrder.update({ where: { id: checkout.id }, data: { status: "PAID", successfulPaymentId: payment.id, paidAt: captureAt, version: { increment: 1 } } });
      for (const order of orders) {
        await tx.storeOrder.update({ where: { id: order.id }, data: { status: "PAID", version: { increment: 1 } } });
        const allocation = await tx.paymentAllocation.create({ data: { paymentId: payment.id, storeOrderId: order.id,
          storeId: order.storeId, checkoutOrderId: checkout.id, grossAmountMinor: order.itemsSubtotalMinor,
          commissionRateBps: order.commissionRateBps, platformFeeMinor: order.platformFeeMinor, sellerAmountMinor: order.sellerAmountMinor, heldAt: captureAt } });
        await tx.orderStatusHistory.create({ data: { storeOrderId: order.id, fromStatus: "PENDING_PAYMENT", toStatus: "PAID", actorType: "SYSTEM" } });
        await tx.paymentAllocationStatusHistory.create({ data: { paymentAllocationId: allocation.id, toStatus: "HELD", actorType: "SYSTEM" } });
        const ownerId = refs.find(ref => ref.storeId === order.storeId)!.store.ownerId;
        await tx.notification.create({ data: { recipientUserId: ownerId, type: "ORDER_PAID", context: "SELLER",
          title: "Нове оплачене замовлення", body: "Оплату підтверджено.", entityType: "STORE_ORDER",
          entityId: order.id, actionUrl: `/seller/orders/${order.id}`, deduplicationKey: `ORDER_PAID:${order.id}:${ownerId}` } });
      }
      await tx.notification.create({ data: { recipientUserId: context.actorId, type: "CHECKOUT_PAID", context: "BUYER",
        title: "Оплату підтверджено", body: "Замовлення оплачено у внутрішньому обліку.", entityType: "CHECKOUT_ORDER",
        entityId: checkout.id, actionUrl: `/checkout/${checkout.id}`, deduplicationKey: `CHECKOUT_PAID:${checkout.id}:${context.actorId}` } });
      const receipt: DemoPaymentReceipt = { checkoutId: checkout.id, paymentId, outcome: "SUCCESS", checkoutStatus: "PAID", paymentStatus: "PAID",
        cart: await cleanupCart(tx, checkout, items) };
      return { status: 200, body: { data: receipt } };
    } });
}
