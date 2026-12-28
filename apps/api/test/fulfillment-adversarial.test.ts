import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setImmediate as yieldTurn } from "node:timers/promises";
import { after, describe, test } from "node:test";
import request, { type Response } from "supertest";
import type { ShippedAttentionListDTO } from "@marketplace/shared";
import { poolForTests, withRollback } from "./helpers/db-fixtures.js";
import { createPendingCheckout, capturePayment, type CheckoutFixture } from "./helpers/commerce-fixtures.js";
import { deactivateFixtureCategories } from "./helpers/fixture-cleanup.js";
import { expectShipmentConstraint, fulfillmentEffects, holdFulfillmentLock, installFulfillmentFault,
  seedFulfillment, waitForFulfillmentBlock, type FulfillmentFault } from "./helpers/fulfillment-fixtures.js";

// Independent HTTP contract tests: no production fulfillment parser, guard,
// serializer or mutation function is used to calculate an expected result.
const testDatabase = process.env.DATABASE_TEST_URL;
if (testDatabase) {
  const parsed = new URL(testDatabase);
  assert.ok(["postgres:", "postgresql:"].includes(parsed.protocol));
  assert.match(decodeURIComponent(parsed.pathname.slice(1)), /(?:^|[_-])test(?:ing)?(?:$|[_-])/i,
    "Fulfillment writes require an explicitly named isolated test database");
}
process.env.DATABASE_URL = testDatabase ?? "postgresql://test:test@127.0.0.1:1/fulfillment_adversarial_test";
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "fulfillment-adversarial-fixture-secret-".repeat(4);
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
const skip = testDatabase ? false : "Set DATABASE_TEST_URL to an isolated database with all ten migrations applied";

