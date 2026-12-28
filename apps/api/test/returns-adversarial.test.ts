import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import request, { type Response } from "supertest";
import sharp from "sharp";
import type { DisputeReceipt, ReturnReceipt } from "@marketplace/shared";
import type { CheckoutFixture } from "./helpers/commerce-fixtures.js";
import { poolForTests } from "./helpers/db-fixtures.js";
import { deactivateFixtureCategories } from "./helpers/fixture-cleanup.js";
import { holdFulfillmentLock, seedFulfillment, waitForFulfillmentBlock } from "./helpers/fulfillment-fixtures.js";
import { expireResolutionClaim, orderedResolutionRace, seedSelfResolution } from "./helpers/resolution-adversarial-fixtures.js";
import { installReturnFault, returnEffects, seedReturnEvidenceBoundary, type ReturnFault } from "./helpers/returns-adversarial-fixtures.js";

// Deliberate opt-in. Never fall back to a developer/runtime DATABASE_URL.
// Only initial paid/shipped legacy fixtures and quota boundaries use direct DB
// setup. Every return/dispute transition runs through the authenticated HTTP API.
const testDatabase = process.env.DATABASE_TEST_URL;
if (testDatabase) {
  const url = new URL(testDatabase);
  assert.ok(["postgres:", "postgresql:"].includes(url.protocol));
  assert.match(decodeURIComponent(url.pathname.slice(1)), /(?:^|[_-])test(?:ing)?(?:$|[_-])/i,
    "Return writes require an explicitly named isolated test database");
}
const uploadDirectory = await mkdtemp(join(tmpdir(), "returns-adversarial-"));
process.env.UPLOAD_DIR = uploadDirectory;
process.env.DATABASE_URL = testDatabase ?? "postgresql://test:test@127.0.0.1:1/returns_adversarial_test";
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "returns-adversarial-test-only-secret-".repeat(4);
process.env.APP_ORIGIN = "http://localhost:8088";
process.env.COOKIE_SECURE = "false";
process.env.LOG_LEVEL = "silent";
const { createApp } = await import("../src/app.js");
const { db } = await import("../src/db.js");
const { signAccess } = await import("../src/auth/crypto.js");
const app = createApp({ credentialLimit: 1000, mailer: async () => {} });
const database = poolForTests(), actorIds = new Set<string>(), categoryIds = new Set<string>();
const skip = testDatabase ? false : "Set DATABASE_TEST_URL to an isolated database with migration 202610240012_returns applied";
type Actor = { id: string; sessionId: string; bearer: string };
type Fixture = CheckoutFixture & { buyer: Actor; sellers: Actor[] };
type Effects = Awaited<ReturnType<typeof returnEffects>>;

