import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import request, { type Response } from "supertest";
import sharp from "sharp";
import { poolForTests } from "./helpers/db-fixtures.js";
import type { CheckoutFixture } from "./helpers/commerce-fixtures.js";
import { deactivateFixtureCategories } from "./helpers/fixture-cleanup.js";
import { holdFulfillmentLock, seedFulfillment, waitForFulfillmentBlock } from "./helpers/fulfillment-fixtures.js";
import { expireResolutionClaim, installResolutionFault, orderedResolutionRace, resolutionEffects,
  seedSelfResolution, type ResolutionFault } from "./helpers/resolution-adversarial-fixtures.js";

// Independent contract assertions use HTTP results and persisted facts, never
// production resolution validators, state predicates, serializers, or writers.
const testDatabase = process.env.DATABASE_TEST_URL;
if (testDatabase) {
  const url = new URL(testDatabase);
  assert.ok(["postgres:", "postgresql:"].includes(url.protocol));
  assert.match(decodeURIComponent(url.pathname.slice(1)), /(?:^|[_-])test(?:ing)?(?:$|[_-])/i,
    "Resolution writes require an explicitly named isolated test database");
}
const uploadDirectory = await mkdtemp(join(tmpdir(), "resolution-adversarial-"));
process.env.UPLOAD_DIR = uploadDirectory;
process.env.DATABASE_URL = testDatabase ?? "postgresql://test:test@127.0.0.1:1/resolution_adversarial_test";
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "resolution-adversarial-test-only-secret-".repeat(4);
process.env.APP_ORIGIN = "http://localhost:8088";
process.env.COOKIE_SECURE = "false";
process.env.LOG_LEVEL = "silent";
const { createApp } = await import("../src/app.js");
const { db } = await import("../src/db.js");
const { signAccess } = await import("../src/auth/crypto.js");
const app = createApp({ credentialLimit: 1000, mailer: async () => {} });
const database = poolForTests();
const actorIds = new Set<string>(), categoryIds = new Set<string>();
type Actor = { id: string; sessionId: string; bearer: string };
type Fixture = CheckoutFixture & { buyer: Actor; sellers: Actor[] };
const skip = testDatabase ? false : "Set DATABASE_TEST_URL to an isolated database with all eleven migrations applied";

async function actor(id?: string, role: "USER" | "ADMIN" = "USER"): Promise<Actor> {
  if (!id) id = (await db.user.create({ data: { email: `resolution-independent-${randomUUID()}@example.invalid`, role,
    firstName: "Independent", lastName: "Resolution", passwordHash: "fixture-not-an-auth-credential" } })).id;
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
  assert.equal(response.body.error.code, code);
  assert.ok(response.body.error.requestId);
  assert.equal(response.headers["cache-control"], "no-store");
}
function cancel(f: Fixture, index = 0, expectedVersion = 2, key = randomUUID(), as = f.buyer) {
  const admin = as.id !== f.buyerId;
  return post(`${admin ? "/admin" : ""}/orders/${f.orders[index]!.orderId}/cancel`, as,
    { expectedVersion, reason: admin ? "ADMIN_DECISION" : "BUYER_CHANGED_MIND", ...(admin ? { comment: "Independent administrative cancellation" } : {}) }, key);
}
function ship(f: Fixture, index = 0) {
  return post(`/seller/orders/${f.orders[index]!.orderId}/ship`, f.sellers[index]!,
    { expectedVersion: 2, carrier: "Independent carrier", trackingNumber: randomUUID() });
}
function receipt(f: Fixture, index = 0) {
  return post(`/orders/${f.orders[index]!.orderId}/confirm-receipt`, f.buyer, { expectedVersion: 3, acknowledged: true });
}
function open(f: Fixture, index = 0, key = randomUUID()) {
  return post(`/orders/${f.orders[index]!.orderId}/disputes`, f.buyer,
    { expectedVersion: 3, reason: "NOT_RECEIVED", description: "The delivery has not arrived; please investigate." }, key);
}
async function opened(f: Fixture, index = 0) {
  return (await open(f, index).expect(201)).body.data.disputeId as string;
}
function resolve(disputeId: string, admin: Actor, decision: "STORE" | "BUYER", expectedVersion = 0, key = randomUUID()) {
  return post(`/admin/disputes/${disputeId}/resolve`, admin,
    { expectedVersion, decision, returnRequired: false, decisionReason: `Independent ${decision} decision after review` }, key);
}
function evidence(disputeId: string, as: Actor, body: object, key = randomUUID(), seller = false) {
  return post(`${seller ? "/seller" : ""}/disputes/${disputeId}/evidence`, as, body, key);
}
function upload(disputeId: string, as: Actor, bytes: Buffer, key = randomUUID(), seller = false) {
  return request(app).post(`/api/v1${seller ? "/seller" : ""}/disputes/${disputeId}/uploads`)
    .set("Authorization", as.bearer).set("Origin", process.env.APP_ORIGIN!).set("Idempotency-Key", key)
    .set("Content-Type", "image/png").send(bytes).timeout({ response: 12_000, deadline: 15_000 });
}
const png = () => sharp({ create: { width: 11, height: 7, channels: 3, background: "#278491" } }).png().toBuffer();
const imagePath = (disputeId: string, uploadId: string, scope: "BUYER" | "SELLER" | "ADMIN" = "BUYER") =>
  `${scope === "BUYER" ? "" : scope === "SELLER" ? "/seller" : "/admin"}/disputes/${disputeId}/uploads/${uploadId}`;

