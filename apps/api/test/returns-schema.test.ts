import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, describe, test } from "node:test";
import type { PoolClient } from "pg";
import { capturePayment, createPendingCheckout, type CheckoutFixture, type OrderFixture } from "./helpers/commerce-fixtures.js";
import { poolForTests, withRollback } from "./helpers/db-fixtures.js";

// Explicit test-database opt-in; never use DATABASE_URL or a default database.
const target = process.env.DATABASE_TEST_URL;
if (target) assert.match(new URL(target).pathname, /(?:^|[_/-])test(?:ing)?(?:$|[_-])/i);
const pool = poolForTests();
after(async () => { await pool?.end(); });

async function rejected(client: PoolClient, action: () => Promise<unknown>, code = "23514", constraint?: string) {
  await client.query("SAVEPOINT rejected_return_write");
  try {
    await assert.rejects(async () => {
      await action();
      await client.query("SET CONSTRAINTS ALL IMMEDIATE");
    }, (error: unknown) => {
      const failure = error as { code?: string; constraint?: string; message?: string };
      assert.equal(failure.code, code, failure.message);
      if (constraint) assert.equal(failure.constraint, constraint, failure.message);
      return true;
    });
  } finally {
    await client.query("ROLLBACK TO SAVEPOINT rejected_return_write");
    await client.query("RELEASE SAVEPOINT rejected_return_write");
  }
}

type Fixture = { checkout: CheckoutFixture; order: OrderFixture; returnId: string; adminId: string };
type EventInput = {
  id?: string; returnId?: string; version: number; from?: string | null; to: string; action: string;
  actorType?: string; actorId?: string | null; reason?: string | null; metadata?: unknown; createdAt?: Date;
};
async function event(client: PoolClient, f: Fixture, input: EventInput) {
  const id = input.id ?? randomUUID();
  await client.query(`INSERT INTO "ReturnRequestEvent"
    ("id","returnRequestId","returnVersion","fromStatus","toStatus","action","actorType","actorUserId","reason","metadata","createdAt")
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,COALESCE($11::timestamptz,now()))`,
  [id, input.returnId ?? f.returnId, input.version, input.from ?? null, input.to, input.action,
    input.actorType ?? "BUYER", input.actorId === undefined ? f.checkout.buyerId : input.actorId,
    input.reason ?? null, JSON.stringify(input.metadata ?? { schemaVersion: 1 }), input.createdAt ?? null]);
  return id;
}

async function fixture(client: PoolClient, orderCount = 1): Promise<Fixture> {
  const checkout = await createPendingCheckout(client, orderCount);
  await capturePayment(client, checkout);
  const order = checkout.orders[0]!;
  for (const child of checkout.orders) {
    await client.query(`INSERT INTO "Shipment"
      ("id","storeOrderId","carrier","trackingNumber","status","shippedAt","updatedAt")
      VALUES ($1,$2,'DEMO_CARRIER',$3,'SHIPPED',now(),now())`, [randomUUID(), child.orderId, randomUUID()]);
    await client.query(`UPDATE "StoreOrder" SET "status"='SHIPPED',"shippedAt"=now() WHERE "id"=$1`, [child.orderId]);
  }
  const returnId = randomUUID(), adminId = randomUUID();
  await client.query(`INSERT INTO "User" ("id","email","passwordHash","firstName","lastName","role","updatedAt")
    VALUES ($1,$2,'fixture-not-an-auth-credential','Return','Admin','ADMIN',now())`, [adminId, `return-admin-${adminId}@example.test`]);
  await client.query(`INSERT INTO "ReturnRequest" ("id","storeOrderId","buyerId","storeId","reason","comment","updatedAt")
    VALUES ($1,$2,$3,$4,'DAMAGED','Original request',now())`, [returnId, order.orderId, checkout.buyerId, order.storeId]);
  const f = { checkout, order, returnId, adminId };
  await event(client, f, { version: 0, to: "REQUESTED", action: "REQUEST" });
  await client.query("SET CONSTRAINTS ALL IMMEDIATE");
  await client.query("SET CONSTRAINTS ALL DEFERRED");
  return f;
}