async function actor(id?: string, role: "USER" | "ADMIN" = "USER"): Promise<Actor> {
  if (!id) id = (await db.user.create({ data: { email: `fulfillment-${randomUUID()}@example.invalid`, role,
    firstName: "Independent", lastName: "Fulfillment", passwordHash: "fixture-not-an-auth-credential" } })).id;
  actorIds.add(id);
  const session = await db.authSession.create({ data: { userId: id, refreshTokenHash: randomUUID() + randomUUID(),
    expiresAt: new Date(Date.now() + 3_600_000) } });
  return { id, sessionId: session.id, bearer: `Bearer ${await signAccess(id, session.id)}` };
}
async function fixture(options: Parameters<typeof seedFulfillment>[1] = {}): Promise<Fixture> {
  const f = await seedFulfillment(database!, options);
  for (const order of f.orders) categoryIds.add(order.categoryId);
  return { ...f, buyer: await actor(f.buyerId), sellers: await Promise.all(f.orders.map(order => actor(order.userId))) };
}
function post(path: string, as: Actor, body: object, key = randomUUID()) {
  return request(app).post(`/api/v1${path}`).set("Authorization", as.bearer).set("Origin", process.env.APP_ORIGIN!)
    .set("Idempotency-Key", key).send(body).timeout({ response: 12_000, deadline: 15_000 });
}
function get(path: string, as: Actor) {
  return request(app).get(`/api/v1${path}`).set("Authorization", as.bearer).timeout({ response: 12_000, deadline: 15_000 });
}
function receipt(f: Fixture, index = 0, key = randomUUID(), expectedVersion = 3) {
  return post(`/orders/${f.orders[index]!.orderId}/confirm-receipt`, f.buyer, { expectedVersion, acknowledged: true }, key);
}
function ship(f: Fixture, trackingNumber = randomUUID(), key = randomUUID(), index = 0) {
  return post(`/seller/orders/${f.orders[index]!.orderId}/ship`, f.sellers[index]!,
    { expectedVersion: 2, carrier: "Case Sensitive Carrier", trackingNumber }, key);
}
function error(response: Response, status: number, code: string) {
  assert.equal(response.status, status, JSON.stringify(response.body));
  assert.equal(response.body.error.code, code); assert.ok(response.body.error.requestId);
  assert.equal(response.headers["cache-control"], "no-store");
}
async function addDispute(f: Fixture, status: "OPEN" | "UNDER_REVIEW" | "RESOLVED", decision: "BUYER" | "STORE" = "STORE", returnRequired = false) {
  const order = f.orders[0]!;
  return db.dispute.create({ data: { storeOrderId: order.orderId, storeId: order.storeId, buyerId: f.buyerId,
    openedByUserId: f.buyerId, reason: "NOT_RECEIVED", description: "Independent direct-guard fixture", status,
    ...(status === "RESOLVED" ? { decision, returnRequired, resolvedAt: new Date(), decisionReason: "Fixture resolution" } : {}) } });
}
async function addReturn(f: Fixture, status: "REQUESTED" | "APPROVED" | "RETURN_SHIPPED" | "RETURN_RECEIVED" | "REFUNDED" | "REJECTED" | "CANCELLED") {
  const order = f.orders[0]!, now = new Date();
  return db.returnRequest.create({ data: { storeOrderId: order.orderId, storeId: order.storeId, buyerId: f.buyerId,
    reason: "WRONG_ITEM", status, requestedAt: now,
    ...(["APPROVED", "RETURN_SHIPPED", "RETURN_RECEIVED", "REFUNDED"].includes(status)
      ? { approvedAt: now, approvedByUserId: order.userId } : {}),
    ...(["RETURN_SHIPPED", "RETURN_RECEIVED", "REFUNDED"].includes(status)
      ? { returnShippedAt: now, returnCarrier: "Guard fixture", returnTrackingNumber: randomUUID() } : {}),
    ...(["RETURN_RECEIVED", "REFUNDED"].includes(status) ? { returnReceivedAt: now } : {}),
    ...(status === "REFUNDED" ? { refundedAt: now, restockDecision: "DO_NOT_RESTOCK" as const } : {}),
    ...(status === "REJECTED" ? { rejectedAt: now } : {}) } });
}
async function assertCompleted(f: Fixture, prior: Awaited<ReturnType<typeof fulfillmentEffects>>, index = 0) {
  const result = await fulfillmentEffects(db, f), id = f.orders[index]!.orderId;
  const before = prior.orders.find(row => row.id === id)!, current = result.orders.find(row => row.id === id)!;
  assert.equal(current.status, "COMPLETED"); assert.equal(current.version, before.version + 1);
  assert.equal(current.shipment!.status, "RECEIVED_CONFIRMED");
  assert.equal(current.paymentAllocation!.status, "RELEASED");
  assert.equal(current.paymentAllocation!.version, before.paymentAllocation!.version + 1);
  assert.ok(current.completedAt);
  assert.deepEqual(current.completedAt, current.shipment!.receivedConfirmedAt);
  assert.deepEqual(current.completedAt, current.paymentAllocation!.releasedAt);
  assert.deepEqual(current.shipment!.shippedAt, before.shipment!.shippedAt);
  assert.deepEqual(current.confirmedAt, before.confirmedAt); assert.deepEqual(current.processingAt, before.processingAt);
  const histories = current.statusHistory.filter(row => row.toStatus === "COMPLETED");
  assert.equal(histories.length, 1); assert.equal(histories[0]!.fromStatus, "SHIPPED");
  assert.equal(histories[0]!.actorType, "BUYER"); assert.equal(histories[0]!.actorUserId, f.buyerId);
  assert.deepEqual(histories[0]!.metadata, { schemaVersion: 1, action: "CONFIRM_RECEIPT", orderVersion: current.version, acknowledgementVersion: 1 });
  const release = current.paymentAllocation!.statusHistory.filter(row => row.toStatus === "RELEASED");
  assert.equal(release.length, 1); assert.equal(release[0]!.fromStatus, "HELD");
  assert.equal(release[0]!.actorType, "BUYER"); assert.equal(release[0]!.actorUserId, f.buyerId);
  for (const [type, context, recipient] of [["ORDER_COMPLETED", "BUYER", f.buyerId], ["PAYMENT_RELEASED", "SELLER", f.orders[index]!.userId]]) {
    const rows = result.notifications.filter(row => row.entityId === id && row.type === type);
    assert.equal(rows.length, 1); assert.equal(rows[0]!.context, context); assert.equal(rows[0]!.recipientUserId, recipient);
  }
  assert.deepEqual(result.checkout, prior.checkout); assert.deepEqual(result.products, prior.products);
  assert.deepEqual(result.cart, prior.cart); assert.deepEqual(result.movements, prior.movements); assert.deepEqual(result.audit, prior.audit);
  assert.deepEqual(current.items, before.items);
  for (const field of ["itemsSubtotalMinor", "commissionRateBps", "platformFeeMinor", "sellerAmountMinor", "currency"] as const)
    assert.equal(current[field], before[field]);
  for (const field of ["grossAmountMinor", "commissionRateBps", "platformFeeMinor", "sellerAmountMinor", "currency"] as const)
    assert.equal(current.paymentAllocation![field], before.paymentAllocation![field]);
  for (const sibling of prior.orders.filter(row => row.id !== id))
    assert.deepEqual(result.orders.find(row => row.id === sibling.id), sibling);
  return result;
}