async function assertRefundedCancellation(f: Fixture, before: Awaited<ReturnType<typeof resolutionEffects>>, index = 0) {
  const settled = await resolutionEffects(db, f), target = f.orders[index]!;
  const original = before.orders.find(row => row.id === target.orderId)!;
  const order = settled.orders.find(row => row.id === target.orderId)!;
  assert.equal(order.status, "CANCELLED"); assert.equal(order.version, original.version + 1);
  assert.equal(order.paymentAllocation!.status, "REFUNDED");
  assert.equal(order.paymentAllocation!.version, original.paymentAllocation!.version + 1);
  assert.ok(order.cancelledAt); assert.deepEqual(order.cancelledAt, order.refundedAt);
  assert.deepEqual(order.refundedAt, order.paymentAllocation!.refundedAt);
  assert.deepEqual(order.items, original.items); assert.equal(order.shipment, null);
  assert.equal(settled.cancellations.filter(row => row.storeOrderId === target.orderId).length, 1);
  assert.equal(order.statusHistory.filter(row => row.toStatus === "CANCELLED").length, 1);
  assert.equal(order.paymentAllocation!.statusHistory.filter(row => row.toStatus === "REFUNDED").length, 1);
  const oldProduct = before.products.find(row => row.id === target.productId)!;
  const product = settled.products.find(row => row.id === target.productId)!;
  assert.equal(product.stockQuantity, oldProduct.stockQuantity! + 1); assert.equal(product.version, oldProduct.version + 1);
  const movements = settled.movements.filter(row => row.orderItemId === target.itemId && row.reason === "ORDER_CANCELLATION");
  assert.equal(movements.length, 1); assert.equal(movements[0]!.quantityBefore, oldProduct.stockQuantity);
  assert.equal(movements[0]!.quantityAfter, product.stockQuantity); assert.equal(movements[0]!.quantityDelta, 1);
  for (const field of ["grossAmountMinor", "commissionRateBps", "platformFeeMinor", "sellerAmountMinor", "currency"] as const)
    assert.equal(order.paymentAllocation![field], original.paymentAllocation![field]);
  assert.equal(settled.checkout.status, "PAID"); assert.equal(settled.checkout.successfulPaymentId, f.paymentId);
  assert.deepEqual(settled.checkout.paidAt, before.checkout.paidAt); assert.deepEqual(settled.cart, before.cart);
  return settled;
}

after(async () => {
  try {
    if (testDatabase) {
      const ids = [...actorIds];
      await db.authSession.updateMany({ where: { userId: { in: ids } }, data: { revokedAt: new Date() } });
      await db.user.updateMany({ where: { id: { in: ids } }, data: {
        status: "BLOCKED", blockedAt: new Date(), blockedReason: "Completed independent resolution fixture" } });
      await deactivateFixtureCategories(db, [...categoryIds]);
    }
  } finally { await database?.end(); await db.$disconnect(); await rm(uploadDirectory, { recursive: true, force: true }); }
});

