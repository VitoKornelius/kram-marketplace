import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";
import type { PoolClient } from "pg";
import { poolForTests, withRollback } from "./helpers/db-fixtures.js";

import { createPendingCheckout, capturePayment, cancelOrderAndRefund, type CheckoutFixture } from "./helpers/commerce-fixtures.js";

// Explicit opt-in only. The shared helper never reads DATABASE_URL.
// Fixtures use unique identifiers; no truncate, reset or shared-row cleanup occurs.
const database = poolForTests();
const options = { skip: database ? false : "Set DATABASE_TEST_URL to a dedicated migrated test database" };
after(async () => { await database?.end(); });

async function expectConstraintFailure(
  client: PoolClient,
  action: () => Promise<unknown>,
  code: string,
  expectedMessage?: RegExp,
): Promise<void> {
  await client.query("SAVEPOINT expected_rejection");
  await client.query("SET CONSTRAINTS ALL DEFERRED");
  try {
    await assert.rejects(async () => {
      await action();
      await client.query("SET CONSTRAINTS ALL IMMEDIATE");
    }, (error: unknown) => {
      const databaseError = error as { code?: string; message?: string };
      assert.equal(databaseError.code, code, databaseError.message);
      if (expectedMessage) assert.match(databaseError.message ?? "", expectedMessage);
      return true;
    });
  } finally {
    await client.query("ROLLBACK TO SAVEPOINT expected_rejection");
    await client.query("RELEASE SAVEPOINT expected_rejection");
  }
}