after(async () => {
  try {
    // Immutable paid history is deliberately retained; only this suite's own
    // sessions/users/categories are retired, matching existing commerce tests.
    if (testDatabase) {
      const ids = [...actorIds];
      await db.authSession.updateMany({ where: { userId: { in: ids } }, data: { revokedAt: new Date() } });
      await db.user.updateMany({ where: { id: { in: ids } }, data: {
        status: "BLOCKED", blockedAt: new Date(), blockedReason: "Completed independent fulfillment fixture" } });
      await deactivateFixtureCategories(db, [...categoryIds]);
    }
  } finally { await database?.end(); await db.$disconnect(); }
});

describe("independent fulfillment guards and private historical obligations", { skip, concurrency: false }, () => {
  for (const status of ["OPEN", "UNDER_REVIEW"] as const) test(`direct ${status} Dispute blocks an otherwise SHIPPED/HELD receipt`, async () => {
    const f = await fixture(); await addDispute(f, status);
    const before = await fulfillmentEffects(db, f), key = randomUUID();
    const response = await receipt(f, 0, key); error(response, 409, "ORDER_HAS_ACTIVE_DISPUTE");
    const detail = (await get(`/orders/${f.orders[0]!.orderId}`, f.buyer).expect(200)).body.data;
    assert.equal(detail.canConfirmReceipt, false); assert.equal(detail.receiptBlockReason, "ACTIVE_DISPUTE");
    assert.deepEqual((await receipt(f, 0, key)).body, response.body);
    assert.deepEqual(await fulfillmentEffects(db, f), before);
  });

  for (const status of ["REQUESTED", "APPROVED", "RETURN_SHIPPED", "RETURN_RECEIVED"] as const) test(`direct ${status} Return blocks SHIPPED/HELD before stale-version handling`, async () => {
    const f = await fixture(); await addReturn(f, status);
    const before = await fulfillmentEffects(db, f);
    error(await receipt(f, 0, randomUUID(), 0), 409, "ORDER_HAS_ACTIVE_RETURN");
    const detail = (await get(`/orders/${f.orders[0]!.orderId}`, f.buyer).expect(200)).body.data;
    assert.equal(detail.canConfirmReceipt, false); assert.equal(detail.receiptBlockReason, "ACTIVE_RETURN");
    assert.deepEqual(await fulfillmentEffects(db, f), before);
  });

  for (const kind of ["refunded-return", "resolved-store", "resolved-buyer-return-required"] as const) test(`${kind} contradiction fails closed while SHIPPED/HELD`, async () => {
    const f = await fixture();
    if (kind === "refunded-return") await addReturn(f, "REFUNDED");
    else await addDispute(f, "RESOLVED", kind === "resolved-store" ? "STORE" : "BUYER", kind !== "resolved-store");
    const before = await fulfillmentEffects(db, f);
    const requiredReturn = kind === "resolved-buyer-return-required";
    error(await receipt(f), 409, requiredReturn ? "ORDER_HAS_ACTIVE_RETURN" : "STATUS_CONFLICT");
    const detail = (await get(`/orders/${f.orders[0]!.orderId}`, f.buyer).expect(200)).body.data;
    assert.equal(detail.canConfirmReceipt, false); assert.equal(detail.receiptBlockReason, requiredReturn ? "ACTIVE_RETURN" : "STATE_CONFLICT");
    assert.deepEqual(await fulfillmentEffects(db, f), before);
  });

  for (const status of ["REJECTED", "CANCELLED"] as const) test(`ordinary ${status} Return permits explicit receipt`, async () => {
    const f = await fixture(); await addReturn(f, status);
    const before = await fulfillmentEffects(db, f);
    assert.equal((await get(`/orders/${f.orders[0]!.orderId}`, f.buyer).expect(200)).body.data.canConfirmReceipt, true);
    await receipt(f).expect(200); await assertCompleted(f, before);
  });

  test("blocked owner, Store and buyer retain paid obligations even when blocking wins a real lock wait", async () => {
    const f = await fixture({ stage: "PAID" }), order = f.orders[0]!, seller = f.sellers[0]!, key = randomUUID();
    const barrier = await holdFulfillmentLock(db,
      tx => tx.$queryRaw`SELECT id FROM "User" WHERE id = ${seller.id}::uuid FOR NO KEY UPDATE`,
      async tx => {
        await tx.user.update({ where: { id: seller.id }, data: { status: "BLOCKED", blockedAt: new Date(), blockedReason: "Fixture" } });
        await tx.store.update({ where: { id: order.storeId }, data: { status: "BLOCKED" } });
      });
    const pending = post(`/seller/orders/${order.orderId}/confirm`, seller, { expectedVersion: 0 }, key).then(response => response);
    try { await waitForFulfillmentBlock(db, barrier.pid); } finally { barrier.release(); await barrier.done; }
    const confirmed = await pending; assert.equal(confirmed.status, 200);
    await post(`/seller/orders/${order.orderId}/start-processing`, seller, { expectedVersion: 1 }, key).expect(200);
    const shipped = await ship(f).expect(200);
    assert.equal(shipped.body.data.version, 3);
    await db.user.update({ where: { id: f.buyerId }, data: { status: "BLOCKED", blockedAt: new Date(), blockedReason: "Fixture" } });
    await get(`/seller/orders/${order.orderId}`, seller).expect(200); await get(`/orders/${order.orderId}`, f.buyer).expect(200);
    const before = await fulfillmentEffects(db, f); await receipt(f).expect(200); await assertCompleted(f, before);
    assert.deepEqual((await post(`/seller/orders/${order.orderId}/confirm`, seller, { expectedVersion: 0 }, key)).body, confirmed.body,
      "Original confirm replays after completion even though its predecessor state no longer matches");
    const scopes = await db.idempotencyRecord.findMany({ where: { actorUserId: seller.id, key } });
    assert.deepEqual(scopes.map(row => row.scope).sort(), ["ORDER_CONFIRM", "ORDER_START_PROCESSING"]);
    error(await post("/cart/items", f.buyer, { productId: order.productId, variantId: null, quantity: 1 }), 403, "ACCOUNT_BLOCKED");
  });

  test("paid lineage scopes seller detail; foreign owners/admin and unpaid pending/cancelled/expired rows stay opaque", async () => {
    const f = await fixture({ stores: 2, stage: "PAID" }), foreign = await actor(), admin = await actor(undefined, "ADMIN");
    const order = f.orders[0]!, sibling = f.orders[1]!;
    const detail = await get(`/seller/orders/${order.orderId}`, f.sellers[0]!).expect(200);
    assert.equal(detail.headers["cache-control"], "no-store");
    const encoded = JSON.stringify(detail.body);
    for (const forbidden of [f.checkoutId, f.paymentId, f.cartId, f.buyerId, sibling.orderId, sibling.storeId, "passwordHash", "refreshTokenHash", "totalAmountMinor", "actorUserId", "metadata"])
      assert.ok(!encoded.includes(forbidden), `Seller detail leaked ${forbidden}`);
    for (const as of [f.sellers[1]!, foreign, admin]) {
      error(await get(`/seller/orders/${order.orderId}`, as), 404, "RESOURCE_NOT_FOUND");
      error(await post(`/seller/orders/${order.orderId}/confirm`, as, { expectedVersion: 0 }), 404, "RESOURCE_NOT_FOUND");
      error(await get(`/orders/${order.orderId}`, as), 404, "RESOURCE_NOT_FOUND");
    }
    assert.equal((await get("/seller/orders", foreign).expect(200)).body.data.total, 0);
    const unpaid = await fixture({ paid: false, stores: 3 });
    for (const [index, status] of ["PENDING_PAYMENT", "CANCELLED", "EXPIRED"].entries()) {
      const target = unpaid.orders[index]!;
      await database!.query(`UPDATE "StoreOrder" SET "status" = $2::"StoreOrderStatus" WHERE "id" = $1`, [target.orderId, status]);
      error(await get(`/seller/orders/${target.orderId}`, unpaid.sellers[index]!), 404, "RESOURCE_NOT_FOUND");
      error(await post(`/seller/orders/${target.orderId}/confirm`, unpaid.sellers[index]!, { expectedVersion: 0 }), 404, "RESOURCE_NOT_FOUND");
      assert.equal((await get("/seller/orders", unpaid.sellers[index]!).expect(200)).body.data.total, 0);
    }
  });

  test("receipt preserves exact >2^53 paid snapshots and leaves a DISPUTED sibling untouched", async () => {
    const f = await fixture({ stores: 2, amount: 9007199254740993n }), sibling = f.orders[1]!;
    await db.$transaction(async tx => {
      await tx.storeOrder.update({ where: { id: sibling.orderId }, data: { status: "DISPUTED", disputedAt: new Date() } });
      await tx.paymentAllocation.update({ where: { id: sibling.allocationId }, data: { status: "DISPUTED" } });
    });
    const before = await fulfillmentEffects(db, f), order = f.orders[0]!;
    const buyer = (await get(`/orders/${order.orderId}`, f.buyer).expect(200)).body.data;
    const seller = (await get(`/seller/orders/${order.orderId}`, f.sellers[0]!).expect(200)).body.data;
    assert.equal(buyer.itemsSubtotalMinor, "9007199254740993"); assert.equal(buyer.items[0].unitPriceMinor, "9007199254740993");
    assert.equal(seller.financial.platformFeeMinor, "450359962737050");
    assert.equal(seller.financial.sellerAmountMinor, "8556839292003943");
    assert.ok(!JSON.stringify(buyer).includes("platformFeeMinor")); assert.ok(!JSON.stringify(buyer).includes("sellerAmountMinor"));
    await receipt(f).expect(200); await assertCompleted(f, before);
  });
});