describe("independent resolution: deterministic PostgreSQL races", { skip, concurrency: false }, () => {
  for (const winner of ["cancel", "ship"] as const) test(`${winner} wins paid cancellation versus dispatch after two proven row waits`, async () => {
    const f = await fixture({ stores: 2, stage: "PROCESSING" }), before = await resolutionEffects(db, f);
    const first = winner === "cancel" ? () => cancel(f) : () => ship(f);
    const second = winner === "cancel" ? () => ship(f) : () => cancel(f);
    const [won, lost] = await orderedResolutionRace(db, f, first, second);
    assert.equal(won.status, 200, JSON.stringify(won.body)); error(lost, 409, "STATUS_CONFLICT");
    const after = winner === "cancel" ? await assertRefundedCancellation(f, before) : await resolutionEffects(db, f);
    const target = after.orders.find(row => row.id === f.orders[0]!.orderId)!;
    assert.deepEqual(after.orders.find(row => row.id === f.orders[1]!.orderId), before.orders.find(row => row.id === f.orders[1]!.orderId));
    if (winner === "ship") {
      assert.equal(target.status, "SHIPPED"); assert.equal(target.paymentAllocation!.status, "HELD");
      assert.equal(after.cancellations.length, 0); assert.deepEqual(after.movements, before.movements);
      assert.deepEqual(after.products, before.products); assert.deepEqual(after.checkout, before.checkout);
    } else assert.equal(after.checkout.payments[0]!.status, "PARTIALLY_REFUNDED");
  });

  for (const winner of ["receipt", "dispute"] as const) test(`${winner} wins receipt versus dispute opening, preserving one allocation transition`, async () => {
    const f = await fixture(), before = await resolutionEffects(db, f);
    const [won, lost] = await orderedResolutionRace(db, f,
      winner === "receipt" ? () => receipt(f) : () => open(f), winner === "receipt" ? () => open(f) : () => receipt(f));
    assert.equal(won.status, winner === "receipt" ? 200 : 201, JSON.stringify(won.body));
    error(lost, 409, "STATUS_CONFLICT");
    const after = await resolutionEffects(db, f), order = after.orders[0]!;
    assert.equal(order.status, winner === "receipt" ? "COMPLETED" : "DISPUTED");
    assert.equal(order.paymentAllocation!.status, winner === "receipt" ? "RELEASED" : "DISPUTED");
    assert.equal(order.version, 4); assert.equal(order.paymentAllocation!.version, 1);
    assert.equal(after.disputes.length, winner === "receipt" ? 0 : 1);
    assert.equal(order.paymentAllocation!.statusHistory.length, before.orders[0]!.paymentAllocation!.statusHistory.length + 1);
    assert.deepEqual(after.products, before.products); assert.deepEqual(after.movements, before.movements);
  });

  for (const winner of ["STORE", "BUYER"] as const) test(`${winner} wins opposite Admin decisions; no second refund/release or buyer impersonation`, async () => {
    const f = await fixture(), disputeId = await opened(f), admin = await actor(undefined, "ADMIN"), other = await actor(undefined, "ADMIN");
    const before = await resolutionEffects(db, f), key = randomUUID();
    const [won, lost] = await orderedResolutionRace(db, f, () => resolve(disputeId, admin, winner, 0, key),
      () => resolve(disputeId, other, winner === "STORE" ? "BUYER" : "STORE"));
    assert.equal(won.status, 200, JSON.stringify(won.body)); error(lost, 409, "STATUS_CONFLICT");
    const after = await resolutionEffects(db, f), order = after.orders[0]!, dispute = after.disputes[0]!;
    assert.equal(dispute.status, "RESOLVED"); assert.equal(dispute.decision, winner); assert.equal(dispute.version, 1);
    assert.equal(order.status, winner === "STORE" ? "COMPLETED" : "REFUNDED");
    assert.equal(order.paymentAllocation!.status, winner === "STORE" ? "RELEASED" : "REFUNDED");
    assert.equal(order.version, 5); assert.equal(order.paymentAllocation!.version, 2);
    const final = order.statusHistory.filter(row => ["COMPLETED", "REFUNDED"].includes(row.toStatus));
    assert.equal(final.length, 1); assert.equal(final[0]!.actorType, "ADMIN"); assert.equal(final[0]!.actorUserId, admin.id);
    assert.equal(after.audit.filter(row => row.action === "DISPUTE_RESOLVE").length, 1);
    assert.deepEqual(after.products, before.products); assert.deepEqual(after.movements, before.movements);
    assert.equal(order.returnRequest, null); assert.equal(after.cancellations.length, 0);
    for (const field of ["carrier", "trackingNumber", "shippedAt", "createdAt"] as const)
      assert.deepEqual(order.shipment![field], before.orders[0]!.shipment![field]);
    if (winner === "BUYER") assert.deepEqual(order.shipment, before.orders[0]!.shipment);
    else assert.equal((await get(`/orders/${order.id}`, f.buyer).expect(200)).body.data.completionAuthority, "ADMIN");
    assert.deepEqual((await resolve(disputeId, admin, winner, 0, key)).body, won.body);
    assert.deepEqual(await resolutionEffects(db, f), after);
  });

  for (const first of ["refund", "release"] as const) test(`sibling ${first} first preserves partial parent refund while the other allocation releases`, async () => {
    const f = await fixture({ stores: 2 }), disputeId = await opened(f), admin = await actor(undefined, "ADMIN");
    const before = await resolutionEffects(db, f);
    const actions = [() => resolve(disputeId, admin, "BUYER"), () => receipt(f, 1)];
    const results = await orderedResolutionRace(db, f, actions[first === "refund" ? 0 : 1]!, actions[first === "refund" ? 1 : 0]!);
    results.forEach(response => assert.equal(response.status, 200, JSON.stringify(response.body)));
    const after = await resolutionEffects(db, f);
    assert.equal(after.orders.find(row => row.id === f.orders[0]!.orderId)!.paymentAllocation!.status, "REFUNDED");
    assert.equal(after.orders.find(row => row.id === f.orders[1]!.orderId)!.paymentAllocation!.status, "RELEASED");
    assert.equal(after.checkout.payments[0]!.status, "PARTIALLY_REFUNDED");
    assert.equal(after.checkout.payments[0]!.version, before.checkout.payments[0]!.version + 1);
    assert.deepEqual(after.products, before.products); assert.deepEqual(after.movements, before.movements);
    assert.equal(after.checkout.totalAmountMinor, before.checkout.totalAmountMinor);
  });

  for (const first of [0, 1]) test(`sibling cancellation ${first} first derives full refund by allocation count even with a zero-value target`, async () => {
    const f = await fixture({ stores: 2, stage: "PROCESSING", amount: 0n }), before = await resolutionEffects(db, f);
    const results = await orderedResolutionRace(db, f, () => cancel(f, first), () => cancel(f, 1 - first));
    results.forEach(response => assert.equal(response.status, 200, JSON.stringify(response.body)));
    const after = await assertRefundedCancellation(f, before); await assertRefundedCancellation(f, before, 1);
    assert.equal(after.checkout.payments[0]!.status, "REFUNDED");
    assert.equal(after.checkout.payments[0]!.version, before.checkout.payments[0]!.version + 2);
    assert.equal(after.cancellations.length, 2); assert.equal(after.checkout.status, "PAID");
    assert.equal(after.orders.find(row => row.id === f.orders[0]!.orderId)!.paymentAllocation!.grossAmountMinor, 0n);
  });

  for (const first of ["BUYER", "ADMIN"] as const) test(`${first} wins independent-actor duplicate cancellation without duplicate stock or money`, async () => {
    const f = await fixture({ stage: "PROCESSING" }), admin = await actor(undefined, "ADMIN"), before = await resolutionEffects(db, f);
    const sameKey = randomUUID(), buyerCommand = () => cancel(f, 0, 2, sameKey), adminCommand = () => cancel(f, 0, 2, sameKey, admin);
    const [won, lost] = await orderedResolutionRace(db, f, first === "BUYER" ? buyerCommand : adminCommand, first === "BUYER" ? adminCommand : buyerCommand);
    assert.equal(won.status, 200); error(lost, 409, "STATUS_CONFLICT");
    const after = await assertRefundedCancellation(f, before);
    assert.equal(after.cancellations[0]!.initiatedByType, first);
    assert.equal(after.audit.length, first === "ADMIN" ? 1 : 0);
    const claims = await db.idempotencyRecord.findMany({ where: { key: sameKey } });
    assert.equal(claims.length, 2); assert.equal(claims.filter(row => row.status === "SUCCEEDED").length, 1);
  });
});