test("commerce DB: a complete paid checkout commits stock, allocations, history, notifications and cart cleanup atomically", options, async () => {
  const client = await database!.connect();
  let fixture: CheckoutFixture;
  try {
    await client.query("BEGIN");
    fixture = await createPendingCheckout(client);
    await capturePayment(client, fixture);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
  // Read after commit; the dedicated test DB intentionally retains this immutable history.
  const result = await database!.query(
    `SELECT c."status", c."successfulPaymentId", p."status" AS "paymentStatus",
       (SELECT count(*)::int FROM "PaymentAllocation" a WHERE a."paymentId" = p."id" AND a."status" = 'HELD') AS "allocations",
       (SELECT count(*)::int FROM "InventoryMovement" m JOIN "OrderItem" i ON i."id" = m."orderItemId"
         JOIN "StoreOrder" o ON o."id" = i."storeOrderId" WHERE o."checkoutOrderId" = c."id" AND m."reason" = 'PAYMENT_CAPTURE') AS "movements",
       (SELECT count(*)::int FROM "CartItem" WHERE "cartId" = $2) AS "cartItems",
       (SELECT count(*)::int FROM "OrderStatusHistory" h JOIN "StoreOrder" o ON o."id" = h."storeOrderId"
         WHERE o."checkoutOrderId" = c."id") AS "orderHistory",
       (SELECT count(*)::int FROM "Notification" n WHERE n."entityId" = c."id") AS "buyerNotifications"
     FROM "CheckoutOrder" c JOIN "Payment" p ON p."id" = c."successfulPaymentId" WHERE c."id" = $1`,
    [fixture.checkoutId, fixture.cartId],
  );
  assert.deepEqual(result.rows[0], {
    status: "PAID", successfulPaymentId: fixture.paymentId, paymentStatus: "PAID",
    allocations: 2, movements: 2, cartItems: 0, orderHistory: 4, buyerNotifications: 1,
  });
  const stock = await database!.query(`SELECT "stockQuantity" FROM "Product" WHERE "id" = ANY($1::uuid[])`, [fixture.orders.map((order) => order.productId)]);
  assert.deepEqual(stock.rows.map((row) => row.stockQuantity), [9, 9]);
  const resultRecord = await database!.query(`SELECT "status", "responseBody" FROM "IdempotencyRecord" WHERE "id" = $1`, [fixture.idempotencyId]);
  assert.equal(resultRecord.rows[0].status, "SUCCEEDED");
  assert.equal(resultRecord.rows[0].responseBody.amountMinor, "40");
});

test("commerce DB: a failed later stock deduction rolls back every earlier payment effect", options, async () => {
  await withRollback(database!, async (client) => {
    const fixture = await createPendingCheckout(client);
    const sortedOrders = [...fixture.orders].sort((left, right) => left.productId.localeCompare(right.productId));
    await client.query(`UPDATE "Product" SET "stockQuantity" = 0 WHERE "id" = $1`, [sortedOrders[1]!.productId]);
    await client.query("SET CONSTRAINTS ALL IMMEDIATE");
    await client.query("SAVEPOINT payment_attempt");
    await client.query("SET CONSTRAINTS ALL DEFERRED");
    await assert.rejects(capturePayment(client, fixture), /INSUFFICIENT_STOCK/);
    await client.query("ROLLBACK TO SAVEPOINT payment_attempt");
    const stock = await client.query(`SELECT "stockQuantity" FROM "Product" WHERE "id" = $1`, [sortedOrders[0]!.productId]);
    assert.equal(stock.rows[0].stockQuantity, 10);
    const payment = await client.query(`SELECT "status", "paidAt" FROM "Payment" WHERE "id" = $1`, [fixture.paymentId]);
    assert.deepEqual(payment.rows[0], { status: "PENDING", paidAt: null });
    const effects = await client.query(
      `SELECT (SELECT count(*)::int FROM "PaymentAllocation" WHERE "paymentId" = $1) AS allocations,
       (SELECT count(*)::int FROM "InventoryMovement" WHERE "orderItemId" = ANY($2::uuid[])) AS movements,
       (SELECT count(*)::int FROM "CartItem" WHERE "cartId" = $3) AS "cartItems"`,
      [fixture.paymentId, fixture.orders.map((order) => order.itemId), fixture.cartId],
    );
    assert.deepEqual(effects.rows[0], { allocations: 0, movements: 0, cartItems: 2 });
  });
});

test("commerce DB: an order item cannot reference a product from another store", options, async () => {
  await withRollback(database!, async (client) => {
    const fixture = await createPendingCheckout(client);
    await client.query("SET CONSTRAINTS ALL IMMEDIATE");
    await expectConstraintFailure(client, () => client.query(`UPDATE "OrderItem" SET "productId" = $2 WHERE "id" = $1`,
      [fixture.orders[0]!.itemId, fixture.orders[1]!.productId]), "23503", /foreign key/i);
  });
});

test("commerce DB: half-up fee is required even when the fee and seller amount still sum correctly", options, async () => {
  await withRollback(database!, async (client) => {
    const fixture = await createPendingCheckout(client, 1);
    await client.query("SET CONSTRAINTS ALL IMMEDIATE");
    const order = fixture.orders[0]!;
    assert.equal(order.amount, 10n);
    assert.equal(order.fee, 1n);
    await expectConstraintFailure(client, () => client.query(
      `UPDATE "StoreOrder" SET "platformFeeMinor" = 0, "sellerAmountMinor" = 10 WHERE "id" = $1`, [order.orderId]),
    "23514", /StoreOrder_financial_snapshot/);
  });
});

test("commerce DB: allocation must match both its store and order financial snapshot", options, async () => {
  await withRollback(database!, async (client) => {
    const fixture = await createPendingCheckout(client);
    await capturePayment(client, fixture);
    await client.query("SET CONSTRAINTS ALL IMMEDIATE");
    await expectConstraintFailure(client, () => client.query(
      `UPDATE "PaymentAllocation" SET "storeId" = $2 WHERE "id" = $1`,
      [fixture.orders[0]!.allocationId, fixture.orders[1]!.storeId]), "23503", /foreign key/i);
    await expectConstraintFailure(client, () => client.query(
      `UPDATE "PaymentAllocation" SET "grossAmountMinor" = 20, "platformFeeMinor" = 1, "sellerAmountMinor" = 19 WHERE "id" = $1`,
      [fixture.orders[0]!.allocationId]), "23514", /PaymentAllocation must match/);
  });
});

test("commerce DB: a second capture cannot bypass deduplication with a new operation key", options, async () => {
  await withRollback(database!, async (client) => {
    const fixture = await createPendingCheckout(client, 1);
    await capturePayment(client, fixture);
    await client.query("SET CONSTRAINTS ALL IMMEDIATE");
    const order = fixture.orders[0]!;
    await expectConstraintFailure(client, () => client.query(
      `INSERT INTO "InventoryMovement" ("id", "storeId", "productId", "orderItemId", "reason", "quantityBefore", "quantityDelta", "quantityAfter", "operationKey")
       VALUES ($1, $2, $3, $4, 'PAYMENT_CAPTURE', 9, -1, 8, $5)`,
      [randomUUID(), order.storeId, order.productId, order.itemId, `different-operation:${randomUUID()}`]),
    "23505", /InventoryMovement_one_capture_per_item/);
  });
});

test("commerce DB: a paid order snapshot is immutable, including insertion of a zero-price item", options, async () => {
  await withRollback(database!, async (client) => {
    const fixture = await createPendingCheckout(client, 1);
    await capturePayment(client, fixture);
    await client.query("SET CONSTRAINTS ALL IMMEDIATE");
    const order = fixture.orders[0]!;
    await expectConstraintFailure(client, () => client.query(`UPDATE "OrderItem" SET "productName" = 'Tampered history' WHERE "id" = $1`,
      [order.itemId]), "23514", /paid order snapshot/i);
    await expectConstraintFailure(client, () => client.query(
      `INSERT INTO "OrderItem" ("id", "storeOrderId", "storeId", "productId", "productName", "productSlug",
         "regularUnitPriceMinor", "unitPriceMinor", "discountMinor", "quantity", "lineTotalMinor")
       VALUES ($1, $2, $3, $4, 'Injected free item', 'injected-free-item', 0, 0, 0, 1, 0)`,
      [randomUUID(), order.orderId, order.storeId, order.productId]), "23514", /cannot receive new order snapshots/i);
  });
});

test("commerce DB: partial and full refunds synchronize the parent and retain the successful-payment slot", options, async () => {
  await withRollback(database!, async (client) => {
    const fixture = await createPendingCheckout(client);
    await capturePayment(client, fixture);
    await client.query("SET CONSTRAINTS ALL IMMEDIATE");
    await expectConstraintFailure(client, () => client.query(
      `UPDATE "PaymentAllocation" SET "status" = 'REFUNDED', "refundedAt" = now() WHERE "id" = $1`,
      [fixture.orders[0]!.allocationId]), "23514", /Parent payment status must reflect/);

    await client.query("SET CONSTRAINTS ALL DEFERRED");
    await cancelOrderAndRefund(client, fixture, fixture.orders[0]!);
    await client.query(`UPDATE "Payment" SET "status" = 'PARTIALLY_REFUNDED' WHERE "id" = $1`, [fixture.paymentId]);
    await client.query("SET CONSTRAINTS ALL IMMEDIATE");
    const partial = await client.query(`SELECT "status" FROM "Payment" WHERE "id" = $1`, [fixture.paymentId]);
    assert.equal(partial.rows[0].status, "PARTIALLY_REFUNDED");

    await client.query("SET CONSTRAINTS ALL DEFERRED");
    await cancelOrderAndRefund(client, fixture, fixture.orders[1]!);
    await client.query(`UPDATE "Payment" SET "status" = 'REFUNDED' WHERE "id" = $1`, [fixture.paymentId]);
    await client.query("SET CONSTRAINTS ALL IMMEDIATE");
    const full = await client.query(`SELECT "status", "paidAt" IS NOT NULL AS "everPaid" FROM "Payment" WHERE "id" = $1`, [fixture.paymentId]);
    assert.deepEqual(full.rows[0], { status: "REFUNDED", everPaid: true });
    const stock = await client.query(`SELECT "stockQuantity" FROM "Product" WHERE "id" = ANY($1::uuid[])`, [fixture.orders.map((order) => order.productId)]);
    assert.deepEqual(stock.rows.map((row) => row.stockQuantity), [10, 10]);
    await expectConstraintFailure(client, () => client.query(
      `INSERT INTO "Payment" ("id", "checkoutOrderId", "status", "totalAmountMinor", "idempotencyKey", "paidAt", "updatedAt")
       VALUES ($1, $2, 'PAID', $3, $4, now(), now())`,
      [randomUUID(), fixture.checkoutId, fixture.total.toString(), `second-capture:${randomUUID()}`]),
    "23505", /Payment_one_successful_attempt/);
  });
});

