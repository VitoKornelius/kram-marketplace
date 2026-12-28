import { createHash, randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { createCatalogFixture } from "./db-fixtures.js";

type CatalogFixture = Awaited<ReturnType<typeof createCatalogFixture>>;
export type OrderFixture = CatalogFixture & {
  orderId: string;
  itemId: string;
  allocationId: string;
  cartItemId: string;
  amount: bigint;
  fee: bigint;
};
export type CheckoutFixture = {
  buyerId: string;
  checkoutId: string;
  paymentId: string;
  cartId: string;
  idempotencyId: string;
  total: bigint;
  orders: OrderFixture[];
};

export async function createPendingCheckout(client: PoolClient, storeCount = 2): Promise<CheckoutFixture> {
  const buyerId = randomUUID();
  const checkoutId = randomUUID();
  const paymentId = randomUUID();
  const cartId = randomUUID();
  const idempotencyId = randomUUID();
  await client.query(
    `INSERT INTO "User" ("id", "email", "passwordHash", "firstName", "lastName", "updatedAt")
     VALUES ($1, $2, 'fixture-not-a-real-password', 'Commerce', 'Buyer', now())`,
    [buyerId, `commerce-${buyerId}@example.test`],
  );
  const orders: OrderFixture[] = [];
  for (let index = 0; index < storeCount; index++) {
    const catalog = await createCatalogFixture(client);
    // Both 10 * 5% and 30 * 5% exercise exact half-minor-unit rounding.
    const amount = index === 0 ? 10n : 30n;
    const fee = (amount * 500n + 5000n) / 10000n;
    await client.query(`UPDATE "Store" SET "status" = 'ACTIVE', "updatedAt" = now() WHERE "id" = $1`, [catalog.storeId]);
    await client.query(`UPDATE "Product" SET "priceMinor" = $2, "publicationStatus" = 'ACTIVE', "publishedAt" = now(), "updatedAt" = now() WHERE "id" = $1`,
      [catalog.productId, amount.toString()]);
    await client.query(
      `INSERT INTO "InventoryMovement" ("id", "storeId", "productId", "reason", "quantityBefore", "quantityDelta", "quantityAfter", "operationKey", "actorUserId")
       VALUES ($1, $2, $3, 'INITIAL_STOCK', 0, 10, 10, $4, $5)`,
      [randomUUID(), catalog.storeId, catalog.productId, `initial:${catalog.productId}`, catalog.userId],
    );
    orders.push({ ...catalog, orderId: randomUUID(), itemId: randomUUID(), allocationId: randomUUID(), cartItemId: randomUUID(), amount, fee });
  }
  const total = orders.reduce((sum, order) => sum + order.amount, 0n);
  const checkoutResult = await client.query<{ publicNumber: string }>(
    `INSERT INTO "CheckoutOrder" ("id", "buyerId", "totalAmountMinor", "idempotencyKey", "expiresAt", "updatedAt")
     VALUES ($1, $2, $3, $4, now() + interval '30 minutes', now()) RETURNING "publicNumber"`,
    [checkoutId, buyerId, total.toString(), `checkout:${checkoutId}`],
  );
  const publicNumber = checkoutResult.rows[0]!.publicNumber;
  await client.query(
    `INSERT INTO "CheckoutDeliverySnapshot" ("id", "checkoutOrderId", "recipientFirstName", "recipientLastName", "recipientPhone",
       "recipientEmail", "city", "deliveryMethod", "requestedCarrier", "branchNumber")
     VALUES ($1, $2, 'Commerce', 'Buyer', '+380000000000', $3, 'Kyiv', 'BRANCH', 'DEMO_CARRIER', '1')`,
    [randomUUID(), checkoutId, `commerce-${buyerId}@example.test`],
  );
  await client.query(`INSERT INTO "Cart" ("id", "userId", "updatedAt") VALUES ($1, $2, now())`, [cartId, buyerId]);
  for (const [index, order] of orders.entries()) {
    await client.query(
      `INSERT INTO "StoreOrder" ("id", "publicNumber", "checkoutOrderId", "sequenceNumber", "storeId", "buyerId",
         "itemsSubtotalMinor", "commissionRateBps", "platformFeeMinor", "sellerAmountMinor", "updatedAt")
       VALUES ($1, $2, $3, $4, $5, $6, $7, 500, $8, $9, now())`,
      [order.orderId, `${publicNumber}-${index + 1}`, checkoutId, index + 1, order.storeId, buyerId,
        order.amount.toString(), order.fee.toString(), (order.amount - order.fee).toString()],
    );
    await client.query(
      `INSERT INTO "OrderItem" ("id", "storeOrderId", "storeId", "productId", "productName", "productSlug", "sku",
         "regularUnitPriceMinor", "unitPriceMinor", "discountMinor", "quantity", "lineTotalMinor")
       SELECT $1, $2, $3, p."id", p."name", p."slug", $5, $6, $6, 0, 1, $6 FROM "Product" p WHERE p."id" = $4`,
      [order.itemId, order.orderId, order.storeId, order.productId, order.sku, order.amount.toString()],
    );
    await client.query(
      `INSERT INTO "CartItem" ("id", "cartId", "productId", "itemKey", "quantity", "updatedAt") VALUES ($1, $2, $3, $4, 1, now())`,
      [order.cartItemId, cartId, order.productId, `product:${order.productId}`],
    );
    await client.query(
      `INSERT INTO "OrderStatusHistory" ("id", "storeOrderId", "toStatus", "actorType", "actorUserId")
       VALUES ($1, $2, 'PENDING_PAYMENT', 'BUYER', $3)`, [randomUUID(), order.orderId, buyerId],
    );
  }
  await client.query(
    `INSERT INTO "Payment" ("id", "checkoutOrderId", "totalAmountMinor", "idempotencyKey", "updatedAt")
     VALUES ($1, $2, $3, $4, now())`, [paymentId, checkoutId, total.toString(), `payment:${paymentId}`],
  );
  const requestHash = createHash("sha256").update(JSON.stringify({ checkoutId, buyerId, total: total.toString() })).digest("hex");
  await client.query(
    `INSERT INTO "IdempotencyRecord" ("id", "actorUserId", "scope", "key", "requestHash", "processingToken", "lockedUntil", "expiresAt", "updatedAt")
     VALUES ($1, $2, 'payment.confirm', $3, $4, $5, now() + interval '1 minute', now() + interval '24 hours', now())`,
    [idempotencyId, buyerId, `confirm:${paymentId}`, requestHash, randomUUID()],
  );
  return { buyerId, checkoutId, paymentId, cartId, idempotencyId, total, orders };
}

// This is a database fixture transaction, not an implementation of the future API.
// It exercises all participating schema constraints together in the source-defined order.
export async function capturePayment(client: PoolClient, fixture: CheckoutFixture): Promise<void> {
  for (const order of [...fixture.orders].sort((left, right) => left.productId.localeCompare(right.productId))) {
    const stock = await client.query<{ stockQuantity: number }>(
      `UPDATE "Product" SET "stockQuantity" = "stockQuantity" - 1, "updatedAt" = now()
       WHERE "id" = $1 AND "stockQuantity" >= 1 RETURNING "stockQuantity"`, [order.productId],
    );
    if (stock.rowCount !== 1) throw new Error("INSUFFICIENT_STOCK");
    const afterQuantity = stock.rows[0]!.stockQuantity;
    await client.query(
      `INSERT INTO "InventoryMovement" ("id", "storeId", "productId", "orderItemId", "reason", "quantityBefore", "quantityDelta", "quantityAfter", "operationKey", "actorUserId")
       VALUES ($1, $2, $3, $4, 'PAYMENT_CAPTURE', $5, -1, $6, $7, $8)`,
      [randomUUID(), order.storeId, order.productId, order.itemId, afterQuantity + 1, afterQuantity,
        `payment:${fixture.paymentId}:${order.itemId}`, fixture.buyerId],
    );
  }
  await client.query(`UPDATE "Payment" SET "status" = 'PAID', "paidAt" = now(), "updatedAt" = now() WHERE "id" = $1`, [fixture.paymentId]);
  await client.query(
    `UPDATE "CheckoutOrder" SET "status" = 'PAID', "paidAt" = now(), "successfulPaymentId" = $2, "updatedAt" = now() WHERE "id" = $1`,
    [fixture.checkoutId, fixture.paymentId],
  );
  for (const order of fixture.orders) {
    await client.query(`UPDATE "StoreOrder" SET "status" = 'PAID', "updatedAt" = now() WHERE "id" = $1`, [order.orderId]);
    await client.query(
      `INSERT INTO "PaymentAllocation" ("id", "paymentId", "storeOrderId", "storeId", "checkoutOrderId", "grossAmountMinor",
         "commissionRateBps", "platformFeeMinor", "sellerAmountMinor", "heldAt", "updatedAt")
       VALUES ($1, $2, $3, $4, $5, $6, 500, $7, $8, now(), now())`,
      [order.allocationId, fixture.paymentId, order.orderId, order.storeId, fixture.checkoutId, order.amount.toString(),
        order.fee.toString(), (order.amount - order.fee).toString()],
    );
    await client.query(
      `INSERT INTO "OrderStatusHistory" ("id", "storeOrderId", "fromStatus", "toStatus", "actorType") VALUES ($1, $2, 'PENDING_PAYMENT', 'PAID', 'SYSTEM')`,
      [randomUUID(), order.orderId],
    );
    await client.query(
      `INSERT INTO "PaymentAllocationStatusHistory" ("id", "paymentAllocationId", "toStatus", "actorType") VALUES ($1, $2, 'HELD', 'SYSTEM')`,
      [randomUUID(), order.allocationId],
    );
    await client.query(
      `INSERT INTO "Notification" ("id", "recipientUserId", "type", "context", "title", "body", "entityType", "entityId", "actionUrl", "deduplicationKey")
       VALUES ($1, $2, 'ORDER_PAID', 'SELLER', 'New order', 'A demo payment was confirmed.', 'STORE_ORDER', $3, $4, $5)`,
      [randomUUID(), order.userId, order.orderId, `/seller/orders/${order.orderId}`, `test-order-paid:${order.orderId}`],
    );
    await client.query(`DELETE FROM "CartItem" WHERE "id" = $1`, [order.cartItemId]);
  }
  await client.query(
    `INSERT INTO "Notification" ("id", "recipientUserId", "type", "context", "title", "body", "entityType", "entityId", "actionUrl", "deduplicationKey")
     VALUES ($1, $2, 'CHECKOUT_PAID', 'BUYER', 'Payment confirmed', 'Your demo payment was confirmed.', 'CHECKOUT_ORDER', $3, $4, $5)`,
    [randomUUID(), fixture.buyerId, fixture.checkoutId, `/orders/${fixture.checkoutId}`, `test-checkout-paid:${fixture.checkoutId}`],
  );
  await client.query(
    `UPDATE "IdempotencyRecord" SET "status" = 'SUCCEEDED', "completedAt" = now(), "responseStatus" = 200,
       "responseBody" = $2::jsonb, "updatedAt" = now() WHERE "id" = $1`,
    [fixture.idempotencyId, JSON.stringify({ paymentId: fixture.paymentId, amountMinor: fixture.total.toString() })],
  );
}

export async function cancelOrderAndRefund(client: PoolClient, fixture: CheckoutFixture, order: OrderFixture): Promise<void> {
  await client.query(`UPDATE "StoreOrder" SET "status" = 'CANCELLED', "cancelledAt" = now(), "updatedAt" = now() WHERE "id" = $1`, [order.orderId]);
  await client.query(`UPDATE "PaymentAllocation" SET "status" = 'REFUNDED', "refundedAt" = now(), "updatedAt" = now() WHERE "id" = $1`, [order.allocationId]);
  await client.query(
    `INSERT INTO "OrderCancellation" ("id", "storeOrderId", "initiatedByType", "initiatedByUserId", "reason", "previousStatus")
     VALUES ($1, $2, 'BUYER', $3, 'BUYER_CHANGED_MIND', 'PAID')`, [randomUUID(), order.orderId, fixture.buyerId],
  );
  const stock = await client.query<{ stockQuantity: number }>(
    `UPDATE "Product" SET "stockQuantity" = "stockQuantity" + 1, "updatedAt" = now() WHERE "id" = $1 RETURNING "stockQuantity"`, [order.productId],
  );
  const quantityAfter = stock.rows[0]!.stockQuantity;
  await client.query(
    `INSERT INTO "InventoryMovement" ("id", "storeId", "productId", "orderItemId", "reason", "quantityBefore", "quantityDelta", "quantityAfter", "operationKey", "actorUserId")
     VALUES ($1, $2, $3, $4, 'ORDER_CANCELLATION', $5, 1, $6, $7, $8)`,
    [randomUUID(), order.storeId, order.productId, order.itemId, quantityAfter - 1, quantityAfter, `cancel:${order.orderId}:${order.itemId}`, fixture.buyerId],
  );
  await client.query(
    `INSERT INTO "OrderStatusHistory" ("id", "storeOrderId", "fromStatus", "toStatus", "actorType", "actorUserId")
     VALUES ($1, $2, 'PAID', 'CANCELLED', 'BUYER', $3)`, [randomUUID(), order.orderId, fixture.buyerId],
  );
  await client.query(
    `INSERT INTO "PaymentAllocationStatusHistory" ("id", "paymentAllocationId", "fromStatus", "toStatus", "actorType", "actorUserId")
     VALUES ($1, $2, 'HELD', 'REFUNDED', 'BUYER', $3)`, [randomUUID(), order.allocationId, fixture.buyerId],
  );
}