describe("independent fulfillment concurrency, reauthorization and atomicity", { skip, concurrency: false }, () => {
  test("distinct receipt keys serialize at the actual order; release occurs exactly once and original success replays", async () => {
    const f = await fixture({ stores: 2 }), before = await fulfillmentEffects(db, f), keys = [randomUUID(), randomUUID()];
    const barrier = await holdFulfillmentLock(db, tx => tx.$queryRaw`SELECT id FROM "StoreOrder" WHERE id = ${f.orders[0]!.orderId}::uuid FOR UPDATE`);
    const pending = keys.map(key => receipt(f, 0, key).then(response => response));
    try { await waitForFulfillmentBlock(db, barrier.pid, 2); } finally { barrier.release(); await barrier.done; }
    const results = await Promise.all(pending); assert.deepEqual(results.map(row => row.status).sort(), [200, 409]);
    error(results.find(row => row.status === 409)!, 409, "STATUS_CONFLICT");
    const winner = results.findIndex(row => row.status === 200), settled = await assertCompleted(f, before);
    assert.deepEqual((await receipt(f, 0, keys[winner]!)).body, results[winner]!.body);
    error(await receipt(f, 0, keys[winner]!, 4), 409, "IDEMPOTENCY_CONFLICT");
    error(await receipt(f, 1, keys[winner]!), 409, "IDEMPOTENCY_CONFLICT");
    error(await receipt(f), 409, "STATUS_CONFLICT");
    assert.deepEqual(await fulfillmentEffects(db, f), settled);
  });

  test("same receipt key reports in-progress during a held lock then replays one release", async () => {
    const f = await fixture(), before = await fulfillmentEffects(db, f), key = randomUUID();
    const barrier = await holdFulfillmentLock(db, tx => tx.$queryRaw`SELECT id FROM "StoreOrder" WHERE id = ${f.orders[0]!.orderId}::uuid FOR UPDATE`);
    const first = receipt(f, 0, key).then(response => response);
    try {
      await waitForFulfillmentBlock(db, barrier.pid);
      error(await receipt(f, 0, key), 409, "IDEMPOTENCY_IN_PROGRESS");
    } finally { barrier.release(); await barrier.done; }
    const success = await first; assert.equal(success.status, 200);
    const settled = await assertCompleted(f, before);
    assert.deepEqual((await receipt(f, 0, key)).body, success.body);
    assert.deepEqual(await fulfillmentEffects(db, f), settled);
  });

  test("two unrelated orders race for one carrier/tracking pair; losing transaction is fully rolled back and replayable", async () => {
    const a = await fixture({ stage: "PROCESSING" }), b = await fixture({ stage: "PROCESSING" });
    const fixtures = [a, b], tracking = randomUUID(), keys = [randomUUID(), randomUUID()];
    const before = await Promise.all(fixtures.map(f => fulfillmentEffects(db, f)));
    const barrier = await holdFulfillmentLock(db, async tx => {
      for (const id of fixtures.map(f => f.orders[0]!.orderId).sort())
        await tx.$queryRaw`SELECT id FROM "StoreOrder" WHERE id = ${id}::uuid FOR UPDATE`;
    });
    const pending = fixtures.map((f, index) => ship(f, tracking, keys[index]!).then(response => response));
    try { await waitForFulfillmentBlock(db, barrier.pid, 2); } finally { barrier.release(); await barrier.done; }
    const results = await Promise.all(pending); assert.deepEqual(results.map(row => row.status).sort(), [200, 409]);
    const loser = results.findIndex(row => row.status === 409), winner = 1 - loser;
    error(results[loser]!, 409, "TRACKING_ALREADY_USED");
    assert.ok(!JSON.stringify(results[loser]!.body).includes(fixtures[winner]!.orders[0]!.orderId));
    assert.deepEqual(await fulfillmentEffects(db, fixtures[loser]!), before[loser]);
    assert.deepEqual((await ship(fixtures[loser]!, tracking, keys[loser]!)).body, results[loser]!.body);
    assert.equal(await db.shipment.count({ where: { carrier: "Case Sensitive Carrier", trackingNumber: tracking } }), 1);
    await ship(fixtures[loser]!, `${tracking}-case-preserved`).expect(200);
    const recovered = await db.shipment.findUniqueOrThrow({ where: { storeOrderId: fixtures[loser]!.orders[0]!.orderId } });
    assert.equal(recovered.carrier, "Case Sensitive Carrier"); assert.equal(recovered.trackingNumber, `${tracking}-case-preserved`);
  });

  test("session revocation committed while receipt waits at the order denies all effects", async () => {
    const f = await fixture(), before = await fulfillmentEffects(db, f);
    const barrier = await holdFulfillmentLock(db,
      tx => tx.$queryRaw`SELECT id FROM "StoreOrder" WHERE id = ${f.orders[0]!.orderId}::uuid FOR UPDATE`,
      tx => tx.authSession.update({ where: { id: f.buyer.sessionId }, data: { revokedAt: new Date() } }));
    const pending = receipt(f).then(response => response);
    try { await waitForFulfillmentBlock(db, barrier.pid); } finally { barrier.release(); await barrier.done; }
    error(await pending, 401, "SESSION_EXPIRED"); assert.deepEqual(await fulfillmentEffects(db, f), before);
  });

  test("session expiry is rechecked with a fresh database clock after a demonstrated order wait", async () => {
    const f = await fixture(), before = await fulfillmentEffects(db, f);
    const barrier = await holdFulfillmentLock(db, tx => tx.$queryRaw`SELECT id FROM "StoreOrder" WHERE id = ${f.orders[0]!.orderId}::uuid FOR UPDATE`);
    await database!.query(`UPDATE "AuthSession" SET "expiresAt" = clock_timestamp() + interval '2 seconds' WHERE "id" = $1`, [f.buyer.sessionId]);
    const pending = receipt(f).then(response => response);
    try {
      await waitForFulfillmentBlock(db, barrier.pid);
      const due = async () => (await database!.query<{ due: boolean }>(`SELECT clock_timestamp() >= "expiresAt" AS due FROM "AuthSession" WHERE "id" = $1`, [f.buyer.sessionId])).rows[0]!.due;
      assert.equal(await due(), false, "The HTTP request must reach the database wait while its session is live");
      const deadline = Date.now() + 5_000;
      while (!(await due())) { assert.ok(Date.now() < deadline); await yieldTurn(); }
    } finally { barrier.release(); await barrier.done; }
    error(await pending, 401, "SESSION_EXPIRED"); assert.deepEqual(await fulfillmentEffects(db, f), before);
  });

  const faults: FulfillmentFault[] = ["shipment-insert", "shipment-update", "order-history", "allocation", "allocation-history",
    "buyer-notification", "owner-notification", "finalization", "deferred", "unknown-unique"];
  for (const fault of faults) test(`${fault} failure rolls back all effects and the same key recovers exactly once`, async () => {
    const shipping = ["shipment-insert", "shipment-update", "unknown-unique"].includes(fault);
    const f = await fixture({ stores: 2, stage: shipping ? "PROCESSING" : "SHIPPED" }), order = f.orders[0]!, key = randomUUID(), tracking = randomUUID();
    if (fault === "shipment-update") await db.shipment.create({ data: { storeOrderId: order.orderId } });
    const before = await fulfillmentEffects(db, f), as = shipping ? f.sellers[0]! : f.buyer;
    const remove = await installFulfillmentFault(database!, fault, order.orderId, order.allocationId, as.id, key);
    const execute = () => shipping ? ship(f, tracking, key) : receipt(f, 0, key);
    try {
      error(await execute(), 500, "INTERNAL_ERROR");
      assert.deepEqual(await fulfillmentEffects(db, f), before);
      const record = await db.idempotencyRecord.findFirstOrThrow({ where: { actorUserId: as.id, key } });
      assert.equal(record.status, "PROCESSING"); assert.equal(record.responseBody, null); assert.equal(record.completedAt, null);
    } finally { await remove(); }
    await database!.query(`UPDATE "IdempotencyRecord" SET "processingStartedAt" = clock_timestamp() - interval '61 seconds',
      "lockedUntil" = clock_timestamp() - interval '1 second'
      WHERE "actorUserId" = $1 AND "key" = $2 AND "status" = 'PROCESSING'`, [as.id, key]);
    const success = await execute().expect(200);
    let settled;
    if (shipping) {
      settled = await fulfillmentEffects(db, f);
      const shipped = settled.orders.find(row => row.id === order.orderId)!;
      assert.equal(shipped.status, "SHIPPED"); assert.equal(shipped.version, 3);
      assert.equal(shipped.shipment!.trackingNumber, tracking);
      assert.equal(shipped.statusHistory.filter(row => row.toStatus === "SHIPPED").length, 1);
      assert.equal(settled.notifications.filter(row => row.entityId === order.orderId && row.type === "ORDER_SHIPPED").length, 1);
      assert.deepEqual(settled.orders.find(row => row.id === f.orders[1]!.orderId), before.orders.find(row => row.id === f.orders[1]!.orderId));
      assert.deepEqual(settled.products, before.products); assert.deepEqual(settled.checkout, before.checkout);
      assert.deepEqual(settled.cart, before.cart); assert.deepEqual(settled.movements, before.movements);
    } else settled = await assertCompleted(f, before);
    assert.deepEqual((await execute()).body, success.body); assert.deepEqual(await fulfillmentEffects(db, f), settled);
  });
});

