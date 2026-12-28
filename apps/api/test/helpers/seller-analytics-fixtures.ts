import assert from "node:assert/strict";
import type { Pool, PoolClient } from "pg";
import type { CheckoutFixture } from "./commerce-fixtures.js";

/** Historical fixture edits only. Never permits DATABASE_URL fallback or a runtime/main database.
 * SET LOCAL restores triggers at COMMIT/ROLLBACK; callers only address random fixture IDs.
 * Production writes are still exercised by seedFulfillment and the HTTP lifecycle helpers.
 */
export async function historicalFixture(pool: Pool, change: (client: PoolClient) => Promise<void>) {
  const url = process.env.DATABASE_TEST_URL;
  assert.ok(url, "Historical fixture editing requires explicit DATABASE_TEST_URL");
  assert.match(new URL(url).pathname, /(?:^|[_/-])test(?:ing)?(?:$|[_-])/i);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await client.query<{ database: string }>("SELECT current_database() AS database");
    assert.equal(result.rows[0]!.database, decodeURIComponent(new URL(url).pathname.slice(1)));
    await client.query("SET LOCAL session_replication_role = replica");
    await change(client);
    await client.query("SET LOCAL session_replication_role = origin");
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally { client.release(); }
}

/** Move the complete catalog/order/allocation graph of a fresh one-store checkout
 * to an existing isolated test seller, retaining its distinct payment and buyer.
 * This is needed because the legacy fixture constructor always creates a new store.
 */
export async function sameSeller(pool: Pool, f: CheckoutFixture, target: CheckoutFixture["orders"][number]) {
  assert.equal(f.orders.length, 1);
  const order = f.orders[0]!;
  await historicalFixture(pool, async client => {
    await client.query('UPDATE "Product" SET "storeId" = $2 WHERE "id" = $1', [order.productId, target.storeId]);
    await client.query('UPDATE "SkuRegistry" SET "storeId" = $2 WHERE "productId" = $1', [order.productId, target.storeId]);
    await client.query('UPDATE "InventoryMovement" SET "storeId" = $2 WHERE "productId" = $1', [order.productId, target.storeId]);
    await client.query('UPDATE "OrderItem" SET "storeId" = $2 WHERE "storeOrderId" = $1', [order.orderId, target.storeId]);
    await client.query('UPDATE "StoreOrder" SET "storeId" = $2 WHERE "id" = $1', [order.orderId, target.storeId]);
    await client.query('UPDATE "PaymentAllocation" SET "storeId" = $2 WHERE "id" = $1', [order.allocationId, target.storeId]);
    await client.query('UPDATE "Notification" SET "recipientUserId" = $2 WHERE "entityId" = $1 AND "context" = \'SELLER\'',
      [order.orderId, target.userId]);
  });
  order.storeId = target.storeId;
  order.userId = target.userId;
}

export async function dates(pool: Pool, f: CheckoutFixture, input: {
  paidAt: string; refundedAt?: string; releasedAt?: string; completedAt?: string; shippedAt?: string;
}) {
  await historicalFixture(pool, async client => {
    await client.query('UPDATE "Payment" SET "paidAt" = $2 WHERE "id" = $1', [f.paymentId, input.paidAt]);
    await client.query('UPDATE "CheckoutOrder" SET "paidAt" = $2 WHERE "id" = $1', [f.checkoutId, input.paidAt]);
    for (const order of f.orders) {
      await client.query('UPDATE "PaymentAllocation" SET "heldAt" = $2 WHERE "id" = $1', [order.allocationId, input.paidAt]);
      if (input.refundedAt) {
        await client.query('UPDATE "PaymentAllocation" SET "refundedAt" = $2 WHERE "id" = $1', [order.allocationId, input.refundedAt]);
        await client.query('UPDATE "StoreOrder" SET "cancelledAt" = $2 WHERE "id" = $1 AND "status" = \'CANCELLED\'', [order.orderId, input.refundedAt]);
        await client.query('UPDATE "OrderCancellation" SET "cancelledAt" = $2 WHERE "storeOrderId" = $1', [order.orderId, input.refundedAt]);
      }
      if (input.releasedAt) await client.query('UPDATE "PaymentAllocation" SET "releasedAt" = $2 WHERE "id" = $1', [order.allocationId, input.releasedAt]);
      if (input.completedAt) await client.query('UPDATE "StoreOrder" SET "completedAt" = $2 WHERE "id" = $1', [order.orderId, input.completedAt]);
      if (input.shippedAt) {
        await client.query('UPDATE "StoreOrder" SET "confirmedAt" = $2, "processingAt" = $2, "shippedAt" = $3 WHERE "id" = $1',
          [order.orderId, input.paidAt, input.shippedAt]);
        await client.query('UPDATE "Shipment" SET "shippedAt" = $2 WHERE "storeOrderId" = $1', [order.orderId, input.shippedAt]);
      }
    }
  });
}
