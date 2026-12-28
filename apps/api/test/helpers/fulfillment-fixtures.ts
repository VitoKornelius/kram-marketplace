import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setImmediate as yieldTurn } from "node:timers/promises";
import type { Pool, PoolClient } from "pg";
import type { Prisma, PrismaClient } from "../../src/generated/prisma/client.js";
import { capturePayment, createPendingCheckout, type CheckoutFixture } from "./commerce-fixtures.js";

export type FulfillmentStage = "PAID" | "PROCESSING" | "SHIPPED";

// Legacy paid fixtures intentionally have no quote/cart lineage. This is fixture
// construction, not a substitute for the developer's actual HTTP paid vertical.
export async function seedFulfillment(pool: Pool, options: {
  stores?: number; stage?: FulfillmentStage; paid?: boolean; amount?: bigint; shippedAt?: Date;
} = {}): Promise<CheckoutFixture> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const f = await createPendingCheckout(client, options.stores ?? 1);
    // Keep delivery data distinct from internal identities so privacy assertions
    // cannot mistake an intentionally exposed recipient address for a leaked ID.
    await client.query(`UPDATE "CheckoutDeliverySnapshot" SET "recipientEmail" = 'fulfillment-recipient@example.invalid'
      WHERE "checkoutOrderId" = $1`, [f.checkoutId]);
    if (options.amount !== undefined) {
      const first = f.orders[0]!;
      first.amount = options.amount;
      first.fee = (first.amount * 500n + 5000n) / 10000n;
      f.total = f.orders.reduce((sum, order) => sum + order.amount, 0n);
      await client.query(`UPDATE "Product" SET "priceMinor" = $2 WHERE "id" = $1`, [first.productId, first.amount.toString()]);
      await client.query(`UPDATE "OrderItem" SET "regularUnitPriceMinor" = $2, "unitPriceMinor" = $2, "lineTotalMinor" = $2 WHERE "id" = $1`,
        [first.itemId, first.amount.toString()]);
      await client.query(`UPDATE "StoreOrder" SET "itemsSubtotalMinor" = $2, "platformFeeMinor" = $3, "sellerAmountMinor" = $4 WHERE "id" = $1`,
        [first.orderId, first.amount.toString(), first.fee.toString(), (first.amount - first.fee).toString()]);
      await client.query(`UPDATE "CheckoutOrder" SET "totalAmountMinor" = $2 WHERE "id" = $1`, [f.checkoutId, f.total.toString()]);
      await client.query(`UPDATE "Payment" SET "totalAmountMinor" = $2 WHERE "id" = $1`, [f.paymentId, f.total.toString()]);
    }
    if (options.paid !== false) {
      await capturePayment(client, f);
      const stage = options.stage ?? "SHIPPED";
      if (stage !== "PAID") {
        const shippedAt = options.shippedAt ?? new Date();
        for (const order of f.orders) {
          await client.query(`UPDATE "StoreOrder" SET "status" = $2::"StoreOrderStatus", "version" = $3,
            "confirmedAt" = $4, "processingAt" = $4, "shippedAt" = $5 WHERE "id" = $1`,
            [order.orderId, stage, stage === "SHIPPED" ? 3 : 2, shippedAt, stage === "SHIPPED" ? shippedAt : null]);
          if (stage === "SHIPPED") await client.query(`INSERT INTO "Shipment"
            ("id", "storeOrderId", "status", "carrier", "trackingNumber", "shippedAt", "updatedAt")
            VALUES ($1, $2, 'SHIPPED', 'Fixture Carrier', $3, $4, now())`,
            [randomUUID(), order.orderId, randomUUID(), shippedAt]);
        }
      }
    }
    await client.query("COMMIT");
    return f;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally { client.release(); }
}

export async function fulfillmentEffects(db: PrismaClient, f: CheckoutFixture) {
  const orderIds = f.orders.map(row => row.orderId), storeIds = f.orders.map(row => row.storeId);
  return {
    checkout: await db.checkoutOrder.findUniqueOrThrow({ where: { id: f.checkoutId }, include: {
      payments: { orderBy: { id: "asc" } }, deliverySnapshot: true,
    } }),
    orders: await db.storeOrder.findMany({ where: { id: { in: orderIds } }, orderBy: { id: "asc" }, include: {
      items: { orderBy: { id: "asc" } }, shipment: true, dispute: true, returnRequest: true,
      statusHistory: { orderBy: { id: "asc" } },
      paymentAllocation: { include: { statusHistory: { orderBy: { id: "asc" } } } },
    } }),
    cart: await db.cart.findUniqueOrThrow({ where: { id: f.cartId }, include: { items: { orderBy: { id: "asc" } } } }),
    products: await db.product.findMany({ where: { id: { in: f.orders.map(row => row.productId) } }, orderBy: { id: "asc" } }),
    movements: await db.inventoryMovement.findMany({ where: { storeId: { in: storeIds } }, orderBy: { id: "asc" } }),
    notifications: await db.notification.findMany({ where: { entityId: { in: [f.checkoutId, ...orderIds] } }, orderBy: { id: "asc" } }),
    audit: await db.adminAuditLog.findMany({ where: { entityId: { in: [f.checkoutId, ...orderIds] } }, orderBy: { id: "asc" } }),
  };
}