async function actor(id?: string, role: "USER" | "ADMIN" = "USER"): Promise<Actor> {
  if (!id) id = (await db.user.create({ data: { email: `returns-independent-${randomUUID()}@example.invalid`, role,
    firstName: "Independent", lastName: "Returns", passwordHash: "fixture-not-an-auth-credential" } })).id;
  actorIds.add(id);
  const session = await db.authSession.create({ data: { userId: id, refreshTokenHash: randomUUID() + randomUUID(),
    expiresAt: new Date(Date.now() + 3_600_000) } });
  return { id, sessionId: session.id, bearer: `Bearer ${await signAccess(id, session.id)}` };
}
async function identities(f: CheckoutFixture): Promise<Fixture> {
  for (const order of f.orders) categoryIds.add(order.categoryId);
  const buyer = await actor(f.buyerId);
  return { ...f, buyer, sellers: await Promise.all(f.orders.map(order => order.userId === buyer.id ? buyer : actor(order.userId))) };
}
async function fixture(options: Parameters<typeof seedFulfillment>[1] = {}) {
  return identities(await seedFulfillment(database!, options));
}
function post(path: string, as: Actor, body: object, key = randomUUID()) {
  return request(app).post(`/api/v1${path}`).set("Authorization", as.bearer).set("Origin", process.env.APP_ORIGIN!)
    .set("Idempotency-Key", key).send(body).timeout({ response: 12_000, deadline: 15_000 });
}
function get(path: string, as: Actor) {
  return request(app).get(`/api/v1${path}`).set("Authorization", as.bearer).timeout({ response: 12_000, deadline: 15_000 });
}
function error(response: Response, status: number, code: string) {
  assert.equal(response.status, status, JSON.stringify(response.body));
  assert.equal(response.body.error.code, code); assert.ok(response.body.error.requestId);
  assert.equal(response.headers["cache-control"], "no-store");
}
async function opened(f: Fixture, index = 0): Promise<DisputeReceipt> {
  return (await post(`/orders/${f.orders[index]!.orderId}/disputes`, f.buyer,
    { expectedVersion: 3, reason: "WRONG_ITEM", description: "The delivered item differs from the original order." }).expect(201)).body.data;
}
function requireBody(expectedVersion: number) {
  return { expectedVersion, decision: "BUYER", returnRequired: true, expectedReturnVersion: null,
    returnRequest: { reason: "WRONG_ITEM" }, decisionReason: "Physical return is required after reviewing the original evidence." };
}
async function required(f: Fixture, index = 0) {
  const dispute = await opened(f, index), admin = await actor(undefined, "ADMIN");
  const decision = (await post(`/admin/disputes/${dispute.disputeId}/resolve`, admin, requireBody(dispute.version)).expect(200)).body.data;
  const row = (await post(`/returns/${decision.returnRequest.id}/ship`, f.buyer, { expectedVersion: decision.returnRequest.version,
    returnCarrier: "Independent return carrier", returnTrackingNumber: randomUUID() }).expect(200)).body.data as ReturnReceipt;
  return { row, admin, disputeId: dispute.disputeId };
}
async function ordinary(f: Fixture, index = 0) {
  let row = (await post(`/orders/${f.orders[index]!.orderId}/returns`, f.buyer,
    { expectedVersion: 3, reason: "WRONG_ITEM" }).expect(201)).body.data as ReturnReceipt;
  row = (await post(`/seller/returns/${row.returnId}/approve`, f.sellers[index]!,
    { expectedVersion: row.version, decisionReason: "Return all ordered items." }).expect(200)).body.data;
  return (await post(`/returns/${row.returnId}/ship`, f.buyer, { expectedVersion: row.version,
    returnCarrier: "Independent return carrier", returnTrackingNumber: randomUUID() }).expect(200)).body.data as ReturnReceipt;
}
function receiveBody(row: ReturnReceipt, restockDecision: "RESTOCK" | "DO_NOT_RESTOCK" = "RESTOCK") {
  return { expectedVersion: row.version, restockDecision, reason: "All original order items physically received and inspected." };
}
function receive(f: Fixture, row: ReturnReceipt, index = 0, key = randomUUID(), body = receiveBody(row)) {
  return post(`/seller/returns/${row.returnId}/receive-and-refund`, f.sellers[index]!, body, key);
}
function denyBody(row: ReturnReceipt) {
  return { expectedVersion: row.version, expectedDisputeVersion: row.disputeVersion, finding: "RECEIPT_NOT_PROVEN",
    reason: "Reviewed all available material; actual reverse-shipment receipt was not established.", evidenceIds: [] as string[], evidenceReviewed: true };
}
function deny(row: ReturnReceipt, admin: Actor, key = randomUUID(), body = denyBody(row)) {
  return post(`/admin/returns/${row.returnId}/deny-receipt-and-release`, admin, body, key);
}
function evidence(disputeId: string, as: Actor, body: object, key = randomUUID(), seller = false) {
  return post(`${seller ? "/seller" : ""}/disputes/${disputeId}/evidence`, as, body, key);
}
async function upload(disputeId: string, as: Actor, seller = false) {
  const bytes = await sharp({ create: { width: 11, height: 7, channels: 3, background: "#278491" } }).png().toBuffer();
  return request(app).post(`/api/v1${seller ? "/seller" : ""}/disputes/${disputeId}/uploads`)
    .set("Authorization", as.bearer).set("Origin", process.env.APP_ORIGIN!).set("Idempotency-Key", randomUUID())
    .set("Content-Type", "image/png").send(bytes).timeout({ response: 12_000, deadline: 15_000 });
}
function originalDecision(state: Effects, disputeId: string) {
  const d = state.disputes.find(value => value.id === disputeId)!;
  return { status: d.status, decision: d.decision, returnRequired: d.returnRequired, decisionReason: d.decisionReason, resolvedAt: d.resolvedAt };
}
async function assertRefund(f: Fixture, row: ReturnReceipt, before: Effects, index = 0, restock = true) {
  const after = await returnEffects(db, f), target = f.orders[index]!, r = after.returns.find(value => value.id === row.returnId)!;
  const old = before.orders.find(value => value.id === target.orderId)!, order = after.orders.find(value => value.id === target.orderId)!;
  assert.equal(r.status, "REFUNDED"); assert.equal(r.version, row.version + 2);
  assert.equal(order.status, "REFUNDED"); assert.equal(order.version, old.version + 1);
  assert.equal(order.paymentAllocation!.status, "REFUNDED"); assert.equal(order.paymentAllocation!.version, old.paymentAllocation!.version + 1);
  assert.equal(r.restockDecision, restock ? "RESTOCK" : "DO_NOT_RESTOCK");
  assert.deepEqual(r.returnReceivedAt, r.refundedAt); assert.deepEqual(order.refundedAt, r.refundedAt);
  assert.deepEqual(order.paymentAllocation!.refundedAt, r.refundedAt);
  assert.deepEqual(order.shipment, old.shipment); assert.deepEqual(order.items, old.items);
  const final = r.events.slice(-2);
  assert.deepEqual(final.map(event => event.action), ["RECEIVE", "REFUND"]);
  assert.deepEqual(final.map(event => event.returnVersion), [row.version + 1, row.version + 2]);
  assert.deepEqual(final[0]!.createdAt, final[1]!.createdAt);
  assert.equal(r.events.filter(event => event.action === "RECEIVE").length, 1);
  assert.equal(r.events.filter(event => event.action === "REFUND").length, 1);
  const product = after.products.find(value => value.id === target.productId)!;
  const prior = before.products.find(value => value.id === target.productId)!;
  assert.equal(product.stockQuantity, prior.stockQuantity! + (restock ? 1 : 0));
  assert.equal(product.version, prior.version + (restock ? 1 : 0));
  assert.equal(after.movements.filter(value => value.orderItemId === target.itemId && value.reason === "RETURN_RESTOCK").length, restock ? 1 : 0);
  for (const field of ["grossAmountMinor", "commissionRateBps", "platformFeeMinor", "sellerAmountMinor", "currency"] as const)
    assert.equal(order.paymentAllocation![field], old.paymentAllocation![field]);
  assert.deepEqual(after.cart, before.cart); assert.equal(after.checkout.status, "PAID");
  const detail = (await get(`/returns/${row.returnId}`, f.buyer).expect(200)).body.data;
  assert.deepEqual(detail.history.slice(-2).map((event: { action: string }) => event.action), ["RECEIVE", "REFUND"]);
  return after;
}
async function assertDenied(f: Fixture, row: ReturnReceipt, before: Effects, admin: Actor) {
  const after = await returnEffects(db, f), r = after.returns.find(value => value.id === row.returnId)!;
  const order = after.orders.find(value => value.id === row.storeOrderId)!;
  const originalOrder = before.orders.find(value => value.id === row.storeOrderId)!;
  assert.ok(order); assert.ok(originalOrder); assert.equal(r.storeOrderId, order.id);
  assert.equal(r.status, "REJECTED"); assert.equal(r.version, row.version + 1);
  assert.equal(order.status, "COMPLETED"); assert.equal(order.paymentAllocation!.status, "RELEASED");
  assert.equal(order.version, originalOrder.version + 1);
  assert.equal(order.paymentAllocation!.version, originalOrder.paymentAllocation!.version + 1);
  assert.equal(r.returnReceivedAt, null); assert.equal(r.refundedAt, null); assert.equal(r.restockedAt, null); assert.equal(r.restockDecision, "PENDING");
  const prior = before.returns.find(value => value.id === r.id)!;
  for (const field of ["returnCarrier", "returnTrackingNumber", "returnShippedAt", "approvedAt", "approvedByUserId"] as const)
    assert.deepEqual(r[field], prior[field]);
  assert.deepEqual(order.shipment, originalOrder.shipment);
  for (const sibling of before.orders.filter(value => value.id !== order.id))
    assert.deepEqual(after.orders.find(value => value.id === sibling.id), sibling);
  assert.deepEqual(after.checkout, before.checkout); assert.deepEqual(after.products, before.products); assert.deepEqual(after.movements, before.movements);
  assert.deepEqual(originalDecision(after, row.disputeId!), originalDecision(before, row.disputeId!));
  assert.equal(after.disputes.find(value => value.id === row.disputeId)!.version,
    before.disputes.find(value => value.id === row.disputeId)!.version + 1);
  const event = r.events.at(-1)!;
  assert.equal(event.action, "ADMIN_RETURN_DENIED"); assert.equal(event.actorType, "ADMIN"); assert.equal(event.actorUserId, admin.id);
  assert.equal(r.events.some(value => ["RECEIVE", "REFUND"].includes(value.action)), false);
  assert.equal(order.statusHistory.filter(value => value.toStatus === "COMPLETED" && value.actorType === "ADMIN" && value.actorUserId === admin.id).length, 1);
  assert.equal(after.audit.filter(value => value.entityId === r.id && value.action === "RETURN_DENY_RECEIPT_AND_RELEASE").length, 1);
  assert.equal((await get(`/orders/${order.id}`, f.buyer).expect(200)).body.data.completionAuthority, "ADMIN");
  return after;
}

