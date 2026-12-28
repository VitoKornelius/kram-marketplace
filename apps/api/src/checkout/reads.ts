import type { BuyerCheckoutDTO, BuyerOrderListDTO, BuyerPaymentDTO, BuyerStoreOrderDTO, BuyerStoreOrderSummaryDTO, CheckoutDeliveryInput } from "@marketplace/shared";
import type { CheckoutDeliverySnapshot, OrderItem, Payment, Prisma } from "../generated/prisma/client.js";
import { db } from "../db.js";
import { ApiError } from "../errors.js";
import { productVisibilityReason } from "../products/visibility.js";
import { decodeOptions } from "./snapshot.js";
import { catalog, dbNow, identity, missing, type IdentityContext, type Tx } from "./locks.js";
import { expireCheckoutIfDue, settleBuyerExpiry } from "./expiry.js";
import type { OrdersInput } from "./validation.js";
import type { Catalog } from "../cart/dto.js";
import { fulfillmentDTO, fulfillmentInclude, receiptCapability } from "../fulfillment/state.js";
import { orderTimeline } from "../fulfillment/timeline.js";
import { resolutionDTO } from "../resolution/state.js";

const summaryInclude = { items: { select: { quantity: true } }, store: { include: { owner: { select: { status: true } } } } } satisfies Prisma.StoreOrderInclude;
type Summary = Prisma.StoreOrderGetPayload<{ include: typeof summaryInclude }>;
const orderInclude = { ...summaryInclude, ...fulfillmentInclude, cancellation: true, items: { orderBy: { id: "asc" } },
  statusHistory: { orderBy: { createdAt: "asc" } }, checkoutOrder: { include: { successfulPayment: true, deliverySnapshot: true } },
} satisfies Prisma.StoreOrderInclude;
type Order = Prisma.StoreOrderGetPayload<{ include: typeof orderInclude }>;
export function paymentDTO(payment: Payment): BuyerPaymentDTO {
  if (payment.provider !== "DEMO") throw new Error("Unsupported payment provider");
  return { id: payment.id, publicNumber: payment.publicNumber.toString(), checkoutId: payment.checkoutOrderId,
    provider: "DEMO", status: payment.status, totalAmountMinor: payment.totalAmountMinor.toString(), currency: "UAH",
    createdAt: payment.createdAt.toISOString(), paidAt: payment.paidAt?.toISOString() ?? null, failedAt: payment.failedAt?.toISOString() ?? null,
    failureCode: payment.failureCode === "DEMO_DECLINED" ? "DEMO_DECLINED" : null,
    failureMessage: payment.failureCode === "DEMO_DECLINED" ? "Оплату відхилено. Можна створити нову спробу." : null };
}
export function deliveryDTO(delivery: CheckoutDeliverySnapshot | null): CheckoutDeliveryInput {
  if (!delivery) throw new Error("Missing checkout delivery snapshot");
  return { recipientFirstName: delivery.recipientFirstName, recipientLastName: delivery.recipientLastName,
    recipientPhone: delivery.recipientPhone, recipientEmail: delivery.recipientEmail, city: delivery.city,
    deliveryMethod: delivery.deliveryMethod, requestedCarrier: delivery.requestedCarrier, branchNumber: delivery.branchNumber,
    addressLine: delivery.addressLine, postalCode: delivery.postalCode, deliveryNote: delivery.deliveryNote };
}
export function snapshotItemDTO(item: OrderItem, source: Catalog) {
  const product = source.products.get(item.productId), variant = item.variantId ? source.variants.get(item.variantId) : undefined;
  const publicTarget = product && !productVisibilityReason(product, source.categories)
    && (item.variantId === null || variant?.isActive === true);
  const imageUrl = publicTarget && product.images.some(image => image.uploadedFile && !image.uploadedFile.deletedAt
    && item.imageUrl === `/api/v1/media/${image.uploadedFile.id}`) ? item.imageUrl : null;
  return { id: item.id, productId: item.productId, variantId: item.variantId, productName: item.productName,
    productSlug: item.productSlug, variantName: item.variantName, selectedOptions: decodeOptions(item.selectedOptions),
    sku: item.sku, imageUrl, quantity: item.quantity, regularUnitPriceMinor: item.regularUnitPriceMinor.toString(),
    unitPriceMinor: item.unitPriceMinor.toString(), discountMinor: item.discountMinor.toString(), lineTotalMinor: item.lineTotalMinor.toString(), currency: "UAH" as const };
}
function summary(order: Summary): BuyerStoreOrderSummaryDTO {
  const publicStore = order.store.status === "ACTIVE" && order.store.owner.status === "ACTIVE";
  return { id: order.id, publicNumber: order.publicNumber, checkoutId: order.checkoutOrderId,
    store: { id: order.storeId, name: order.storeNameSnapshot ?? "Магазин замовлення", href: publicStore ? `/store/${order.store.slug}` : null },
    status: order.status, currency: "UAH", itemsSubtotalMinor: order.itemsSubtotalMinor.toString(), lineCount: order.items.length,
    unitCount: order.items.reduce((sum, item) => sum + item.quantity, 0), createdAt: order.createdAt.toISOString() };
}
async function orderDTOs(tx: Tx, orders: Order[]): Promise<BuyerStoreOrderDTO[]> {
  // Current catalog is consulted solely for safe media availability; display/amounts remain immutable snapshots.
  const source = await catalog(tx, orders.flatMap(order => order.items));
  return orders.map(order => ({ isOwnStore: order.buyerId === order.store.ownerId, ...summary(order), ...fulfillmentDTO(order), ...receiptCapability(order), ...resolutionDTO(order), delivery: deliveryDTO(order.checkoutOrder.deliverySnapshot),
    allocation: order.paymentAllocation ? { status: order.paymentAllocation.status } : null,
    history: orderTimeline(order.statusHistory, order.version), items: order.items.map(item => snapshotItemDTO(item, source)) }));
}
function readable(status: string, paidAt: Date | null) {
  if (status !== "ACTIVE" && !paidAt) throw new ApiError(403, "ACCOUNT_BLOCKED", "Доступна лише історія оплачених замовлень.");
}
async function ownedCheckout(context: IdentityContext, checkoutId: string) {
  const user = await identity(db, context, false);
  const checkout = await db.checkoutOrder.findUnique({ where: { id: checkoutId } });
  if (!checkout || checkout.buyerId !== context.actorId) throw missing();
  readable(user.status, checkout.paidAt);
  return checkout;
}
async function readSnapshot<T>(context: IdentityContext, read: (tx: Tx, actorStatus: string) => Promise<T>): Promise<T> {
  return db.$transaction(async tx => {
    await tx.$executeRaw`SET TRANSACTION READ ONLY`;
    const actor = await identity(tx, context, false);
    return read(tx, actor.status);
  }, { isolationLevel: "RepeatableRead", maxWait: 2000, timeout: 10000 });
}
export async function getCheckout(context: IdentityContext, checkoutId: string): Promise<BuyerCheckoutDTO> {
  await ownedCheckout(context, checkoutId); await expireCheckoutIfDue(checkoutId);
  return readSnapshot(context, async (tx, actorStatus) => {
    const checkout = await tx.checkoutOrder.findUnique({ where: { id: checkoutId }, include: { deliverySnapshot: true,
      payments: { orderBy: { publicNumber: "desc" }, take: 1 }, successfulPayment: true } });
    if (!checkout || checkout.buyerId !== context.actorId) throw missing();
    readable(actorStatus, checkout.paidAt);
    const orders = await tx.storeOrder.findMany({ where: { checkoutOrderId: checkout.id }, include: orderInclude, orderBy: { sequenceNumber: "asc" } });
    const latest = checkout.payments[0]; if (!latest) throw new Error("Missing checkout payment attempt");
    const openAttempt = await tx.payment.findFirst({ where: { checkoutOrderId: checkout.id, status: { in: ["PENDING", "PROCESSING"] } }, select: { id: true } });
    const now = await dbNow(tx), open = checkout.status === "PENDING_PAYMENT" && now < checkout.expiresAt && actorStatus === "ACTIVE";
    return { id: checkout.id, publicNumber: checkout.publicNumber.toString(), status: checkout.status, version: checkout.version,
      canCancel: open && checkout.version < 2147483647, currency: "UAH",
      totalAmountMinor: checkout.totalAmountMinor.toString(), createdAt: checkout.createdAt.toISOString(), expiresAt: checkout.expiresAt.toISOString(),
      paidAt: checkout.paidAt?.toISOString() ?? null, serverNow: now.toISOString(), delivery: deliveryDTO(checkout.deliverySnapshot),
      storeOrders: await orderDTOs(tx, orders), latestPayment: paymentDTO(latest), successfulPayment: checkout.successfulPayment ? paymentDTO(checkout.successfulPayment) : null,
      canPay: open && latest.status === "PENDING", canRetry: open && latest.status === "FAILED" && !openAttempt };
  });
}
export async function getPayment(context: IdentityContext, paymentId: string): Promise<BuyerPaymentDTO> {
  await identity(db, context, false);
  const existing = await db.payment.findUnique({ where: { id: paymentId }, select: { checkoutOrderId: true } });
  if (!existing) throw missing();
  await ownedCheckout(context, existing.checkoutOrderId); await expireCheckoutIfDue(existing.checkoutOrderId);
  return readSnapshot(context, async (tx, actorStatus) => {
    const payment = await tx.payment.findUnique({ where: { id: paymentId }, include: { checkoutOrder: true } });
    if (!payment || payment.checkoutOrder.buyerId !== context.actorId) throw missing();
    readable(actorStatus, payment.checkoutOrder.paidAt); return paymentDTO(payment);
  });
}
export async function getOrder(context: IdentityContext, orderId: string): Promise<BuyerStoreOrderDTO> {
  await identity(db, context, false);
  const existing = await db.storeOrder.findUnique({ where: { id: orderId }, select: { checkoutOrderId: true } });
  if (!existing) throw missing();
  await ownedCheckout(context, existing.checkoutOrderId); await expireCheckoutIfDue(existing.checkoutOrderId);
  return readSnapshot(context, async (tx, actorStatus) => {
    const order = await tx.storeOrder.findUnique({ where: { id: orderId }, include: orderInclude });
    if (!order || order.buyerId !== context.actorId) throw missing();
    readable(actorStatus, order.checkoutOrder.paidAt);
    return (await orderDTOs(tx, [order]))[0]!;
  });
}
export async function getOrders(context: IdentityContext, input: OrdersInput): Promise<BuyerOrderListDTO> {
  await identity(db, context, false); await settleBuyerExpiry(context.actorId);
  return readSnapshot(context, async (tx, actorStatus) => {
    const where: Prisma.StoreOrderWhereInput = { buyerId: context.actorId, ...(input.status ? { status: input.status } : {}),
      ...(actorStatus !== "ACTIVE" ? { checkoutOrder: { paidAt: { not: null } } } : {}) };
    const items = await tx.storeOrder.findMany({ where, include: summaryInclude, orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      skip: (input.page - 1) * input.pageSize, take: input.pageSize });
    const total = await tx.storeOrder.count({ where });
    return { items: items.map(summary), page: input.page, pageSize: input.pageSize, total };
  });
}
