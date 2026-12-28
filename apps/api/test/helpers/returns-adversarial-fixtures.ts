import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import type { PrismaClient } from "../../src/generated/prisma/client.js";
import type { CheckoutFixture } from "./commerce-fixtures.js";
import { resolutionEffects } from "./resolution-adversarial-fixtures.js";

/** Include return-owned notices/audits and append-only events, which the older
 * resolution graph intentionally does not know about. No production predicate,
 * serializer, money calculation, or return mutation is used by these assertions. */
export async function returnEffects(db: PrismaClient, fixture: CheckoutFixture) {
  const base = await resolutionEffects(db, fixture);
  const returns = await db.returnRequest.findMany({
    where: { storeOrderId: { in: fixture.orders.map(order => order.orderId) } }, orderBy: { id: "asc" },
    include: { events: { orderBy: { returnVersion: "asc" } } },
  });
  const ids = [fixture.checkoutId, ...fixture.orders.map(order => order.orderId),
    ...base.disputes.map(dispute => dispute.id), ...returns.map(row => row.id)];
  return { ...base, returns,
    notifications: await db.notification.findMany({ where: { entityId: { in: ids } }, orderBy: { id: "asc" } }),
    audit: await db.adminAuditLog.findMany({ where: { entityId: { in: ids } }, orderBy: { id: "asc" } }),
  };
}

export type ReturnFault = "receipt-row" | "receive-event" | "refund-event" | "stock" | "order" | "allocation"
  | "payment" | "notification" | "audit" | "dispute" | "denial-event" | "finalization" | "deferred" | "unknown-unique";

/** All temporary triggers have an exact fixture predicate; never disable or
 * replace a real guard. Unknown SQLSTATE/constraint failures must remain 500s. */
export async function installReturnFault(pool: Pool, fault: ReturnFault, fixture: CheckoutFixture,
  returnId: string, actorId: string, key: string, disputeId?: string) {
  const order = fixture.orders[0]!;
  for (const id of [returnId, actorId, key, order.orderId, order.itemId, order.allocationId, fixture.paymentId,
    ...(disputeId ? [disputeId] : [])]) assert.match(id, /^[a-f0-9-]{36}$/);
  const name = `returns_fault_${randomUUID().replaceAll("-", "")}`;
  let table: string, event = "UPDATE", predicate: string;
  switch (fault) {
    case "receipt-row": table = "ReturnRequest";
      predicate = `NEW."id" = '${returnId}'::uuid AND NEW."status" = 'RETURN_RECEIVED'`; break;
    case "receive-event": case "refund-event": case "denial-event": case "unknown-unique":
      table = "ReturnRequestEvent"; event = "INSERT";
      predicate = `NEW."returnRequestId" = '${returnId}'::uuid AND NEW."action" = '${fault === "denial-event" ? "ADMIN_RETURN_DENIED" : fault === "refund-event" ? "REFUND" : "RECEIVE"}'`; break;
    case "stock": table = "InventoryMovement"; event = "INSERT";
      predicate = `NEW."orderItemId" = '${order.itemId}'::uuid AND NEW."reason" = 'RETURN_RESTOCK'`; break;
    case "order": case "deferred": table = "StoreOrder"; predicate = `NEW."id" = '${order.orderId}'::uuid`; break;
    case "allocation": table = "PaymentAllocation"; predicate = `NEW."id" = '${order.allocationId}'::uuid`; break;
    case "payment": table = "Payment"; predicate = `NEW."id" = '${fixture.paymentId}'::uuid`; break;
    case "notification": case "audit": table = fault === "notification" ? "Notification" : "AdminAuditLog"; event = "INSERT";
      predicate = `NEW."entityId" = '${returnId}'::uuid`; break;
    case "dispute": assert.ok(disputeId); table = "Dispute"; predicate = `NEW."id" = '${disputeId}'::uuid`; break;
    case "finalization": table = "IdempotencyRecord";
      predicate = `NEW."actorUserId" = '${actorId}'::uuid AND NEW."key" = '${key}' AND NEW."status" = 'SUCCEEDED'`; break;
  }
  await pool.query(`CREATE FUNCTION "${name}"() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
    IF ${predicate} THEN RAISE EXCEPTION 'Independent physical-return fault'
      USING ERRCODE = '${fault === "unknown-unique" ? "23505" : "23514"}', CONSTRAINT = '${name}'; END IF;
    RETURN NEW; END $$`);
  try {
    await pool.query(fault === "deferred"
      ? `CREATE CONSTRAINT TRIGGER "${name}" AFTER ${event} ON "${table}" DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION "${name}"()`
      : `CREATE TRIGGER "${name}" BEFORE ${event} ON "${table}" FOR EACH ROW EXECUTE FUNCTION "${name}"()`);
  } catch (error) { await pool.query(`DROP FUNCTION "${name}"()`); throw error; }
  return async () => {
    try { await pool.query(`DROP TRIGGER IF EXISTS "${name}" ON "${table}"`); }
    finally { await pool.query(`DROP FUNCTION IF EXISTS "${name}"()`); }
  };
}

/** Valid historical quota rows, inserted only in their active phase. Each image
 * retains a matching private registry row. Nothing is relabelled or deleted;
 * actual boundary attachments and phase transitions always use HTTP. */
export async function seedReturnEvidenceBoundary(db: PrismaClient, disputeId: string, uploaderId: string,
  phase: "DISPUTE" | "RETURN_RECEIPT", entries: number, images: number, createdAt?: Date) {
  assert.ok(images <= entries && images >= 0 && entries >= 0);
  await db.$transaction(async tx => {
    const dispute = await tx.dispute.findUniqueOrThrow({ where: { id: disputeId } });
    if (phase === "DISPUTE") assert.ok(["OPEN", "UNDER_REVIEW"].includes(dispute.status));
    else {
      assert.equal(dispute.status, "RESOLVED"); assert.equal(dispute.decision, "BUYER"); assert.equal(dispute.returnRequired, true);
      const row = await tx.returnRequest.findUniqueOrThrow({ where: { storeOrderId: dispute.storeOrderId } });
      assert.equal(row.disputeId, disputeId); assert.ok(["APPROVED", "RETURN_SHIPPED"].includes(row.status));
    }
    for (let index = 0; index < entries; index++) {
      const file = index < images ? await tx.uploadedFile.create({ data: { ownerUserId: uploaderId, disputeId,
        purpose: "DISPUTE_EVIDENCE", storageKey: `${randomUUID()}.webp`, mimeType: "image/webp", sizeBytes: 20,
        width: 1, height: 1, sha256: "0".repeat(64), ...(createdAt ? { createdAt } : {}) } }) : null;
      await tx.disputeEvidence.create({ data: { disputeId, uploadedByUserId: uploaderId, phase,
        description: `Independent historical ${phase} quota entry ${index}`,
        uploadedFileId: file?.id ?? null, storageKey: file?.storageKey ?? null, ...(createdAt ? { createdAt } : {}) } });
    }
  });
}