after(async () => {
  try {
    if (testDatabase) {
      const ids = [...actorIds];
      await db.authSession.updateMany({ where: { userId: { in: ids } }, data: { revokedAt: new Date() } });
      await db.user.updateMany({ where: { id: { in: ids } }, data: {
        status: "BLOCKED", blockedAt: new Date(), blockedReason: "Completed independent physical-return fixture" } });
      await deactivateFixtureCategories(db, [...categoryIds]);
    }
  } finally { await database?.end(); await db.$disconnect(); await rm(uploadDirectory, { recursive: true, force: true }); }
});

describe("independent physical returns: deterministic settlement and review races", { skip, concurrency: false }, () => {
  for (const winner of ["receive", "deny"] as const) test(`${winner} wins conditional receipt versus denial, preserving one terminal outcome`, async () => {
    const f = await fixture({ stores: 2 }), { row, admin } = await required(f), before = await returnEffects(db, f);
    const receiptKey = randomUUID(), denialKey = randomUUID();
    const receipt = () => receive(f, row, 0, receiptKey), denial = () => deny(row, admin, denialKey);
    const [won, lost] = await orderedResolutionRace(db, f, winner === "receive" ? receipt : denial, winner === "receive" ? denial : receipt);
    assert.equal(won.status, 200, JSON.stringify(won.body)); error(lost, 409, "STATUS_CONFLICT");
    const after = winner === "receive" ? await assertRefund(f, row, before) : await assertDenied(f, row, before, admin);
    assert.deepEqual(after.orders.find(value => value.id === f.orders[1]!.orderId), before.orders.find(value => value.id === f.orders[1]!.orderId));
    assert.deepEqual(originalDecision(after, row.disputeId!), originalDecision(before, row.disputeId!));
    assert.equal(after.checkout.payments[0]!.status, winner === "receive" ? "PARTIALLY_REFUNDED" : "PAID");
    const losingKey = winner === "receive" ? denialKey : receiptKey;
    const rejected = await db.idempotencyRecord.findFirstOrThrow({ where: { key: losingKey } });
    assert.equal(rejected.status, "FAILED"); assert.equal(rejected.errorCode, "STATUS_CONFLICT");
    assert.deepEqual((await (winner === "receive" ? receipt() : denial())).body, won.body);
    assert.deepEqual((await (winner === "receive" ? denial() : receipt())).body, lost.body);
    assert.deepEqual(await returnEffects(db, f), after);
  });

  for (const first of ["evidence", "required"] as const) test(`${first} wins required-return decision versus original-phase evidence`, async () => {
    const f = await fixture(), dispute = await opened(f), admin = await actor(undefined, "ADMIN");
    const evidenceKey = randomUUID(), decisionKey = randomUUID();
    const attach = () => evidence(dispute.disputeId, f.buyer, { expectedVersion: 0, description: "Additional original complaint proof" }, evidenceKey);
    const decide = () => post(`/admin/disputes/${dispute.disputeId}/resolve`, admin, requireBody(0), decisionKey);
    const [won, lost] = await orderedResolutionRace(db, f, first === "evidence" ? attach : decide, first === "evidence" ? decide : attach);
    assert.equal(won.status, first === "evidence" ? 201 : 200, JSON.stringify(won.body));
    // A required decision leaves attachment open, but never accepts stale review versions.
    error(lost, 409, "VERSION_CONFLICT");
    let state = await returnEffects(db, f);
    assert.equal(state.disputes[0]!.version, 1);
    if (first === "evidence") {
      assert.equal(state.returns.length, 0); assert.equal(state.disputes[0]!.evidence[0]!.phase, "DISPUTE");
      await post(`/admin/disputes/${dispute.disputeId}/resolve`, admin, requireBody(1)).expect(200);
      state = await returnEffects(db, f);
      assert.deepEqual((await attach()).body, won.body);
      assert.deepEqual(await returnEffects(db, f), state);
    } else {
      assert.equal(state.returns.length, 1); assert.equal(state.disputes[0]!.evidence.length, 0);
      await evidence(dispute.disputeId, f.buyer, { expectedVersion: 1, description: "Current receipt-phase submission" }).expect(201);
      assert.equal((await db.disputeEvidence.findFirstOrThrow({ where: { disputeId: dispute.disputeId } })).phase, "RETURN_RECEIPT");
    }
  });

  for (const action of ["deny", "admin-receive"] as const) for (const first of ["evidence", "adjudicate"] as const)
    test(`${first} wins receipt-phase evidence versus ${action}, invalidating stale reviews or closing evidence`, async () => {
      const f = await fixture(), { row, admin, disputeId } = await required(f);
      const existing = (await evidence(disputeId, f.buyer, { expectedVersion: row.disputeVersion, description: "Existing receipt proof" }).expect(201)).body.data;
      const body = action === "deny" ? { ...denyBody(row), expectedDisputeVersion: existing.version, evidenceIds: [existing.evidenceId] }
        : { ...receiveBody(row, "DO_NOT_RESTOCK"), expectedDisputeVersion: existing.version, evidenceIds: [existing.evidenceId], evidenceReviewed: true };
      const path = `/admin/returns/${row.returnId}/${action === "deny" ? "deny-receipt-and-release" : "receive-and-refund"}`;
      const attach = () => evidence(disputeId, f.buyer, { expectedVersion: existing.version, description: "New receipt fact requiring review" });
      const adjudicate = () => post(path, admin, body);
      const [won, lost] = await orderedResolutionRace(db, f, first === "evidence" ? attach : adjudicate, first === "evidence" ? adjudicate : attach);
      assert.equal(won.status, first === "evidence" ? 201 : 200, JSON.stringify(won.body));
      error(lost, 409, first === "evidence" ? "VERSION_CONFLICT" : "STATUS_CONFLICT");
      const state = await returnEffects(db, f);
      assert.equal(state.disputes[0]!.evidence.length, first === "evidence" ? 2 : 1);
      assert.equal(state.returns[0]!.status, first === "evidence" ? "RETURN_SHIPPED" : action === "deny" ? "REJECTED" : "REFUNDED");
      if (first === "evidence") await post(path, admin, { ...body, expectedDisputeVersion: won.body.data.version }).expect(200);
      const audit = await db.adminAuditLog.findFirstOrThrow({ where: { entityId: row.returnId,
        action: action === "deny" ? "RETURN_DENY_RECEIPT_AND_RELEASE" : "RETURN_RECEIVE_AND_REFUND" } });
      const metadata = audit.metadata as { evidenceReviewed: boolean; evidenceIds: string[]; disputeVersion: number;
        previousDisputeVersion?: number; evidencePhases: { phase: string; totalEntries: number }[] };
      assert.equal(metadata.evidenceReviewed, true); assert.deepEqual(metadata.evidenceIds, [existing.evidenceId]);
      assert.equal(metadata.evidencePhases.find(value => value.phase === "RETURN_RECEIPT")!.totalEntries, first === "evidence" ? 2 : 1);
      assert.equal(action === "deny" ? metadata.previousDisputeVersion : metadata.disputeVersion,
        first === "evidence" ? existing.version + 1 : existing.version);
    });

  for (const first of [0, 1]) test(`sibling return ${first} first reaches full refund with zero and >2^53 exact snapshots`, async () => {
    const f = await fixture({ stores: 2, amount: first === 0 ? 0n : 9007199254740993n });
    const rows = [await ordinary(f), await ordinary(f, 1)], before = await returnEffects(db, f);
    const results = await orderedResolutionRace(db, f, () => receive(f, rows[first]!, first), () => receive(f, rows[1 - first]!, 1 - first));
    results.forEach(response => assert.equal(response.status, 200, JSON.stringify(response.body)));
    for (const index of [0, 1]) {
      await assertRefund(f, rows[index]!, before, index);
      const receipt = results[first === index ? 0 : 1]!.body.data;
      assert.equal(receipt.refundAmountMinor, f.orders[index]!.amount.toString());
    }
    const after = await returnEffects(db, f);
    assert.equal(after.checkout.payments[0]!.status, "REFUNDED");
    assert.equal(after.checkout.payments[0]!.version, before.checkout.payments[0]!.version + 2);
    assert.equal(after.checkout.totalAmountMinor, f.total);
  });

  for (const first of ["refund", "denial"] as const) test(`sibling ${first} first retains a partial parent refund alongside existing and new releases`, async () => {
    const f = await fixture({ stores: 3 }), ordinaryRow = await ordinary(f), conditional = await required(f, 1);
    await post(`/orders/${f.orders[2]!.orderId}/confirm-receipt`, f.buyer, { expectedVersion: 3, acknowledged: true }).expect(200);
    const before = await returnEffects(db, f), refund = () => receive(f, ordinaryRow), denial = () => deny(conditional.row, conditional.admin);
    const results = await orderedResolutionRace(db, f, first === "refund" ? refund : denial, first === "refund" ? denial : refund);
    results.forEach(response => assert.equal(response.status, 200, JSON.stringify(response.body)));
    const after = await assertRefund(f, ordinaryRow, before);
    assert.equal(after.checkout.payments[0]!.status, "PARTIALLY_REFUNDED");
    assert.equal(after.checkout.payments[0]!.version, before.checkout.payments[0]!.version + 1);
    assert.deepEqual(after.orders.find(value => value.id === f.orders[2]!.orderId), before.orders.find(value => value.id === f.orders[2]!.orderId));
    const denied = after.returns.find(value => value.id === conditional.row.returnId)!;
    assert.equal(denied.status, "REJECTED"); assert.equal(denied.returnReceivedAt, null); assert.equal(denied.refundedAt, null);
    assert.equal(denied.restockedAt, null); assert.equal(denied.restockDecision, "PENDING");
    const released = after.orders.find(value => value.id === f.orders[1]!.orderId)!;
    assert.equal(released.status, "COMPLETED"); assert.equal(released.paymentAllocation!.status, "RELEASED");
    assert.deepEqual(released.shipment, before.orders.find(value => value.id === released.id)!.shipment);
    assert.deepEqual(originalDecision(after, conditional.disputeId), originalDecision(before, conditional.disputeId));
    assert.deepEqual(after.products.filter(value => value.id !== f.orders[0]!.productId), before.products.filter(value => value.id !== f.orders[0]!.productId));
  });
});

