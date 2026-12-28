import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import type { PrismaClient } from "../../src/generated/prisma/client.js";
import { capturePayment, type CheckoutFixture } from "./commerce-fixtures.js";
import { createCatalogFixture } from "./db-fixtures.js";
import { fulfillmentEffects, holdFulfillmentLock, waitForFulfillmentBlock } from "./fulfillment-fixtures.js";

// Deliberately independent of the production state/DTO helpers and the ordinary
// resolution fixtures. Include child rows and dispute notifications in rollback
// comparisons; order-only snapshots miss evidence/audit/registry partial writes.
export async function resolutionEffects(db: PrismaClient, fixture: CheckoutFixture) {
  const base = await fulfillmentEffects(db, fixture);
  const orderIds = fixture.orders.map(order => order.orderId);
  const disputes = await db.dispute.findMany({ where: { storeOrderId: { in: orderIds } }, orderBy: { id: "asc" }, include: {
    evidence: { orderBy: { id: "asc" } }, uploadedFiles: { orderBy: { id: "asc" } },
  } });
  const entityIds = [fixture.checkoutId, ...orderIds, ...disputes.map(dispute => dispute.id)];
  return { ...base, disputes,
    cancellations: await db.orderCancellation.findMany({ where: { storeOrderId: { in: orderIds } }, orderBy: { id: "asc" } }),
    variants: await db.productVariant.findMany({ where: { productId: { in: fixture.orders.map(order => order.productId) } }, orderBy: { id: "asc" } }),
    notifications: await db.notification.findMany({ where: { entityId: { in: entityIds } }, orderBy: { id: "asc" } }),
    audit: await db.adminAuditLog.findMany({ where: { entityId: { in: entityIds } }, orderBy: { id: "asc" } }),
  };
}

/** The first HTTP request holds shared participant locks before waiting here.
 * Prove the second request waits behind that first backend, not just that both
 * requests exist. Releasing the barrier therefore selects a deterministic winner.
 * All commands still run through their real HTTP/auth/idempotency transactions. */
export async function orderedResolutionRace<T>(db: PrismaClient, fixture: CheckoutFixture,
  first: () => PromiseLike<T>, second: () => PromiseLike<T>): Promise<[T, T]> {
  const barrier = await holdFulfillmentLock(db,
    tx => tx.$queryRaw`SELECT id FROM "CheckoutOrder" WHERE id = ${fixture.checkoutId}::uuid FOR UPDATE`);
  const leading = Promise.resolve(first());
  let following: Promise<T> | undefined;
  try {
    const [winnerPid] = await waitForFulfillmentBlock(db, barrier.pid);
    assert.ok(winnerPid);
    following = Promise.resolve(second());
    await waitForFulfillmentBlock(db, winnerPid);
    await waitForFulfillmentBlock(db, barrier.pid, 2);
  } finally {
    barrier.release();
    await barrier.done;
    // Drain requests even if a lock assertion fails, avoiding an orphan mutation
    // reaching the next test's Prisma fault instrumentation.
    await Promise.allSettled([leading, ...(following ? [following] : [])]);
  }
  assert.ok(following);
  return Promise.all([leading, following]);
}

export type ResolutionFault = "stock" | "cancellation" | "order" | "allocation" | "payment"
  | "order-history" | "allocation-history" | "notification" | "audit" | "evidence" | "upload" | "finalization" | "deferred";