type Tx = Prisma.TransactionClient;
function gate<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
export async function holdFulfillmentLock(db: PrismaClient, lock: (tx: Tx) => Promise<unknown>, change?: (tx: Tx) => Promise<unknown>) {
  const entered = gate<number>(), released = gate<void>();
  const done = db.$transaction(async tx => {
    await lock(tx);
    const [backend] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid()::integer AS pid`;
    entered.resolve(backend!.pid);
    await released.promise;
    if (change) await change(tx);
  }, { timeout: 15_000, maxWait: 5_000 });
  const pid = await Promise.race([entered.promise, done.then(() => { throw new Error("Barrier exited before lock acquisition"); })]);
  return { pid, done, release: () => released.resolve() };
}

export async function waitForFulfillmentBlock(db: PrismaClient, pid: number, minimum = 1): Promise<number[]> {
  const deadline = Date.now() + 5_000;
  do {
    const rows = await db.$queryRaw<{ pid: number }[]>`WITH RECURSIVE waiting(pid) AS (
      SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND ${pid}::integer = ANY(pg_blocking_pids(pid))
      UNION SELECT a.pid FROM pg_stat_activity a JOIN waiting w ON w.pid = ANY(pg_blocking_pids(a.pid))
      WHERE a.datname = current_database()
    ) SELECT pid::integer FROM waiting ORDER BY pid`;
    if (rows.length >= minimum) return rows.map(row => row.pid);
    assert.ok(Date.now() < deadline, `Expected ${minimum} real database waits behind backend ${pid}`);
    await yieldTurn();
  } while (true);
}

export async function expectShipmentConstraint(client: PoolClient, operation: () => Promise<unknown>, constraint: string) {
  await client.query("SAVEPOINT shipment_guard");
  try {
    await assert.rejects(operation, (error: unknown) => {
      const result = error as { code?: string; constraint?: string };
      assert.equal(result.code, "23514");
      assert.equal(result.constraint, constraint);
      return true;
    });
  } finally {
    await client.query("ROLLBACK TO SAVEPOINT shipment_guard");
    await client.query("RELEASE SAVEPOINT shipment_guard");
  }
}

export type FulfillmentFault = "shipment-insert" | "shipment-update" | "order-history" | "allocation"
  | "allocation-history" | "buyer-notification" | "owner-notification" | "finalization" | "deferred" | "unknown-unique";

// Each temporary trigger is a fixture-id predicate and does nothing to unrelated
// concurrent tests. No existing trigger is disabled, replaced or removed.
export async function installFulfillmentFault(pool: Pool, fault: FulfillmentFault, orderId: string, allocationId: string, actorId: string, key: string) {
  for (const id of [orderId, allocationId, actorId, key]) assert.match(id, /^[a-f0-9-]{36}$/);
  const name = `fulfillment_fault_${randomUUID().replaceAll("-", "")}`;
  let table: string, event: string, predicate: string;
  switch (fault) {
    case "shipment-insert": case "shipment-update": case "unknown-unique":
      table = "Shipment"; event = fault === "shipment-update" ? "UPDATE" : "INSERT";
      predicate = `NEW."storeOrderId" = '${orderId}'::uuid`; break;
    case "order-history":
      table = "OrderStatusHistory"; event = "INSERT"; predicate = `NEW."storeOrderId" = '${orderId}'::uuid`; break;
    case "allocation":
      table = "PaymentAllocation"; event = "UPDATE"; predicate = `NEW."id" = '${allocationId}'::uuid`; break;
    case "allocation-history":
      table = "PaymentAllocationStatusHistory"; event = "INSERT"; predicate = `NEW."paymentAllocationId" = '${allocationId}'::uuid`; break;
    case "buyer-notification": case "owner-notification":
      table = "Notification"; event = "INSERT";
      predicate = `NEW."entityId" = '${orderId}'::uuid AND NEW."type" = '${fault === "buyer-notification" ? "ORDER_COMPLETED" : "PAYMENT_RELEASED"}'`; break;
    case "deferred":
      table = "StoreOrder"; event = "UPDATE"; predicate = `NEW."id" = '${orderId}'::uuid AND NEW."status" = 'COMPLETED'`; break;
    case "finalization":
      table = "IdempotencyRecord"; event = "UPDATE";
      predicate = `NEW."actorUserId" = '${actorId}'::uuid AND NEW."key" = '${key}' AND NEW."status" = 'SUCCEEDED'`; break;
  }
  await pool.query(`CREATE FUNCTION "${name}"() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
    IF ${predicate} THEN RAISE EXCEPTION 'Independent fulfillment fixture fault'
      USING ERRCODE = '${fault === "unknown-unique" ? "23505" : "23514"}', CONSTRAINT = '${name}'; END IF;
    RETURN NEW; END $$`);
  try {
    await pool.query(fault === "deferred"
      ? `CREATE CONSTRAINT TRIGGER "${name}" AFTER ${event} ON "${table}" DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION "${name}"()`
      : `CREATE TRIGGER "${name}" BEFORE ${event} ON "${table}" FOR EACH ROW EXECUTE FUNCTION "${name}"()`);
  } catch (error) { await pool.query(`DROP FUNCTION "${name}"()`); throw error; }
  return async () => {
    await pool.query(`DROP TRIGGER IF EXISTS "${name}" ON "${table}"`);
    await pool.query(`DROP FUNCTION IF EXISTS "${name}"()`);
  };
}