describe("independent physical returns: current identity and all-or-nothing effects", { skip, concurrency: false }, () => {
  for (const mutation of ["role", "revoked", "expired"] as const) test(`Admin ${mutation} change during a proven identity lock wait prevents denial`, async () => {
    const f = await fixture(), { row, admin } = await required(f), before = await returnEffects(db, f), key = randomUUID();
    const barrier = await holdFulfillmentLock(db,
      tx => tx.$queryRaw`SELECT id FROM "User" WHERE id = ${admin.id}::uuid FOR NO KEY UPDATE`, async tx => {
        if (mutation === "role") await tx.user.update({ where: { id: admin.id }, data: { role: "USER" } });
        else if (mutation === "revoked") await tx.authSession.update({ where: { id: admin.sessionId }, data: { revokedAt: new Date() } });
        else {
          // Use the database clock after the waiter is proven. Subtracting a
          // second can predate a freshly created session and violate its schema.
          const [session] = await tx.$queryRaw<{ createdAt: Date; expiredAt: Date }[]>`
            SELECT "createdAt", date_trunc('milliseconds', clock_timestamp()) AS "expiredAt"
            FROM "AuthSession" WHERE id = ${admin.sessionId}::uuid`;
          assert.ok(session); assert.ok(session.expiredAt > session.createdAt);
          await tx.authSession.update({ where: { id: admin.sessionId }, data: { expiresAt: session.expiredAt } });
        }
      });
    const pending = deny(row, admin, key).then(response => response);
    try { await waitForFulfillmentBlock(db, barrier.pid); }
    finally { barrier.release(); await barrier.done; await Promise.allSettled([pending]); }
    error(await pending, mutation === "role" ? 403 : 401, mutation === "role" ? "FORBIDDEN" : "SESSION_EXPIRED");
    assert.deepEqual(await returnEffects(db, f), before);
    const claim = await db.idempotencyRecord.findFirstOrThrow({ where: { key, actorUserId: admin.id } });
    assert.equal(claim.status, "PROCESSING"); assert.equal(claim.completedAt, null);
  });

  test("seller session revocation during the late stock lock rolls back receipt, restock, and refund", async () => {
    const f = await fixture(), row = await ordinary(f), before = await returnEffects(db, f);
    const barrier = await holdFulfillmentLock(db,
      tx => tx.$queryRaw`SELECT id FROM "Product" WHERE id = ${f.orders[0]!.productId}::uuid FOR UPDATE`,
      tx => tx.authSession.update({ where: { id: f.sellers[0]!.sessionId }, data: { revokedAt: new Date() } }));
    const pending = receive(f, row).then(response => response);
    try { await waitForFulfillmentBlock(db, barrier.pid); }
    finally { barrier.release(); await barrier.done; await Promise.allSettled([pending]); }
    error(await pending, 401, "SESSION_EXPIRED"); assert.deepEqual(await returnEffects(db, f), before);
  });

  const receiptFaults: ReturnFault[] = ["receipt-row", "receive-event", "stock", "refund-event", "order", "allocation", "payment",
    "notification", "finalization", "deferred", "unknown-unique"];
  for (const fault of receiptFaults) test(`seller receive ${fault} fault rolls back every fact and same-key lease retry executes once`, async () => {
    const f = await fixture({ stores: 2 }), row = await ordinary(f), before = await returnEffects(db, f), key = randomUUID();
    const remove = await installReturnFault(database!, fault, f, row.returnId, f.sellers[0]!.id, key);
    try {
      error(await receive(f, row, 0, key), 500, "INTERNAL_ERROR");
      assert.deepEqual(await returnEffects(db, f), before);
      const claim = await db.idempotencyRecord.findFirstOrThrow({ where: { key, actorUserId: f.sellers[0]!.id } });
      assert.equal(claim.status, "PROCESSING"); assert.equal(claim.completedAt, null);
      assert.equal(claim.responseBody, null); assert.equal(claim.errorCode, null);
    } finally { await remove(); }
    await expireResolutionClaim(database!, f.sellers[0]!.id, key);
    const result = await receive(f, row, 0, key).expect(200), after = await assertRefund(f, row, before);
    assert.equal(after.checkout.payments[0]!.status, "PARTIALLY_REFUNDED");
    assert.deepEqual(after.orders.find(value => value.id === f.orders[1]!.orderId), before.orders.find(value => value.id === f.orders[1]!.orderId));
    assert.deepEqual((await receive(f, row, 0, key).expect(200)).body, result.body);
    assert.deepEqual(await returnEffects(db, f), after);
  });

  const denialFaults: ReturnFault[] = ["dispute", "denial-event", "order", "allocation", "notification", "audit", "finalization", "deferred"];
  for (const fault of denialFaults) test(`Admin denial ${fault} fault preserves the original conditional BUYER decision and physical facts`, async () => {
    const f = await fixture({ stores: 2 }), { row, admin, disputeId } = await required(f), before = await returnEffects(db, f), key = randomUUID();
    const remove = await installReturnFault(database!, fault, f, row.returnId, admin.id, key, disputeId);
    try {
      error(await deny(row, admin, key), 500, "INTERNAL_ERROR"); assert.deepEqual(await returnEffects(db, f), before);
      const claim = await db.idempotencyRecord.findFirstOrThrow({ where: { key, actorUserId: admin.id } });
      assert.equal(claim.status, "PROCESSING"); assert.equal(claim.completedAt, null); assert.equal(claim.responseBody, null);
    } finally { await remove(); }
    await expireResolutionClaim(database!, admin.id, key);
    const result = await deny(row, admin, key).expect(200), after = await assertDenied(f, row, before, admin);
    assert.deepEqual((await deny(row, admin, key).expect(200)).body, result.body);
    assert.deepEqual(await returnEffects(db, f), after);
  });

  test("Admin receipt audit failure cannot leave a receipt or refund without its review record", async () => {
    const f = await fixture(), { row, admin, disputeId } = await required(f);
    const attached = (await evidence(disputeId, f.buyer, { expectedVersion: row.disputeVersion, description: "Confirmed receipt proof" }).expect(201)).body.data;
    const key = randomUUID(), body = { ...receiveBody(row, "DO_NOT_RESTOCK"), expectedDisputeVersion: attached.version,
      evidenceIds: [attached.evidenceId], evidenceReviewed: true }, before = await returnEffects(db, f);
    const execute = () => post(`/admin/returns/${row.returnId}/receive-and-refund`, admin, body, key);
    const remove = await installReturnFault(database!, "audit", f, row.returnId, admin.id, key, disputeId);
    try { error(await execute(), 500, "INTERNAL_ERROR"); assert.deepEqual(await returnEffects(db, f), before); }
    finally { await remove(); }
    await expireResolutionClaim(database!, admin.id, key); await execute().expect(200);
    const after = await assertRefund(f, row, before, 0, false);
    assert.deepEqual(originalDecision(after, disputeId), originalDecision(before, disputeId));
    assert.equal(after.audit.filter(value => value.entityId === row.returnId && value.action === "RETURN_RECEIVE_AND_REFUND").length, 1);
  });
});