async function approve(client: PoolClient, f: Fixture) {
  await client.query(`UPDATE "ReturnRequest" SET "status"='APPROVED',"version"=1,"approvedAt"=now(),
    "approvedByUserId"=$2,"decisionReason"='Seller approved' WHERE "id"=$1`, [f.returnId, f.order.userId]);
  await event(client, f, { version: 1, from: "REQUESTED", to: "APPROVED", action: "APPROVE",
    actorType: "STORE", actorId: f.order.userId, reason: "Seller approved" });
}
async function ship(client: PoolClient, f: Fixture) {
  await approve(client, f);
  await client.query(`UPDATE "ReturnRequest" SET "status"='RETURN_SHIPPED',"version"=2,
    "returnCarrier"='DEMO_RETURN',"returnTrackingNumber"=$2,"returnShippedAt"=now() WHERE "id"=$1`, [f.returnId, randomUUID()]);
  await event(client, f, { version: 2, from: "APPROVED", to: "RETURN_SHIPPED", action: "SHIP" });
}
async function dispute(client: PoolClient, f: Fixture, order = f.order) {
  const id = randomUUID();
  await client.query(`UPDATE "StoreOrder" SET "status"='DISPUTED',"disputedAt"=now() WHERE "id"=$1`, [order.orderId]);
  await client.query(`UPDATE "PaymentAllocation" SET "status"='DISPUTED' WHERE "id"=$1`, [order.allocationId]);
  await client.query(`INSERT INTO "Dispute" ("id","storeOrderId","buyerId","storeId","openedByUserId","reason","description","updatedAt")
    VALUES ($1,$2,$3,$4,$3,'DAMAGED','Please review the damaged parcel',now())`, [id, order.orderId, f.checkout.buyerId, order.storeId]);
  return id;
}
async function conditionalDecision(client: PoolClient, disputeId: string) {
  await client.query(`UPDATE "Dispute" SET "status"='RESOLVED',"decision"='BUYER',"returnRequired"=true,
    "decisionReason"='Refund after justified return receipt',"resolvedAt"=now(),"version"="version"+1 WHERE "id"=$1`, [disputeId]);
}
async function textEvidence(client: PoolClient, f: Fixture, disputeId: string, phase?: string) {
  const id = randomUUID();
  if (phase === undefined) {
    await client.query(`INSERT INTO "DisputeEvidence" ("id","disputeId","uploadedByUserId","description")
      VALUES ($1,$2,$3,'Original evidence')`, [id, disputeId, f.checkout.buyerId]);
  } else {
    await client.query(`INSERT INTO "DisputeEvidence" ("id","disputeId","uploadedByUserId","description","phase")
      VALUES ($1,$2,$3,'Return receipt evidence',$4)`, [id, disputeId, f.checkout.buyerId, phase]);
  }
  return id;
}