describe("independent resolution: stage, attach and decision ordering", { skip, concurrency: false }, () => {
  for (const first of ["attach", "resolve"] as const) test(`${first} wins attachment versus decision; only submitted evidence invalidates the review version`, async () => {
    const f = await fixture(), disputeId = await opened(f), admin = await actor(undefined, "ADMIN"), bytes = await png();
    const uploadKey = randomUUID(), staged = await upload(disputeId, f.buyer, bytes, uploadKey).expect(201), uploadId = staged.body.data.uploadId as string;
    const before = await resolutionEffects(db, f), attachKey = randomUUID();
    assert.equal(before.disputes[0]!.version, 0); assert.equal(before.disputes[0]!.evidence.length, 0);
    const attach = () => evidence(disputeId, f.buyer, { expectedVersion: 0, uploadId }, attachKey);
    const decide = () => resolve(disputeId, admin, "BUYER");
    const [won, lost] = await orderedResolutionRace(db, f, first === "attach" ? attach : decide, first === "attach" ? decide : attach);
    assert.equal(won.status, first === "attach" ? 201 : 200, JSON.stringify(won.body));
    error(lost, 409, first === "attach" ? "VERSION_CONFLICT" : "STATUS_CONFLICT");
    const after = await resolutionEffects(db, f), dispute = after.disputes[0]!;
    assert.equal(dispute.evidence.length, first === "attach" ? 1 : 0); assert.equal(dispute.version, 1);
    assert.equal(dispute.uploadedFiles.length, 1);
    if (first === "resolve") {
      assert.equal(dispute.status, "RESOLVED");
      assert.equal(after.notifications.filter(row => row.type === "DISPUTE_EVIDENCE_ADDED").length, 0);
      await get(imagePath(disputeId, uploadId), f.buyer).expect(200);
      error(await get(imagePath(disputeId, uploadId, "SELLER"), f.sellers[0]!), 404, "RESOURCE_NOT_FOUND");
      error(await get(imagePath(disputeId, uploadId, "ADMIN"), admin), 404, "RESOURCE_NOT_FOUND");
    } else {
      assert.equal(dispute.status, "OPEN"); assert.deepEqual(after.orders, before.orders.map(order => ({ ...order, dispute: {
        ...order.dispute!, version: dispute.version, updatedAt: dispute.updatedAt,
      } })));
      await resolve(disputeId, admin, "BUYER", 1).expect(200);
      assert.deepEqual((await attach()).body, won.body, "Committed attachment replays through terminal status");
      await get(imagePath(disputeId, uploadId, "SELLER"), f.sellers[0]!).expect(200);
      await get(imagePath(disputeId, uploadId, "ADMIN"), admin).expect(200);
    }
    const settled = await resolutionEffects(db, f);
    assert.deepEqual((await upload(disputeId, f.buyer, bytes, uploadKey).expect(201)).body, staged.body);
    assert.deepEqual(await resolutionEffects(db, f), settled);
  });

  for (const first of ["stage", "resolve"] as const) test(`${first} wins registration versus decision; staging never changes the review version`, async () => {
    const f = await fixture(), disputeId = await opened(f), admin = await actor(undefined, "ADMIN"), bytes = await png();
    const before = await resolutionEffects(db, f), filesBefore = (await readdir(uploadDirectory)).sort();
    const stage = () => upload(disputeId, f.buyer, bytes), decide = () => resolve(disputeId, admin, "STORE");
    const [leading, following] = await orderedResolutionRace(db, f, first === "stage" ? stage : decide, first === "stage" ? decide : stage);
    if (first === "stage") {
      assert.equal(leading.status, 201); assert.equal(following.status, 200, JSON.stringify(following.body));
      const id = leading.body.data.uploadId as string;
      await get(imagePath(disputeId, id), f.buyer).expect(200);
      error(await get(imagePath(disputeId, id, "ADMIN"), admin), 404, "RESOURCE_NOT_FOUND");
      error(await evidence(disputeId, f.buyer, { expectedVersion: 0, uploadId: id }), 409, "STATUS_CONFLICT");
    } else {
      assert.equal(leading.status, 200); error(following, 409, "STATUS_CONFLICT");
      assert.deepEqual((await readdir(uploadDirectory)).sort(), filesBefore, "Known registration rejection cleans only its new candidate");
    }
    const after = await resolutionEffects(db, f), dispute = after.disputes[0]!;
    assert.equal(dispute.version, 1); assert.equal(dispute.evidence.length, 0);
    assert.equal(dispute.uploadedFiles.length, first === "stage" ? 1 : 0);
    assert.equal(after.notifications.filter(row => row.type === "DISPUTE_EVIDENCE_ADDED").length, 0);
    assert.deepEqual(after.products, before.products); assert.deepEqual(after.movements, before.movements);
  });

  test("concurrent same-uploader attachments race for entry 100; loser cannot exceed its own allowance", async () => {
    const f = await fixture(), disputeId = await opened(f);
    await db.disputeEvidence.createMany({ data: Array.from({ length: 99 }, (_, index) => ({ disputeId,
      uploadedByUserId: f.buyerId, description: `Existing independent entry ${index}` })) });
    const [first, second] = await orderedResolutionRace(db, f,
      () => evidence(disputeId, f.buyer, { expectedVersion: 0, description: "Hundredth" }),
      () => evidence(disputeId, f.buyer, { expectedVersion: 1, description: "Cannot become 101" }));
    assert.equal(first.status, 201); error(second, 409, "EVIDENCE_LIMIT_REACHED");
    assert.equal(await db.disputeEvidence.count({ where: { disputeId, uploadedByUserId: f.buyerId } }), 100);
    await evidence(disputeId, f.sellers[0]!, { expectedVersion: 1, description: "Independent seller allowance" }, randomUUID(), true).expect(201);
    assert.equal(await db.disputeEvidence.count({ where: { disputeId } }), 101);
  });
});