describe("independent physical returns: exact replay compatibility and payload identity", { skip, concurrency: false }, () => {
  test("stored Block12 BUYER/true unavailability keeps its historical hash and body across required-return execution", async () => {
    const f = await fixture(), dispute = await opened(f), admin = await actor(undefined, "ADMIN"), key = randomUUID();
    const body = { expectedVersion: 0, decision: "BUYER", returnRequired: true, decisionReason: "Legacy reviewed physical return" };
    // Intentionally spelled out in Block12 canonical-key order, independent of
    // current canonicalization/validation helpers. New optional fields must not
    // be inserted into this payload by normalization on replay.
    const hash = createHash("sha256").update(JSON.stringify({ decision: "BUYER", decisionReason: body.decisionReason,
      disputeId: dispute.disputeId, expectedVersion: 0, returnRequired: true })).digest("hex");
    const saved = { error: { code: "RETURN_WORKFLOW_UNAVAILABLE", message: "Legacy Block12 physical-return workflow is unavailable.", requestId: randomUUID() } };
    await db.idempotencyRecord.create({ data: { actorUserId: admin.id, scope: "DISPUTE_RESOLVE", key, requestHash: hash,
      status: "FAILED", lockedUntil: new Date(Date.now() + 60_000), expiresAt: new Date(Date.now() + 86_400_000),
      responseStatus: 409, responseBody: saved, errorCode: "RETURN_WORKFLOW_UNAVAILABLE", completedAt: new Date() } });
    const before = await returnEffects(db, f);
    const replay = () => post(`/admin/disputes/${dispute.disputeId}/resolve`, admin, body, key);
    assert.deepEqual((await replay().expect(409)).body, saved); assert.deepEqual(await returnEffects(db, f), before);
    const changed = await post(`/admin/disputes/${dispute.disputeId}/resolve`, admin,
      { ...body, expectedReturnVersion: null, returnRequest: { reason: "WRONG_ITEM" } }, key);
    error(changed, 409, "IDEMPOTENCY_CONFLICT"); assert.deepEqual(await returnEffects(db, f), before);
    const newLegacy = await post(`/admin/disputes/${dispute.disputeId}/resolve`, admin, body);
    error(newLegacy, 409, "RETURN_DETAILS_REQUIRED"); assert.deepEqual(await returnEffects(db, f), before);
    await post(`/admin/disputes/${dispute.disputeId}/resolve`, admin, requireBody(0)).expect(200);
    const after = await returnEffects(db, f);
    assert.deepEqual((await replay().expect(409)).body, saved); assert.deepEqual(await returnEffects(db, f), after);
    assert.equal((await db.idempotencyRecord.findFirstOrThrow({ where: { key, actorUserId: admin.id } })).requestHash, hash);
  });

  for (const operation of ["receive", "deny"] as const) test(`${operation} exact terminal replay is stable while altered decisions, versions, and proof conflict`, async () => {
    const f = await fixture(), { row, admin } = await required(f), key = randomUUID();
    const execute = () => operation === "receive" ? receive(f, row, 0, key) : deny(row, admin, key);
    const accepted = await execute().expect(200), before = await returnEffects(db, f);
    assert.deepEqual((await execute().expect(200)).body, accepted.body);
    if (operation === "receive") {
      for (const changed of [{ ...receiveBody(row), restockDecision: "DO_NOT_RESTOCK" as const },
        { ...receiveBody(row), expectedVersion: row.version + 2 }]) error(await receive(f, row, 0, key, changed), 409, "IDEMPOTENCY_CONFLICT");
    } else {
      for (const changed of [{ ...denyBody(row), finding: "INVALID_TRACKING" }, { ...denyBody(row), evidenceIds: [randomUUID()] },
        { ...denyBody(row), expectedDisputeVersion: row.disputeVersion! + 1 }]) error(await deny(row, admin, key, changed), 409, "IDEMPOTENCY_CONFLICT");
    }
    assert.deepEqual(await returnEffects(db, f), before);
    const caller = operation === "receive" ? f.sellers[0]! : admin;
    await db.authSession.update({ where: { id: caller.sessionId }, data: { revokedAt: new Date() } });
    error(await execute(), 401, "SESSION_EXPIRED"); assert.deepEqual(await returnEffects(db, f), before);
  });
});