describe("independent Shipment SQL guards and read-only elapsed-time attention", { skip, concurrency: false }, () => {
  test("database guards freeze identity before dispatch, freeze dispatch after it, and permit imported old shipping history", async () => {
    await withRollback(database!, async client => {
      const f = await createPendingCheckout(client, 2); await capturePayment(client, f);
      const id = randomUUID(), orderId = f.orders[0]!.orderId;
      await client.query(`INSERT INTO "Shipment" ("id", "storeOrderId", "updatedAt") VALUES ($1, $2, now())`, [id, orderId]);
      for (const [field, value] of [["id", randomUUID()], ["storeOrderId", f.orders[1]!.orderId], ["createdAt", new Date("2000-01-01")]] as const)
        await expectShipmentConstraint(client, () => client.query(`UPDATE "Shipment" SET "${field}" = $2 WHERE "id" = $1`, [id, value]), "Shipment_identity_immutable");
      await expectShipmentConstraint(client, () => client.query(`UPDATE "Shipment" SET "shippedAt" = now() WHERE "id" = $1`, [id]), "Shipment_lifecycle_timestamps");
      const shippedAt = new Date("2001-10-21T12:00:00.000Z");
      await client.query(`UPDATE "Shipment" SET "status" = 'SHIPPED', "carrier" = 'Imported Carrier', "trackingNumber" = $2, "shippedAt" = $3 WHERE "id" = $1`,
        [id, randomUUID(), shippedAt]);
      const imported = (await client.query(`SELECT * FROM "Shipment" WHERE "id" = $1`, [id])).rows[0];
      assert.ok(imported.shippedAt < imported.createdAt, "Imported dispatch predates insertion and must remain legal");
      for (const sql of [
        `UPDATE "Shipment" SET "carrier" = 'Changed' WHERE "id" = $1`,
        `UPDATE "Shipment" SET "trackingNumber" = 'Changed' WHERE "id" = $1`,
        `UPDATE "Shipment" SET "shippedAt" = "shippedAt" + interval '1 millisecond' WHERE "id" = $1`,
        `UPDATE "Shipment" SET "status" = 'PENDING', "shippedAt" = NULL WHERE "id" = $1`,
        `DELETE FROM "Shipment" WHERE "id" = $1`,
      ]) await expectShipmentConstraint(client, () => client.query(sql, [id]), "Shipment_dispatch_immutable");
      await expectShipmentConstraint(client, () => client.query(`UPDATE "Shipment" SET "receivedConfirmedAt" = now() WHERE "id" = $1`, [id]), "Shipment_lifecycle_timestamps");
      await expectShipmentConstraint(client, () => client.query(`UPDATE "Shipment" SET "status" = 'RECEIVED_CONFIRMED',
        "receivedConfirmedAt" = "shippedAt" - interval '1 millisecond' WHERE "id" = $1`, [id]), "Shipment_lifecycle_timestamps");
      // Equality is legal. No buyer actor or completed-parent requirement belongs
      // in this row-local guard; future ADMIN resolution must remain compatible.
      await client.query(`UPDATE "Shipment" SET "status" = 'RECEIVED_CONFIRMED', "receivedConfirmedAt" = "shippedAt" WHERE "id" = $1`, [id]);
      assert.equal((await client.query(`SELECT "status" FROM "StoreOrder" WHERE "id" = $1`, [orderId])).rows[0].status, "PAID");
      for (const sql of [
        `UPDATE "Shipment" SET "receivedConfirmedAt" = "receivedConfirmedAt" + interval '1 millisecond' WHERE "id" = $1`,
        `UPDATE "Shipment" SET "status" = 'SHIPPED', "receivedConfirmedAt" = NULL WHERE "id" = $1`,
        `DELETE FROM "Shipment" WHERE "id" = $1`,
      ]) await expectShipmentConstraint(client, () => client.query(sql, [id]), "Shipment_dispatch_immutable");
    });
  });

  test("attention uses an exact elapsed 336h deadline across DST, flags blocked/return rows and never mutates commerce", async () => {
    const old = await fixture({ shippedAt: new Date("2001-10-21T12:00:00.000Z") });
    const recent = await fixture(), completed = await fixture({ shippedAt: new Date("2001-10-20T12:00:00.000Z") });
    const admin = await actor(undefined, "ADMIN"), order = old.orders[0]!;
    await addReturn(old, "REQUESTED");
    await db.user.update({ where: { id: order.userId }, data: { status: "BLOCKED", blockedAt: new Date(), blockedReason: "Fixture" } });
    await db.store.update({ where: { id: order.storeId }, data: { status: "BLOCKED" } });
    await receipt(completed).expect(200);
    const before = await Promise.all([old, recent, completed].map(f => fulfillmentEffects(db, f)));
    const first = (await get("/admin/orders/shipped-attention?pageSize=100", admin).expect(200)).body.data as ShippedAttentionListDTO;
    assert.equal(first.thresholdDays, 14); assert.ok(first.total >= 1);
    assert.equal(first.items.length, Math.min(first.total, 100), "Count and first-page items use one predicate/snapshot");
    const items = [...first.items];
    for (let page = 2; page <= Math.ceil(first.total / 100); page++) {
      const result = (await get(`/admin/orders/shipped-attention?pageSize=100&page=${page}`, admin).expect(200)).body.data as ShippedAttentionListDTO;
      items.push(...result.items);
    }
    const item = items.find(row => row.storeOrderId === order.orderId)!; assert.ok(item);
    assert.equal(item.ownerBlocked, true); assert.equal(item.store.status, "BLOCKED"); assert.equal(item.hasActiveReturn, true);
    assert.equal(item.hasActiveDispute, false); assert.equal(item.allocationStatus, "HELD"); assert.equal(item.status, "SHIPPED");
    const deadline = new Date(item.attentionAfter).getTime(), shipped = new Date(item.shippedAt).getTime();
    assert.equal(deadline - shipped, 1_209_600_000);
    assert.equal(new Date(first.asOf).getTime() > deadline, true);
    // Independent relationship proof against the stored shipping time and the
    // returned deadline; this does not control the HTTP endpoint's live clock.
    const boundaries = await database!.query<{ elapsed: string; eligible: boolean }>(`SELECT
      (extract(epoch FROM (b."asOf" - s."shippedAt")) * 1000)::bigint::text AS elapsed,
      b."asOf" > s."shippedAt" + interval '336 hours' AS eligible
      FROM "Shipment" s CROSS JOIN (VALUES ($2::timestamptz), ($3::timestamptz), ($4::timestamptz)) b("asOf")
      WHERE s."storeOrderId" = $1 ORDER BY b."asOf"`,
      [order.orderId, new Date(deadline - 1), new Date(deadline), new Date(deadline + 1)]);
    assert.deepEqual(boundaries.rows, [{ elapsed: "1209599999", eligible: false },
      { elapsed: "1209600000", eligible: false }, { elapsed: "1209600001", eligible: true }]);
    assert.ok(!items.some(row => row.storeOrderId === recent.orders[0]!.orderId));
    assert.ok(!items.some(row => row.storeOrderId === completed.orders[0]!.orderId));
    assert.ok(!JSON.stringify(item).includes(old.buyerId));
    for (const forbidden of ["recipientEmail", "recipientPhone", "delivery", "actorUserId", "metadata"])
      assert.ok(!JSON.stringify(item).includes(forbidden));
    await get("/admin/orders/shipped-attention", admin).expect(200);
    assert.deepEqual(await Promise.all([old, recent, completed].map(f => fulfillmentEffects(db, f))), before);
    error(await get("/admin/orders/shipped-attention", old.buyer), 403, "FORBIDDEN");
  });
});