describe("independent resolution: authorization after lock waits and atomic failures", { skip, concurrency: false }, () => {
  for (const mutation of ["role", "blocked", "revoked"] as const) test(`Admin ${mutation} change committed while resolution waits is authoritative`, async () => {
    const f = await fixture(), disputeId = await opened(f), admin = await actor(undefined, "ADMIN"), before = await resolutionEffects(db, f);
    const barrier = await holdFulfillmentLock(db,
      tx => tx.$queryRaw`SELECT id FROM "User" WHERE id = ${admin.id}::uuid FOR NO KEY UPDATE`, async tx => {
        if (mutation === "role") await tx.user.update({ where: { id: admin.id }, data: { role: "USER" } });
        else if (mutation === "blocked") await tx.user.update({ where: { id: admin.id }, data: { status: "BLOCKED", blockedAt: new Date(), blockedReason: "Fixture" } });
        else await tx.authSession.update({ where: { id: admin.sessionId }, data: { revokedAt: new Date() } });
      });
    const pending = resolve(disputeId, admin, "BUYER").then(response => response);
    try { await waitForFulfillmentBlock(db, barrier.pid); } finally { barrier.release(); await barrier.done; }
    error(await pending, mutation === "revoked" ? 401 : 403,
      mutation === "role" ? "FORBIDDEN" : mutation === "blocked" ? "ACCOUNT_BLOCKED" : "SESSION_EXPIRED");
    assert.deepEqual(await resolutionEffects(db, f), before);
  });

  for (const lateLock of ["stock", "upload"] as const) test(`session revocation at the late ${lateLock} lock rolls back all business effects`, async () => {
    const f = await fixture({ stage: lateLock === "stock" ? "PROCESSING" : "SHIPPED" });
    const disputeId = lateLock === "upload" ? await opened(f) : null;
    const uploadId = disputeId ? (await upload(disputeId, f.buyer, await png()).expect(201)).body.data.uploadId as string : null;
    const before = await resolutionEffects(db, f);
    const barrier = await holdFulfillmentLock(db,
      tx => lateLock === "stock"
        ? tx.$queryRaw`SELECT id FROM "Product" WHERE id = ${f.orders[0]!.productId}::uuid FOR UPDATE`
        : tx.$queryRaw`SELECT id FROM "UploadedFile" WHERE id = ${uploadId}::uuid FOR UPDATE`,
      tx => tx.authSession.update({ where: { id: f.buyer.sessionId }, data: { revokedAt: new Date() } }));
    const pending = (lateLock === "stock" ? cancel(f) : evidence(disputeId!, f.buyer, { expectedVersion: 0, uploadId })).then(response => response);
    try { await waitForFulfillmentBlock(db, barrier.pid); } finally { barrier.release(); await barrier.done; }
    error(await pending, 401, "SESSION_EXPIRED"); assert.deepEqual(await resolutionEffects(db, f), before);
  });

  const cancellationFaults: ResolutionFault[] = ["stock", "cancellation", "order", "allocation", "payment", "order-history", "allocation-history", "notification", "audit", "finalization", "deferred"];
  for (const fault of cancellationFaults) test(`paid cancellation ${fault} fault restores the whole graph and the same expired claim retries once`, async () => {
    const f = await fixture({ stores: 2, stage: "PROCESSING" }), admin = await actor(undefined, "ADMIN"), key = randomUUID();
    const before = await resolutionEffects(db, f), remove = await installResolutionFault(database!, fault, f, admin.id, key);
    try {
      error(await cancel(f, 0, 2, key, admin), 500, "INTERNAL_ERROR");
      assert.deepEqual(await resolutionEffects(db, f), before);
      const claim = await db.idempotencyRecord.findFirstOrThrow({ where: { actorUserId: admin.id, key } });
      assert.equal(claim.status, "PROCESSING"); assert.equal(claim.responseBody, null); assert.equal(claim.completedAt, null);
    } finally { await remove(); }
    await expireResolutionClaim(database!, admin.id, key);
    const success = await cancel(f, 0, 2, key, admin).expect(200), settled = await assertRefundedCancellation(f, before);
    assert.equal(settled.audit.length, 1); assert.equal(settled.checkout.payments[0]!.status, "PARTIALLY_REFUNDED");
    assert.deepEqual(settled.orders.find(row => row.id === f.orders[1]!.orderId), before.orders.find(row => row.id === f.orders[1]!.orderId));
    assert.deepEqual((await cancel(f, 0, 2, key, admin)).body, success.body);
    assert.deepEqual(await resolutionEffects(db, f), settled);
  });

  for (const fault of ["audit", "notification", "finalization", "deferred"] as const) test(`BUYER resolution ${fault} fault preserves the open dispute and all held money`, async () => {
    const f = await fixture({ stores: 2 }), disputeId = await opened(f), admin = await actor(undefined, "ADMIN"), key = randomUUID();
    const before = await resolutionEffects(db, f), remove = await installResolutionFault(database!, fault, f, admin.id, key, disputeId);
    try {
      error(await resolve(disputeId, admin, "BUYER", 0, key), 500, "INTERNAL_ERROR");
      assert.deepEqual(await resolutionEffects(db, f), before);
    } finally { await remove(); }
    await expireResolutionClaim(database!, admin.id, key); await resolve(disputeId, admin, "BUYER", 0, key).expect(200);
    const after = await resolutionEffects(db, f);
    assert.equal(after.disputes[0]!.status, "RESOLVED"); assert.equal(after.disputes[0]!.version, 1);
    assert.equal(after.checkout.payments[0]!.status, "PARTIALLY_REFUNDED");
    assert.deepEqual(after.products, before.products); assert.deepEqual(after.movements, before.movements);
  });

  for (const fault of ["evidence", "notification", "finalization"] as const) test(`attachment ${fault} fault leaves the verified upload staged and the review version unchanged`, async () => {
    const f = await fixture(), disputeId = await opened(f), key = randomUUID();
    const uploadId = (await upload(disputeId, f.buyer, await png()).expect(201)).body.data.uploadId as string;
    const before = await resolutionEffects(db, f), remove = await installResolutionFault(database!, fault, f, f.buyerId, key, disputeId);
    try {
      error(await evidence(disputeId, f.buyer, { expectedVersion: 0, uploadId }, key), 500, "INTERNAL_ERROR");
      assert.deepEqual(await resolutionEffects(db, f), before);
    } finally { await remove(); }
    await expireResolutionClaim(database!, f.buyerId, key);
    await evidence(disputeId, f.buyer, { expectedVersion: 0, uploadId }, key).expect(201);
    assert.equal(await db.disputeEvidence.count({ where: { disputeId } }), 1);
    assert.equal((await db.dispute.findUniqueOrThrow({ where: { id: disputeId } })).version, 1);
  });
});