describe("independent physical returns: immutable evidence phase quotas", { skip, concurrency: false }, () => {
  test("full original 200/60 and receipt 60/20 allowances coexist; old-key replay neither reclassifies nor recounts", async () => {
    const f = await fixture(), dispute = await opened(f), admin = await actor(undefined, "ADMIN");
    for (const as of [f.buyer, f.sellers[0]!]) await seedReturnEvidenceBoundary(db, dispute.disputeId, as.id, "DISPUTE", 99, 29);
    const initialImage = await upload(dispute.disputeId, f.buyer); assert.equal(initialImage.status, 201);
    const initialUpload = initialImage.body.data.uploadId as string;
    const initialKey = randomUUID(), initialBody = { expectedVersion: 0, uploadId: initialUpload };
    const initial = await evidence(dispute.disputeId, f.buyer, initialBody, initialKey).expect(201);
    const sellerUpload = await upload(dispute.disputeId, f.sellers[0]!, true); assert.equal(sellerUpload.status, 201);
    await evidence(dispute.disputeId, f.sellers[0]!, { expectedVersion: 1, uploadId: sellerUpload.body.data.uploadId }, randomUUID(), true).expect(201);
    for (const seller of [false, true]) error(await evidence(dispute.disputeId, seller ? f.sellers[0]! : f.buyer,
      { expectedVersion: 2, description: "Original phase over cap" }, randomUUID(), seller), 409, "EVIDENCE_LIMIT_REACHED");
    const staged = await upload(dispute.disputeId, f.buyer); assert.equal(staged.status, 201);
    const decision = (await post(`/admin/disputes/${dispute.disputeId}/resolve`, admin, requireBody(2)).expect(200)).body.data;
    const decided = await db.dispute.findUniqueOrThrow({ where: { id: dispute.disputeId } });
    const beforeReplay = await returnEffects(db, f);
    assert.deepEqual((await evidence(dispute.disputeId, f.buyer, initialBody, initialKey).expect(201)).body, initial.body);
    assert.deepEqual(await returnEffects(db, f), beforeReplay);
    // The same attached upload cannot migrate to the new phase under another key.
    error(await evidence(dispute.disputeId, f.buyer, { expectedVersion: 3, uploadId: initialUpload }), 409, "EVIDENCE_ALREADY_ATTACHED");
    // Equal timestamps deliberately defeat phase inference from resolvedAt.
    for (const as of [f.buyer, f.sellers[0]!])
      await seedReturnEvidenceBoundary(db, dispute.disputeId, as.id, "RETURN_RECEIPT", 29, 9, decided.resolvedAt!);
    const receiptKey = randomUUID(), receiptBody = { expectedVersion: 3, uploadId: staged.body.data.uploadId };
    const attached = await evidence(dispute.disputeId, f.buyer, receiptBody, receiptKey).expect(201);
    const finalImage = await upload(dispute.disputeId, f.sellers[0]!, true); assert.equal(finalImage.status, 201);
    await evidence(dispute.disputeId, f.sellers[0]!, { expectedVersion: 4, uploadId: finalImage.body.data.uploadId }, randomUUID(), true).expect(201);
    const atCapacity = await returnEffects(db, f), rows = atCapacity.disputes[0]!.evidence;
    assert.equal(rows.length, 260); assert.equal(rows.filter(value => value.uploadedFileId !== null).length, 80);
    for (const [phase, count, images] of [["DISPUTE", 200, 60], ["RETURN_RECEIPT", 60, 20]] as const) {
      assert.equal(rows.filter(value => value.phase === phase).length, count);
      assert.equal(rows.filter(value => value.phase === phase && value.uploadedFileId !== null).length, images);
    }
    assert.equal(rows.find(value => value.id === initial.body.data.evidenceId)!.phase, "DISPUTE");
    assert.equal(rows.find(value => value.id === attached.body.data.evidenceId)!.phase, "RETURN_RECEIPT");
    assert.ok(rows.some(value => value.phase === "RETURN_RECEIPT" && value.createdAt.getTime() === decided.resolvedAt!.getTime()));
    for (const seller of [false, true]) error(await evidence(dispute.disputeId, seller ? f.sellers[0]! : f.buyer,
      { expectedVersion: 5, description: "Receipt phase over cap" }, randomUUID(), seller), 409, "EVIDENCE_LIMIT_REACHED");
    assert.deepEqual((await evidence(dispute.disputeId, f.buyer, receiptBody, receiptKey).expect(201)).body, attached.body);
    assert.deepEqual(await returnEffects(db, f), atCapacity);
    const shipped = (await post(`/returns/${decision.returnRequest.id}/ship`, f.buyer, { expectedVersion: 0,
      returnCarrier: "Quota fixture carrier", returnTrackingNumber: randomUUID() }).expect(200)).body.data as ReturnReceipt;
    await deny(shipped, admin).expect(200);
    const closed = await returnEffects(db, f);
    error(await evidence(dispute.disputeId, f.buyer, { expectedVersion: 6, description: "Evidence after final denial" }), 409, "STATUS_CONFLICT");
    error(await upload(dispute.disputeId, f.buyer), 409, "STATUS_CONFLICT");
    assert.deepEqual((await evidence(dispute.disputeId, f.buyer, initialBody, initialKey).expect(201)).body, initial.body);
    assert.deepEqual((await evidence(dispute.disputeId, f.buyer, receiptBody, receiptKey).expect(201)).body, attached.body);
    assert.deepEqual(await returnEffects(db, f), closed);
  });

  test("self-Store contexts share the same non-resetting 100 plus 30 uploader allowance", async () => {
    const f = await identities(await seedSelfResolution(database!)), dispute = await opened(f), admin = await actor(undefined, "ADMIN");
    await seedReturnEvidenceBoundary(db, dispute.disputeId, f.buyerId, "DISPUTE", 100, 0);
    await post(`/admin/disputes/${dispute.disputeId}/resolve`, admin, requireBody(0)).expect(200);
    await seedReturnEvidenceBoundary(db, dispute.disputeId, f.buyerId, "RETURN_RECEIPT", 29, 0);
    const key = randomUUID(), body = { expectedVersion: 1, description: "Shared self-Store receipt entry 30" };
    const last = await evidence(dispute.disputeId, f.buyer, body, key, true).expect(201);
    const before = await returnEffects(db, f);
    for (const seller of [false, true]) error(await evidence(dispute.disputeId, f.buyer,
      { expectedVersion: 2, description: "No second allowance through another context" }, randomUUID(), seller), 409, "EVIDENCE_LIMIT_REACHED");
    assert.deepEqual((await evidence(dispute.disputeId, f.buyer, body, key, true).expect(201)).body, last.body);
    assert.deepEqual(await returnEffects(db, f), before); assert.equal(before.disputes[0]!.evidence.length, 130);
    for (const prefix of ["", "/seller"]) {
      const detail = (await get(`${prefix}/disputes/${dispute.disputeId}`, f.buyer).expect(200)).body.data;
      assert.equal(detail.canAddEvidence, false);
      assert.ok(detail.evidence.every((value: { authorContext: string }) => value.authorContext === "BUYER_AND_SELLER"));
      assert.equal(detail.evidencePhases.find((value: { phase: string }) => value.phase === "RETURN_RECEIPT").ownEntries, 30);
    }
  });

  test("receipt image 10 is accepted, image 11 is rejected, text remains available, and caller phase cannot bypass limits", async () => {
    const f = await fixture(), { row, disputeId } = await required(f);
    await seedReturnEvidenceBoundary(db, disputeId, f.buyerId, "RETURN_RECEIPT", 9, 9);
    const tenth = await upload(disputeId, f.buyer); assert.equal(tenth.status, 201);
    await evidence(disputeId, f.buyer, { expectedVersion: row.disputeVersion, uploadId: tenth.body.data.uploadId }).expect(201);
    const eleventh = await upload(disputeId, f.buyer); assert.equal(eleventh.status, 201);
    const before = await returnEffects(db, f), currentVersion = row.disputeVersion! + 1;
    error(await evidence(disputeId, f.buyer, { expectedVersion: currentVersion, uploadId: eleventh.body.data.uploadId }), 409, "EVIDENCE_LIMIT_REACHED");
    error(await evidence(disputeId, f.buyer, { expectedVersion: currentVersion, uploadId: eleventh.body.data.uploadId, phase: "DISPUTE" }), 400, "VALIDATION_ERROR");
    assert.deepEqual(await returnEffects(db, f), before);
    await evidence(disputeId, f.buyer, { expectedVersion: currentVersion, description: "Text allowed after the image cap" }).expect(201);
    const entries = await db.disputeEvidence.findMany({ where: { disputeId } });
    assert.equal(entries.length, 11); assert.equal(entries.filter(value => value.uploadedFileId !== null).length, 10);
    assert.ok(entries.every(value => value.phase === "RETURN_RECEIPT"));
    assert.equal(await db.disputeEvidence.count({ where: { uploadedFileId: eleventh.body.data.uploadId } }), 0);
  });

  test("phase transition does not reset the shared staged-upload cap; attaching an original staged image consumes receipt quota once", async () => {
    const f = await fixture(), dispute = await opened(f), admin = await actor(undefined, "ADMIN");
    const real = await upload(dispute.disputeId, f.buyer); assert.equal(real.status, 201);
    await db.uploadedFile.createMany({ data: Array.from({ length: 29 }, () => ({ ownerUserId: f.buyerId, disputeId: dispute.disputeId,
      purpose: "DISPUTE_EVIDENCE", storageKey: `${randomUUID()}.webp`, mimeType: "image/webp", sizeBytes: 20,
      width: 1, height: 1, sha256: "0".repeat(64) })) });
    error(await upload(dispute.disputeId, f.buyer), 409, "UPLOAD_LIMIT_REACHED");
    await post(`/admin/disputes/${dispute.disputeId}/resolve`, admin, requireBody(0)).expect(200);
    error(await upload(dispute.disputeId, f.buyer), 409, "UPLOAD_LIMIT_REACHED");
    const key = randomUUID(), body = { expectedVersion: 1, uploadId: real.body.data.uploadId };
    const attached = await evidence(dispute.disputeId, f.buyer, body, key).expect(201);
    const next = await upload(dispute.disputeId, f.buyer); assert.equal(next.status, 201);
    const before = await returnEffects(db, f);
    assert.deepEqual((await evidence(dispute.disputeId, f.buyer, body, key).expect(201)).body, attached.body);
    assert.deepEqual(await returnEffects(db, f), before);
    assert.equal(before.disputes[0]!.version, 2); assert.equal(before.disputes[0]!.evidence.length, 1);
    assert.equal(before.disputes[0]!.evidence[0]!.phase, "RETURN_RECEIPT");
    assert.equal(before.disputes[0]!.uploadedFiles.length, 31);
  });
});