/** Fixture-scoped triggers do not disable or replace any production constraint. */
export async function installResolutionFault(pool: Pool, fault: ResolutionFault, fixture: CheckoutFixture,
  actorId: string, key: string, disputeId?: string) {
  const order = fixture.orders[0]!;
  for (const id of [order.orderId, order.productId, order.allocationId, fixture.paymentId, actorId, key, ...(disputeId ? [disputeId] : [])])
    assert.match(id, /^[a-f0-9-]{36}$/);
  const name = `resolution_fault_${randomUUID().replaceAll("-", "")}`;
  let table: string, event = "UPDATE", predicate: string;
  switch (fault) {
    case "stock": table = "InventoryMovement"; event = "INSERT";
      predicate = `NEW."orderItemId" = '${order.itemId}'::uuid AND NEW."reason" = 'ORDER_CANCELLATION'`; break;
    case "cancellation": table = "OrderCancellation"; event = "INSERT"; predicate = `NEW."storeOrderId" = '${order.orderId}'::uuid`; break;
    case "order": case "deferred": table = "StoreOrder"; predicate = `NEW."id" = '${order.orderId}'::uuid`; break;
    case "allocation": table = "PaymentAllocation"; predicate = `NEW."id" = '${order.allocationId}'::uuid`; break;
    case "payment": table = "Payment"; predicate = `NEW."id" = '${fixture.paymentId}'::uuid`; break;
    case "order-history": table = "OrderStatusHistory"; event = "INSERT"; predicate = `NEW."storeOrderId" = '${order.orderId}'::uuid`; break;
    case "allocation-history": table = "PaymentAllocationStatusHistory"; event = "INSERT"; predicate = `NEW."paymentAllocationId" = '${order.allocationId}'::uuid`; break;
    case "notification": case "audit": table = fault === "notification" ? "Notification" : "AdminAuditLog"; event = "INSERT";
      predicate = `NEW."entityId" IN ('${order.orderId}'::uuid${disputeId ? `, '${disputeId}'::uuid` : ""})`; break;
    case "evidence": case "upload":
      assert.ok(disputeId); table = fault === "evidence" ? "DisputeEvidence" : "UploadedFile"; event = "INSERT";
      predicate = `NEW."disputeId" = '${disputeId}'::uuid`; break;
    case "finalization": table = "IdempotencyRecord";
      predicate = `NEW."actorUserId" = '${actorId}'::uuid AND NEW."key" = '${key}' AND NEW."status" = 'SUCCEEDED'`; break;
  }
  await pool.query(`CREATE FUNCTION "${name}"() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
    IF ${predicate} THEN RAISE EXCEPTION 'Independent resolution fixture fault'
      USING ERRCODE = '23514', CONSTRAINT = '${name}'; END IF; RETURN NEW; END $$`);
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

export async function expireResolutionClaim(pool: Pool, actorId: string, key: string) {
  await pool.query(`UPDATE "IdempotencyRecord" SET "processingStartedAt" = clock_timestamp() - interval '61 seconds',
    "lockedUntil" = clock_timestamp() - interval '1 second'
    WHERE "actorUserId" = $1 AND "key" = $2 AND "status" = 'PROCESSING'`, [actorId, key]);
}

/** Construct the self-Store identity from the outset: immutable buyer/store
 * foreign keys are never rewritten or their triggers disabled for this fixture. */
export async function seedSelfResolution(pool: Pool): Promise<CheckoutFixture> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const catalog = await createCatalogFixture(client);
    const fixture: CheckoutFixture = { buyerId: catalog.userId, checkoutId: randomUUID(), paymentId: randomUUID(),
      cartId: randomUUID(), idempotencyId: randomUUID(), total: 10000n, orders: [{ ...catalog,
        orderId: randomUUID(), itemId: randomUUID(), allocationId: randomUUID(), cartItemId: randomUUID(), amount: 10000n, fee: 500n }] };
    const order = fixture.orders[0]!;
    await client.query(`UPDATE "Store" SET "status" = 'ACTIVE' WHERE "id" = $1`, [order.storeId]);
    await client.query(`UPDATE "Product" SET "publicationStatus" = 'ACTIVE', "publishedAt" = now() WHERE "id" = $1`, [order.productId]);
    await client.query(`INSERT INTO "InventoryMovement" ("id", "storeId", "productId", "reason", "quantityBefore", "quantityDelta", "quantityAfter", "operationKey", "actorUserId")
      VALUES ($1,$2,$3,'INITIAL_STOCK',0,10,10,$4,$5)`, [randomUUID(), order.storeId, order.productId, `initial:${order.productId}`, fixture.buyerId]);
    const checkout = await client.query<{ publicNumber: string }>(`INSERT INTO "CheckoutOrder"
      ("id", "buyerId", "totalAmountMinor", "idempotencyKey", "expiresAt", "updatedAt")
      VALUES ($1,$2,10000,$3,now() + interval '30 minutes',now()) RETURNING "publicNumber"`,
      [fixture.checkoutId, fixture.buyerId, `checkout:${fixture.checkoutId}`]);
    await client.query(`INSERT INTO "CheckoutDeliverySnapshot" ("id", "checkoutOrderId", "recipientFirstName", "recipientLastName", "recipientPhone", "recipientEmail", "city", "deliveryMethod", "requestedCarrier", "branchNumber")
      VALUES ($1,$2,'Self','Fixture','+380000000000','resolution-recipient@example.invalid','Kyiv','BRANCH','DEMO_CARRIER','1')`, [randomUUID(), fixture.checkoutId]);
    await client.query(`INSERT INTO "Cart" ("id", "userId", "updatedAt") VALUES ($1,$2,now())`, [fixture.cartId, fixture.buyerId]);
    await client.query(`INSERT INTO "StoreOrder" ("id", "publicNumber", "checkoutOrderId", "sequenceNumber", "storeId", "buyerId", "itemsSubtotalMinor", "commissionRateBps", "platformFeeMinor", "sellerAmountMinor", "updatedAt")
      VALUES ($1,$2,$3,1,$4,$5,10000,500,500,9500,now())`, [order.orderId, `${checkout.rows[0]!.publicNumber}-1`, fixture.checkoutId, order.storeId, fixture.buyerId]);
    await client.query(`INSERT INTO "OrderItem" ("id", "storeOrderId", "storeId", "productId", "productName", "productSlug", "sku", "regularUnitPriceMinor", "unitPriceMinor", "discountMinor", "quantity", "lineTotalMinor")
      SELECT $1,$2,$3,p."id",p."name",p."slug",$5,10000,10000,0,1,10000 FROM "Product" p WHERE p."id" = $4`,
      [order.itemId, order.orderId, order.storeId, order.productId, order.sku]);
    await client.query(`INSERT INTO "OrderStatusHistory" ("id", "storeOrderId", "toStatus", "actorType", "actorUserId")
      VALUES ($1,$2,'PENDING_PAYMENT','BUYER',$3)`, [randomUUID(), order.orderId, fixture.buyerId]);
    await client.query(`INSERT INTO "Payment" ("id", "checkoutOrderId", "totalAmountMinor", "idempotencyKey", "updatedAt")
      VALUES ($1,$2,10000,$3,now())`, [fixture.paymentId, fixture.checkoutId, `payment:${fixture.paymentId}`]);
    await client.query(`INSERT INTO "IdempotencyRecord" ("id", "actorUserId", "scope", "key", "requestHash", "processingToken", "lockedUntil", "expiresAt", "updatedAt")
      VALUES ($1,$2,'payment.confirm',$3,$4,$5,now() + interval '1 minute',now() + interval '24 hours',now())`,
      [fixture.idempotencyId, fixture.buyerId, `confirm:${fixture.paymentId}`, "0".repeat(64), randomUUID()]);
    await capturePayment(client, fixture);
    await client.query(`UPDATE "StoreOrder" SET "status" = 'SHIPPED', "version" = 3, "confirmedAt" = now(), "processingAt" = now(), "shippedAt" = now() WHERE "id" = $1`, [order.orderId]);
    await client.query(`INSERT INTO "Shipment" ("id", "storeOrderId", "status", "carrier", "trackingNumber", "shippedAt", "updatedAt")
      VALUES ($1,$2,'SHIPPED','Self fixture',$3,now(),now())`, [randomUUID(), order.orderId, randomUUID()]);
    await client.query("COMMIT");
    return fixture;
  } catch (error) { await client.query("ROLLBACK"); throw error; }
  finally { client.release(); }
}