describe("independent resolution: private evidence, recovery and persisted uploader caps", { skip, concurrency: false }, () => {
  test("staged evidence is uploader-only; attached historical images are scoped and never generic public/private product media", async () => {
    const f = await fixture(), disputeId = await opened(f), admin = await actor(undefined, "ADMIN"), foreign = await actor();
    const staged = await upload(disputeId, f.buyer, await png()).expect(201), id = staged.body.data.uploadId as string;
    const beforeAttach = await resolutionEffects(db, f);
    assert.equal(beforeAttach.disputes[0]!.version, 0); assert.equal(beforeAttach.disputes[0]!.evidence.length, 0);
    await get(imagePath(disputeId, id), f.buyer).expect(200);
    for (const [scope, as] of [["SELLER", f.sellers[0]!], ["ADMIN", admin], ["BUYER", foreign]] as const)
      error(await get(imagePath(disputeId, id, scope), as), 404, "RESOURCE_NOT_FOUND");
    await request(app).get(`/api/v1${imagePath(disputeId, id)}`).expect(401);
    await request(app).get(`/api/v1/media/${id}`).expect(404);
    await get(`/media/${id}/private`, f.buyer).expect(404);
    error(await evidence(disputeId, f.sellers[0]!, { expectedVersion: 0, uploadId: id }, randomUUID(), true), 409, "UPLOAD_NOT_AVAILABLE");
    const attachKey = randomUUID(), attached = await evidence(disputeId, f.buyer, { expectedVersion: 0, uploadId: id }, attachKey).expect(201);
    error(await evidence(disputeId, f.buyer, { expectedVersion: 1, uploadId: id }), 409, "EVIDENCE_ALREADY_ATTACHED");
    await resolve(disputeId, admin, "BUYER", 1).expect(200);
    await db.user.updateMany({ where: { id: { in: [f.buyerId, f.sellers[0]!.id] } }, data: { status: "BLOCKED", blockedAt: new Date(), blockedReason: "Fixture" } });
    await db.store.update({ where: { id: f.orders[0]!.storeId }, data: { status: "BLOCKED" } });
    for (const [scope, as] of [["BUYER", f.buyer], ["SELLER", f.sellers[0]!], ["ADMIN", admin]] as const) {
      const image = await get(imagePath(disputeId, id, scope), as).expect(200);
      assert.equal(image.headers["content-type"], "image/webp"); assert.equal(image.headers["cache-control"], "no-store");
      const detail = await get(`${scope === "BUYER" ? "" : scope === "SELLER" ? "/seller" : "/admin"}/disputes/${disputeId}`, as).expect(200);
      const serialized = JSON.stringify(detail.body);
      for (const forbidden of ["storageKey", "uploadedByUserId", "refreshTokenHash", "passwordHash"]) assert.ok(!serialized.includes(forbidden));
      assert.equal(detail.body.data.evidence[0].authorContext, "BUYER");
    }
    assert.deepEqual((await evidence(disputeId, f.buyer, { expectedVersion: 0, uploadId: id }, attachKey)).body, attached.body);
    await request(app).get(`/api/v1/media/${id}`).expect(404); await get(`/media/${id}/private`, f.buyer).expect(404);
    error(await get(imagePath(randomUUID(), id), f.buyer), 404, "RESOURCE_NOT_FOUND");
    await db.user.update({ where: { id: admin.id }, data: { status: "BLOCKED", blockedAt: new Date(), blockedReason: "Fixture" } });
    error(await get(imagePath(disputeId, id, "ADMIN"), admin), 403, "ACCOUNT_BLOCKED");
  });

  for (const operation of ["registration", "attachment"] as const) for (const loss of ["commit acknowledgement", "HTTP response"] as const)
    test(`lost ${operation} ${loss} retains accepted data; exact replay survives resolution`, async () => {
    const f = await fixture(), disputeId = await opened(f), admin = await actor(undefined, "ADMIN"), bytes = await png(), key = randomUUID();
    const stagedId = operation === "attachment" ? (await upload(disputeId, f.buyer, bytes).expect(201)).body.data.uploadId as string : null;
    const execute = () => operation === "registration" ? upload(disputeId, f.buyer, bytes, key)
      : evidence(disputeId, f.buyer, { expectedVersion: 0, uploadId: stagedId }, key);
    // The real SQL COMMIT completes; only its client acknowledgement is lost.
    // Explicit restore is required for Prisma's proxy-backed methods.
    const client = db as unknown as { $transaction: (...args: unknown[]) => Promise<unknown> };
    const original = client.$transaction, transact = original.bind(db), originalJson = app.response.json;
    let intercepted = 0;
    if (loss === "commit acknowledgement") client.$transaction = async (...args: unknown[]) => {
        const result = await transact(...args);
        if (result && typeof result === "object" && "status" in result && result.status === 201) {
          intercepted++; throw new Error("Independent fixture: COMMIT acknowledgement lost after commit");
        }
        return result;
      };
    else app.response.json = function (body) {
      if (this.req.get("Idempotency-Key") === key && this.statusCode === 201) {
        intercepted++; this.socket?.destroy(); return this;
      }
      return originalJson.call(this, body);
    };
    try {
      if (loss === "commit acknowledgement") error(await execute(), 500, "INTERNAL_ERROR");
      else await assert.rejects(Promise.resolve(execute()), /socket hang up|aborted|ECONNRESET/);
    } finally { client.$transaction = original; app.response.json = originalJson; }
    assert.equal(intercepted, 1);
    const accepted = await db.uploadedFile.findFirstOrThrow({ where: { disputeId } });
    assert.ok((await readFile(join(uploadDirectory, accepted.storageKey))).length > 0);
    const stored = await db.idempotencyRecord.findFirstOrThrow({ where: { actorUserId: f.buyerId, key } });
    assert.equal(stored.status, "SUCCEEDED");
    await resolve(disputeId, admin, "BUYER", operation === "attachment" ? 1 : 0).expect(200);
    const beforeReplay = await resolutionEffects(db, f), files = (await readdir(uploadDirectory)).sort();
    const replay = await execute().expect(201); assert.deepEqual(replay.body, stored.responseBody);
    assert.deepEqual(await resolutionEffects(db, f), beforeReplay); assert.deepEqual((await readdir(uploadDirectory)).sort(), files);
    await get(imagePath(disputeId, accepted.id), f.buyer).expect(200);
    await db.authSession.update({ where: { id: f.buyer.sessionId }, data: { revokedAt: new Date() } });
    error(await execute(), 401, "SESSION_EXPIRED");
  });

  test("100 entries per persisted uploader allows 200 aggregate; seller evidence cannot consume buyer allowance", async () => {
    const f = await fixture(), disputeId = await opened(f);
    await db.disputeEvidence.createMany({ data: [f.buyerId, f.sellers[0]!.id].flatMap(id => Array.from({ length: 99 }, (_, index) => ({
      disputeId, uploadedByUserId: id, description: `Seeded cap boundary ${index}` }))) });
    await evidence(disputeId, f.buyer, { expectedVersion: 0, description: "Buyer 100" }).expect(201);
    error(await evidence(disputeId, f.buyer, { expectedVersion: 1, description: "Buyer 101" }), 409, "EVIDENCE_LIMIT_REACHED");
    await evidence(disputeId, f.sellers[0]!, { expectedVersion: 1, description: "Seller 100" }, randomUUID(), true).expect(201);
    const before = await resolutionEffects(db, f);
    error(await evidence(disputeId, f.sellers[0]!, { expectedVersion: 2, description: "Seller 101" }, randomUUID(), true), 409, "EVIDENCE_LIMIT_REACHED");
    assert.equal(before.disputes[0]!.evidence.length, 200); assert.equal(before.disputes[0]!.version, 2);
    assert.deepEqual(await resolutionEffects(db, f), before);
  });

  test("self-Store buyer and seller contexts share one 100-entry cap and derive BUYER_AND_SELLER from identity", async () => {
    const f = await identities(await seedSelfResolution(database!)), disputeId = await opened(f);
    await db.disputeEvidence.createMany({ data: Array.from({ length: 99 }, (_, index) => ({ disputeId,
      uploadedByUserId: f.buyerId, description: `Existing self-Store evidence ${index}` })) });
    await evidence(disputeId, f.buyer, { expectedVersion: 0, description: "Entry 100 via seller context" }, randomUUID(), true).expect(201);
    for (const seller of [false, true]) error(await evidence(disputeId, f.buyer,
      { expectedVersion: 1, description: "No second allowance" }, randomUUID(), seller), 409, "EVIDENCE_LIMIT_REACHED");
    assert.equal(await db.disputeEvidence.count({ where: { disputeId } }), 100);
    for (const prefix of ["", "/seller"]) {
      const detail = (await get(`${prefix}/disputes/${disputeId}`, f.buyer).expect(200)).body.data;
      assert.equal(detail.canAddEvidence, false);
      assert.ok(detail.evidence.every((entry: { authorContext: string }) => entry.authorContext === "BUYER_AND_SELLER"));
    }
  });

  test("30 staged uploads per uploader do not consume the other participant allowance; self-Store routes share the same staging cap", async () => {
    for (const self of [false, true]) {
      const f = self ? await identities(await seedSelfResolution(database!)) : await fixture(), disputeId = await opened(f);
      await db.uploadedFile.createMany({ data: Array.from({ length: 30 }, () => ({ ownerUserId: f.buyerId, disputeId,
        purpose: "DISPUTE_EVIDENCE", storageKey: `${randomUUID()}.webp`, mimeType: "image/webp", sizeBytes: 20,
        width: 1, height: 1, sha256: "0".repeat(64) })) });
      const files = (await readdir(uploadDirectory)).sort(), bytes = await png();
      error(await upload(disputeId, f.buyer, bytes), 409, "UPLOAD_LIMIT_REACHED");
      assert.deepEqual((await readdir(uploadDirectory)).sort(), files);
      const sellerAttempt = await upload(disputeId, f.sellers[0]!, bytes, randomUUID(), true);
      if (self) error(sellerAttempt, 409, "UPLOAD_LIMIT_REACHED");
      else assert.equal(sellerAttempt.status, 201, JSON.stringify(sellerAttempt.body));
      const after = await resolutionEffects(db, f);
      assert.equal(after.disputes[0]!.version, 0); assert.equal(after.disputes[0]!.evidence.length, 0);
      assert.equal(after.disputes[0]!.uploadedFiles.length, self ? 30 : 31);
    }
  });

  for (const self of [false, true]) test(`${self ? "self-Store" : "two-party"} image caps use persisted uploader identity and still allow text`, async () => {
    const f = self ? await identities(await seedSelfResolution(database!)) : await fixture(), disputeId = await opened(f);
    const uploaders = self ? [f.buyerId] : [f.buyerId, f.sellers[0]!.id];
    // Registry-linked immutable historical rows establish the exact boundary;
    // actual boundary uploads/attachments below still use the HTTP pipeline.
    for (const uploader of uploaders) {
      const seeded = Array.from({ length: 29 }, () => ({ id: randomUUID(), ownerUserId: uploader, disputeId,
        purpose: "DISPUTE_EVIDENCE", storageKey: `${randomUUID()}.webp`, mimeType: "image/webp", sizeBytes: 20,
        width: 1, height: 1, sha256: "0".repeat(64) }));
      await db.uploadedFile.createMany({ data: seeded });
      await db.disputeEvidence.createMany({ data: seeded.map(file => ({ disputeId, uploadedByUserId: uploader,
        uploadedFileId: file.id, storageKey: file.storageKey })) });
    }
    const bytes = await png(), buyerImage = (await upload(disputeId, f.buyer, bytes).expect(201)).body.data.uploadId as string;
    await evidence(disputeId, f.buyer, { expectedVersion: 0, uploadId: buyerImage }, randomUUID(), self).expect(201);
    const excess = (await upload(disputeId, f.buyer, bytes).expect(201)).body.data.uploadId as string;
    error(await evidence(disputeId, f.buyer, { expectedVersion: 1, uploadId: excess }), 409, "EVIDENCE_LIMIT_REACHED");
    if (self) error(await evidence(disputeId, f.buyer, { expectedVersion: 1, uploadId: excess }, randomUUID(), true), 409, "EVIDENCE_LIMIT_REACHED");
    else {
      const sellerImage = (await upload(disputeId, f.sellers[0]!, bytes, randomUUID(), true).expect(201)).body.data.uploadId as string;
      await evidence(disputeId, f.sellers[0]!, { expectedVersion: 1, uploadId: sellerImage }, randomUUID(), true).expect(201);
    }
    const version = self ? 1 : 2;
    await evidence(disputeId, f.buyer, { expectedVersion: version, description: "The image limit still permits text evidence" }).expect(201);
    const entries = await db.disputeEvidence.findMany({ where: { disputeId } });
    assert.equal(entries.filter(row => row.uploadedFileId !== null).length, self ? 30 : 60);
    for (const uploader of uploaders) assert.equal(entries.filter(row => row.uploadedByUserId === uploader && row.uploadedFileId !== null).length, 30);
    assert.equal(entries.length, self ? 31 : 61);
    assert.equal(await db.disputeEvidence.count({ where: { uploadedFileId: excess } }), 0);
  });
});