describe("returns schema: immutable facts and version-ordered history below HTTP", { skip: !pool }, () => {
  test("receive and refund retain their semantic order at the same timestamp, with immutable unique versions", async () => withRollback(pool!, async client => {
    const f = await fixture(client);
    await ship(client, f);
    const [refundId, receiveId] = [randomUUID(), randomUUID()].sort();
    await client.query(`UPDATE "ReturnRequest" SET "status"='RETURN_RECEIVED',"version"=3,
      "returnReceivedAt"=now(),"restockDecision"='DO_NOT_RESTOCK' WHERE "id"=$1`, [f.returnId]);
    await event(client, f, { id: receiveId!, version: 3, from: "RETURN_SHIPPED", to: "RETURN_RECEIVED", action: "RECEIVE",
      actorType: "STORE", actorId: f.order.userId });
    await client.query(`UPDATE "ReturnRequest" SET "status"='REFUNDED',"version"=4,"refundedAt"=now() WHERE "id"=$1`, [f.returnId]);
    await event(client, f, { id: refundId!, version: 4, from: "RETURN_RECEIVED", to: "REFUNDED", action: "REFUND",
      actorType: "STORE", actorId: f.order.userId });
    await client.query(`UPDATE "StoreOrder" SET "status"='REFUNDED',"refundedAt"=now() WHERE "id"=$1`, [f.order.orderId]);
    await client.query(`UPDATE "PaymentAllocation" SET "status"='REFUNDED',"refundedAt"=now() WHERE "id"=$1`, [f.order.allocationId]);
    await client.query(`UPDATE "Payment" SET "status"='REFUNDED' WHERE "id"=$1`, [f.checkout.paymentId]);
    await client.query("SET CONSTRAINTS ALL IMMEDIATE");
    const { rows } = await client.query(`SELECT "id","action","returnVersion","createdAt" FROM "ReturnRequestEvent"
      WHERE "returnRequestId"=$1 ORDER BY "returnVersion" ASC`, [f.returnId]);
    assert.deepEqual(rows.map(row => row.action), ["REQUEST", "APPROVE", "SHIP", "RECEIVE", "REFUND"]);
    assert.deepEqual(rows.map(row => row.returnVersion), [0, 1, 2, 3, 4]);
    assert.equal(rows[3]!.createdAt.getTime(), rows[4]!.createdAt.getTime());
    assert.ok(rows[3]!.id > rows[4]!.id, "UUID ordering deliberately opposes physical event order");
    await rejected(client, () => event(client, f, { version: 4, from: "RETURN_RECEIVED", to: "REFUNDED", action: "REFUND" }),
      "23505", "ReturnRequestEvent_returnRequestId_returnVersion_key");
    await rejected(client, () => client.query(`UPDATE "ReturnRequestEvent" SET "reason"='Rewritten' WHERE "id"=$1`, [receiveId]));
    await rejected(client, () => client.query(`DELETE FROM "ReturnRequestEvent" WHERE "id"=$1`, [refundId]));
    await rejected(client, () => client.query(`UPDATE "ReturnRequest" SET "status"='RETURN_RECEIVED' WHERE "id"=$1`, [f.returnId]));
    await rejected(client, () => client.query(`UPDATE "ReturnRequest" SET "decisionReason"='A different final decision' WHERE "id"=$1`, [f.returnId]));
  }));

  test("event vocabulary, actor, metadata, first-event shape and parent linkage reject malformed writes", async () => withRollback(pool!, async client => {
    const f = await fixture(client);
    await client.query(`UPDATE "ReturnRequest" SET "version"=8 WHERE "id"=$1`, [f.returnId]);
    const valid: EventInput = { version: 1, from: "REQUESTED", to: "APPROVED", action: "APPROVE" };
    const invalid: [Partial<EventInput>, string][] = [
      [{ action: "EDIT_ANYTHING" }, "ReturnRequestEvent_action"],
      [{ version: -1 }, "ReturnRequestEvent_version"],
      [{ actorType: "SYSTEM" }, "ReturnRequestEvent_actor"],
      [{ actorId: null }, "ReturnRequestEvent_actor"],
      [{ metadata: {} }, "ReturnRequestEvent_metadata"],
      [{ metadata: { schemaVersion: "1" } }, "ReturnRequestEvent_metadata"],
      [{ metadata: [] }, "ReturnRequestEvent_metadata"],
      [{ metadata: { schemaVersion: 1, details: "x".repeat(32768) } }, "ReturnRequestEvent_metadata"],
      [{ from: "APPROVED" }, "ReturnRequestEvent_changed"],
      [{ from: null }, "ReturnRequestEvent_initial"],
    ];
    for (const [patch, constraint] of invalid) {
      await rejected(client, () => event(client, f, { ...valid, ...patch }), "23514", constraint);
    }
    await rejected(client, () => event(client, f, { ...valid, actorId: randomUUID() }), "23503", "ReturnRequestEvent_actorUserId_fkey");
    await rejected(client, () => event(client, f, { ...valid, returnId: randomUUID() }), "23503", "ReturnRequestEvent_returnRequestId_fkey");
    await rejected(client, () => event(client, f, { ...valid, version: 9 }));
    await rejected(client, () => event(client, f, { ...valid, createdAt: new Date("2000-01-01T00:00:00.000Z") }));
  }));

  test("same-status dispute linkage and Admin requirement events remain representable", async () => withRollback(pool!, async client => {
    const f = await fixture(client);
    await ship(client, f);
    const disputeId = await dispute(client, f);
    await client.query(`UPDATE "ReturnRequest" SET "disputeId"=$2,"version"=3 WHERE "id"=$1`, [f.returnId, disputeId]);
    await event(client, f, { version: 3, from: "RETURN_SHIPPED", to: "RETURN_SHIPPED", action: "DISPUTE_LINKED",
      metadata: { schemaVersion: 1, disputeId } });
    await conditionalDecision(client, disputeId);
    await client.query(`UPDATE "ReturnRequest" SET "version"=4 WHERE "id"=$1`, [f.returnId]);
    await event(client, f, { version: 4, from: "RETURN_SHIPPED", to: "RETURN_SHIPPED", action: "ADMIN_RETURN_REQUIRED",
      actorType: "ADMIN", actorId: f.adminId, reason: "Existing dispatch satisfies the required-return obligation",
      metadata: { schemaVersion: 1, disputeId } });
    await client.query("SET CONSTRAINTS ALL IMMEDIATE");
    const { rows } = await client.query(`SELECT "status","returnCarrier","returnShippedAt", "version" FROM "ReturnRequest" WHERE "id"=$1`, [f.returnId]);
    assert.equal(rows[0]!.status, "RETURN_SHIPPED");
    assert.equal(rows[0]!.returnCarrier, "DEMO_RETURN");
    assert.ok(rows[0]!.returnShippedAt);
    assert.equal(rows[0]!.version, 4);
  }));

  test("a newly required return has an explicit Admin APPROVED event at version zero", async () => withRollback(pool!, async client => {
    const f = await fixture(client, 2), order = f.checkout.orders[1]!;
    const disputeId = await dispute(client, f, order), returnId = randomUUID();
    await conditionalDecision(client, disputeId);
    await client.query(`INSERT INTO "ReturnRequest"
      ("id","storeOrderId","buyerId","storeId","disputeId","reason","status","approvedAt","approvedByUserId","decisionReason","updatedAt")
      VALUES ($1,$2,$3,$4,$5,'DAMAGED','APPROVED',now(),$6,'Admin requires physical return',now())`,
    [returnId, order.orderId, f.checkout.buyerId, order.storeId, disputeId, f.adminId]);
    await event(client, f, { returnId, version: 0, to: "APPROVED", action: "ADMIN_RETURN_REQUIRED",
      actorType: "ADMIN", actorId: f.adminId, reason: "Admin requires physical return", metadata: { schemaVersion: 1, disputeId } });
    await client.query("SET CONSTRAINTS ALL IMMEDIATE");
    const { rows } = await client.query(`SELECT "returnVersion","fromStatus","toStatus","action","actorUserId"
      FROM "ReturnRequestEvent" WHERE "returnRequestId"=$1 ORDER BY "returnVersion" ASC`, [returnId]);
    assert.deepEqual(rows, [{ returnVersion: 0, fromStatus: null, toStatus: "APPROVED", action: "ADMIN_RETURN_REQUIRED", actorUserId: f.adminId }]);
  }));

  test("original request identity, reason, comment and dates cannot be replaced or deleted", async () => withRollback(pool!, async client => {
    const f = await fixture(client);
    const writes = [
      `"id"=gen_random_uuid()`, `"publicNumber"="publicNumber"+1`, `"storeOrderId"=gen_random_uuid()`,
      `"buyerId"=gen_random_uuid()`, `"storeId"=gen_random_uuid()`, `"reason"='WRONG_ITEM'`,
      `"comment"='A different original complaint'`, `"requestedAt"="requestedAt"-interval '1 second'`,
      `"createdAt"="createdAt"-interval '1 second'`,
    ];
    for (const assignment of writes) {
      await rejected(client, () => client.query(`UPDATE "ReturnRequest" SET ${assignment} WHERE "id"=$1`, [f.returnId]));
    }
    await rejected(client, () => client.query(`DELETE FROM "ReturnRequest" WHERE "id"=$1`, [f.returnId]));
  }));

  test("a dispute may be linked once and must belong to the exact order", async () => withRollback(pool!, async client => {
    const f = await fixture(client, 2);
    const ownDispute = await dispute(client, f), foreignDispute = await dispute(client, f, f.checkout.orders[1]!);
    await rejected(client, () => client.query(`UPDATE "ReturnRequest" SET "disputeId"=$2 WHERE "id"=$1`, [f.returnId, foreignDispute]), "23503");
    await client.query(`UPDATE "ReturnRequest" SET "disputeId"=$2 WHERE "id"=$1`, [f.returnId, ownDispute]);
    await rejected(client, () => client.query(`UPDATE "ReturnRequest" SET "disputeId"=NULL WHERE "id"=$1`, [f.returnId]));
    await rejected(client, () => client.query(`UPDATE "ReturnRequest" SET "disputeId"=$2 WHERE "id"=$1`, [f.returnId, foreignDispute]));
    await client.query("SET CONSTRAINTS ALL IMMEDIATE");
  }));

  test("historical approval survives cancellation and Admin reauthorization of the same request", async () => withRollback(pool!, async client => {
    const f = await fixture(client);
    await approve(client, f);
    await client.query(`UPDATE "ReturnRequest" SET "status"='CANCELLED',"version"=2,"decisionReason"='Buyer cancelled before dispatch' WHERE "id"=$1`, [f.returnId]);
    await event(client, f, { version: 2, from: "APPROVED", to: "CANCELLED", action: "CANCEL", reason: "Buyer cancelled before dispatch" });
    const before = (await client.query(`SELECT "approvedAt","approvedByUserId","requestedAt","comment" FROM "ReturnRequest" WHERE "id"=$1`, [f.returnId])).rows[0];
    const disputeId = await dispute(client, f);
    await conditionalDecision(client, disputeId);
    await client.query(`UPDATE "ReturnRequest" SET "status"='APPROVED',"disputeId"=$2,"version"=3,
      "decisionReason"='Admin requires return' WHERE "id"=$1`, [f.returnId, disputeId]);
    await event(client, f, { version: 3, from: "CANCELLED", to: "APPROVED", action: "ADMIN_RETURN_REQUIRED",
      actorType: "ADMIN", actorId: f.adminId, reason: "Admin requires return", metadata: { schemaVersion: 1, disputeId } });
    assert.deepEqual((await client.query(`SELECT "approvedAt","approvedByUserId","requestedAt","comment" FROM "ReturnRequest" WHERE "id"=$1`, [f.returnId])).rows[0], before);
    await rejected(client, () => client.query(`UPDATE "ReturnRequest" SET "approvedByUserId"=$2 WHERE "id"=$1`, [f.returnId, f.adminId]));
    await rejected(client, () => client.query(`UPDATE "ReturnRequest" SET "approvedAt"=NULL WHERE "id"=$1`, [f.returnId]));
    await client.query("SET CONSTRAINTS ALL IMMEDIATE");
  }));

  test("an ordinary rejected request can gain its first approval without erasing rejection history", async () => withRollback(pool!, async client => {
    const f = await fixture(client);
    await client.query(`UPDATE "ReturnRequest" SET "status"='REJECTED',"rejectedAt"=now(),"version"=1,"decisionReason"='Seller rejected' WHERE "id"=$1`, [f.returnId]);
    await event(client, f, { version: 1, from: "REQUESTED", to: "REJECTED", action: "REJECT", actorType: "STORE", actorId: f.order.userId, reason: "Seller rejected" });
    const before = (await client.query(`SELECT "rejectedAt" FROM "ReturnRequest" WHERE "id"=$1`, [f.returnId])).rows[0];
    const disputeId = await dispute(client, f);
    await conditionalDecision(client, disputeId);
    await client.query(`UPDATE "ReturnRequest" SET "status"='APPROVED',"disputeId"=$2,"version"=2,
      "approvedAt"=now(),"approvedByUserId"=$3,"decisionReason"='Admin requires return' WHERE "id"=$1`, [f.returnId, disputeId, f.adminId]);
    await event(client, f, { version: 2, from: "REJECTED", to: "APPROVED", action: "ADMIN_RETURN_REQUIRED", actorType: "ADMIN", actorId: f.adminId,
      reason: "Admin requires return", metadata: { schemaVersion: 1, disputeId } });
    assert.deepEqual((await client.query(`SELECT "rejectedAt" FROM "ReturnRequest" WHERE "id"=$1`, [f.returnId])).rows[0], before);
    await rejected(client, () => client.query(`UPDATE "ReturnRequest" SET "rejectedAt"=NULL WHERE "id"=$1`, [f.returnId]));
    await client.query("SET CONSTRAINTS ALL IMMEDIATE");
  }));

  test("dispatch groups, temporal order and recorded dispatch facts reject partial or retrospective edits", async () => withRollback(pool!, async client => {
    const f = await fixture(client);
    await approve(client, f);
    for (const assignment of [
      `"returnCarrier"='Carrier only'`, `"returnTrackingNumber"='Tracking only'`, `"returnShippedAt"=now()`,
      `"status"='RETURN_SHIPPED',"returnCarrier"='DEMO_RETURN',"returnTrackingNumber"='tracking',"returnShippedAt"="approvedAt"-interval '1 second'`,
      `"returnReceivedAt"=now()`, `"refundedAt"=now()`,
    ]) await rejected(client, () => client.query(`UPDATE "ReturnRequest" SET ${assignment} WHERE "id"=$1`, [f.returnId]));
    await client.query(`UPDATE "ReturnRequest" SET "status"='RETURN_SHIPPED',"version"=2,"returnCarrier"='DEMO_RETURN',
      "returnTrackingNumber"='tracking',"returnShippedAt"=now() WHERE "id"=$1`, [f.returnId]);
    await event(client, f, { version: 2, from: "APPROVED", to: "RETURN_SHIPPED", action: "SHIP" });
    for (const assignment of [
      `"returnCarrier"='Other carrier'`, `"returnTrackingNumber"='New tracking'`, `"returnShippedAt"="returnShippedAt"+interval '1 second'`,
      `"returnCarrier"=NULL,"returnTrackingNumber"=NULL,"returnShippedAt"=NULL,"status"='APPROVED'`,
      `"returnReceivedAt"="returnShippedAt"-interval '1 second'`,
    ]) await rejected(client, () => client.query(`UPDATE "ReturnRequest" SET ${assignment} WHERE "id"=$1`, [f.returnId]));
    await client.query("SET CONSTRAINTS ALL IMMEDIATE");
  }));

  test("receipt and refund require an explicit final whole-order stock disposition", async () => withRollback(pool!, async client => {
    const f = await fixture(client);
    await ship(client, f);
    await rejected(client, () => client.query(`UPDATE "ReturnRequest" SET "restockDecision"='RESTOCK' WHERE "id"=$1`, [f.returnId]));
    await client.query(`UPDATE "ReturnRequest" SET "status"='RETURN_RECEIVED',"returnReceivedAt"=now(),"version"=3 WHERE "id"=$1`, [f.returnId]);
    await event(client, f, { version: 3, from: "RETURN_SHIPPED", to: "RETURN_RECEIVED", action: "RECEIVE", actorType: "STORE", actorId: f.order.userId });
    await rejected(client, () => client.query(`UPDATE "ReturnRequest" SET "status"='REFUNDED',"refundedAt"=now() WHERE "id"=$1`, [f.returnId]), "23514", "ReturnRequest_final_restock");
    await rejected(client, () => client.query(`UPDATE "ReturnRequest" SET "status"='REFUNDED',"refundedAt"=now(),"restockDecision"='RESTOCK' WHERE "id"=$1`, [f.returnId]), "23514", "ReturnRequest_final_restock");
    await rejected(client, () => client.query(`UPDATE "ReturnRequest" SET "restockDecision"='DO_NOT_RESTOCK',"restockedAt"=now() WHERE "id"=$1`, [f.returnId]));
    await client.query(`UPDATE "ReturnRequest" SET "restockDecision"='RESTOCK',"restockedAt"=now() WHERE "id"=$1`, [f.returnId]);
    for (const assignment of [
      `"restockDecision"='DO_NOT_RESTOCK'`, `"restockDecision"='PENDING'`, `"restockedAt"=NULL`, `"returnReceivedAt"=NULL`,
    ]) await rejected(client, () => client.query(`UPDATE "ReturnRequest" SET ${assignment} WHERE "id"=$1`, [f.returnId]));
    await client.query(`UPDATE "ReturnRequest" SET "status"='REFUNDED',"refundedAt"=now(),"version"=4 WHERE "id"=$1`, [f.returnId]);
    await event(client, f, { version: 4, from: "RETURN_RECEIVED", to: "REFUNDED", action: "REFUND", actorType: "STORE", actorId: f.order.userId });
    await client.query(`UPDATE "StoreOrder" SET "status"='REFUNDED',"refundedAt"=now() WHERE "id"=$1`, [f.order.orderId]);
    await client.query(`UPDATE "PaymentAllocation" SET "status"='REFUNDED',"refundedAt"=now() WHERE "id"=$1`, [f.order.allocationId]);
    await client.query(`UPDATE "Payment" SET "status"='REFUNDED' WHERE "id"=$1`, [f.checkout.paymentId]);
    await client.query("SET CONSTRAINTS ALL IMMEDIATE");
    await rejected(client, () => client.query(`UPDATE "ReturnRequest" SET "refundedAt"="refundedAt"+interval '1 second' WHERE "id"=$1`, [f.returnId]));
  }));

  test("dispatched rejection requires matching Admin denial provenance and becomes immutable", async () => withRollback(pool!, async client => {
    const f = await fixture(client);
    await ship(client, f);
    const disputeId = await dispute(client, f);
    await conditionalDecision(client, disputeId);
    await client.query(`UPDATE "ReturnRequest" SET "disputeId"=$2 WHERE "id"=$1`, [f.returnId, disputeId]);
    const reason = "Receipt was not established after reviewing the evidence";
    const deny = () => client.query(`UPDATE "ReturnRequest" SET "status"='REJECTED',"version"=3,
      "rejectedAt"=now(),"decisionReason"=$2 WHERE "id"=$1`, [f.returnId, reason]);
    await rejected(client, deny);
    const base: EventInput = { version: 3, from: "RETURN_SHIPPED", to: "REJECTED", action: "ADMIN_RETURN_DENIED",
      actorType: "ADMIN", actorId: f.adminId, reason, metadata: { schemaVersion: 1, disputeId, finding: "RECEIPT_NOT_PROVEN" } };
    for (const patch of [
      { actorType: "STORE", actorId: f.order.userId }, { from: "APPROVED" }, { reason: " " },
      { metadata: { schemaVersion: 1, disputeId, finding: "TIMEOUT" } },
    ]) await rejected(client, async () => { await deny(); await event(client, f, { ...base, ...patch }); }, "23514", "ReturnRequestEvent_denial");
    await rejected(client, async () => { await deny(); await event(client, f, { ...base, metadata: { schemaVersion: 1, disputeId: randomUUID(), finding: "INVALID_TRACKING" } }); });
    await rejected(client, async () => { await deny(); await event(client, f, { ...base, reason: "Different decision reason" }); });
    await deny();
    const denialId = await event(client, f, base);
    await client.query(`UPDATE "StoreOrder" SET "status"='COMPLETED',"completedAt"=now() WHERE "id"=$1`, [f.order.orderId]);
    await client.query(`UPDATE "PaymentAllocation" SET "status"='RELEASED',"releasedAt"=now() WHERE "id"=$1`, [f.order.allocationId]);
    await client.query(`UPDATE "Dispute" SET "version"="version"+1 WHERE "id"=$1`, [disputeId]);
    await client.query("SET CONSTRAINTS ALL IMMEDIATE");
    const denied = (await client.query(`SELECT "status","returnCarrier","returnShippedAt","returnReceivedAt","refundedAt","restockedAt","restockDecision" FROM "ReturnRequest" WHERE "id"=$1`, [f.returnId])).rows[0]!;
    assert.equal(denied.status, "REJECTED");
    assert.equal(denied.returnCarrier, "DEMO_RETURN");
    assert.ok(denied.returnShippedAt);
    assert.equal(denied.returnReceivedAt, null);
    assert.equal(denied.refundedAt, null);
    assert.equal(denied.restockedAt, null);
    assert.equal(denied.restockDecision, "PENDING");
    for (const assignment of [`"status"='APPROVED'`, `"status"='RETURN_RECEIVED',"returnReceivedAt"=now()`, `"version"="version"+1`, `"decisionReason"='Rewritten denial'`]) {
      await rejected(client, () => client.query(`UPDATE "ReturnRequest" SET ${assignment} WHERE "id"=$1`, [f.returnId]));
    }
    await rejected(client, () => client.query(`DELETE FROM "ReturnRequestEvent" WHERE "id"=$1`, [denialId]));
    const decided = (await client.query(`SELECT "status","decision","returnRequired","decisionReason" FROM "Dispute" WHERE "id"=$1`, [disputeId])).rows[0];
    assert.deepEqual(decided, { status: "RESOLVED", decision: "BUYER", returnRequired: true, decisionReason: "Refund after justified return receipt" });
  }));

  test("resolved decisions stay final while both immutable evidence phases and version increments remain available", async () => withRollback(pool!, async client => {
    const f = await fixture(client);
    await approve(client, f);
    const disputeId = await dispute(client, f);
    await client.query(`UPDATE "ReturnRequest" SET "disputeId"=$2 WHERE "id"=$1`, [f.returnId, disputeId]);
    const originalId = await textEvidence(client, f, disputeId);
    await conditionalDecision(client, disputeId);
    const snapshot = (await client.query(`SELECT "status","decision","returnRequired","decisionReason","resolvedAt" FROM "Dispute" WHERE "id"=$1`, [disputeId])).rows[0];
    const receiptId = await textEvidence(client, f, disputeId, "RETURN_RECEIPT");
    await client.query(`UPDATE "Dispute" SET "version"="version"+1 WHERE "id"=$1`, [disputeId]);
    assert.deepEqual((await client.query(`SELECT "status","decision","returnRequired","decisionReason","resolvedAt" FROM "Dispute" WHERE "id"=$1`, [disputeId])).rows[0], snapshot);
    const { rows } = await client.query(`SELECT "id","phase","createdAt" FROM "DisputeEvidence" WHERE "disputeId"=$1 ORDER BY "phase"`, [disputeId]);
    assert.deepEqual(rows.map(row => row.phase), ["DISPUTE", "RETURN_RECEIPT"]);
    assert.equal(rows[0]!.createdAt.getTime(), rows[1]!.createdAt.getTime(), "Timestamp equality cannot determine evidence phase");
    assert.equal(rows[1]!.createdAt.getTime(), snapshot.resolvedAt.getTime());
    await rejected(client, () => textEvidence(client, f, disputeId, "THIRD_ALLOWANCE"), "23514", "DisputeEvidence_phase");
    await rejected(client, () => client.query(`UPDATE "DisputeEvidence" SET "phase"='RETURN_RECEIPT' WHERE "id"=$1`, [originalId]));
    await rejected(client, () => client.query(`UPDATE "DisputeEvidence" SET "phase"='DISPUTE' WHERE "id"=$1`, [receiptId]));
    await rejected(client, () => client.query(`DELETE FROM "DisputeEvidence" WHERE "id"=$1`, [receiptId]));
    for (const assignment of [
      `"decision"='STORE',"returnRequired"=false`, `"returnRequired"=false`, `"decisionReason"='A new final decision'`,
      `"resolvedAt"="resolvedAt"+interval '1 second'`, `"status"='OPEN',"decision"=NULL,"returnRequired"=false,"resolvedAt"=NULL`,
      `"description"='Rewritten original complaint'`,
    ]) await rejected(client, () => client.query(`UPDATE "Dispute" SET ${assignment} WHERE "id"=$1`, [disputeId]));
    await rejected(client, () => client.query(`DELETE FROM "Dispute" WHERE "id"=$1`, [disputeId]));
    await client.query("SET CONSTRAINTS ALL IMMEDIATE");
  }));
});
