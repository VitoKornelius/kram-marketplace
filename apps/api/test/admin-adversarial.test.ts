import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import request, { type Response, type Test } from "supertest";
import { errorCode, resolutionDelivery, resolutionFixtures, type ResolutionActor } from "./helpers/resolution-fixtures.js";
import { holdFulfillmentLock, waitForFulfillmentBlock } from "./helpers/fulfillment-fixtures.js";

// Explicit opt-in only: never connect to the application/developer database.
const testDatabase = process.env.DATABASE_TEST_URL;
if (testDatabase) {
  const url = new URL(testDatabase);
  assert.ok(["postgres:", "postgresql:"].includes(url.protocol));
  assert.match(decodeURIComponent(url.pathname.slice(1)), /(?:^|[_-])test(?:ing)?(?:$|[_-])/i,
    "Administrative races require an explicitly named isolated test database");
}
process.env.DATABASE_URL = testDatabase ?? "postgresql://test:test@127.0.0.1:1/admin_adversarial_test";
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "admin-adversarial-test-only-secret-".repeat(4);
process.env.APP_ORIGIN = "http://localhost:8088";
process.env.COOKIE_SECURE = "false";
process.env.LOG_LEVEL = "silent";
const { createApp } = await import("../src/app.js");
const { db } = await import("../src/db.js");
const { signAccess } = await import("../src/auth/crypto.js");
const app = createApp({ credentialLimit: 1000, mailer: async () => {} });
const f = resolutionFixtures(db, app, signAccess, testDatabase ?? process.env.DATABASE_URL);
type Command = () => Test;
type Lock = Parameters<typeof holdFulfillmentLock>[1];

function start(command: Command) {
  return command().timeout({ response: 12_000, deadline: 15_000 }).then(response => response);
}
function rejected(response: Response, status: number, code: string) {
  assert.equal(response.status, status, JSON.stringify(response.body));
  errorCode(response, code);
  assert.equal(response.headers["cache-control"], "no-store");
}
function putCommission(admin: ResolutionActor, value: number, version: number, key = randomUUID()) {
  return request(app).put("/api/v1/admin/settings/commissionRateBps").set("Authorization", admin.bearer)
    .set("Origin", process.env.APP_ORIGIN!).set("Idempotency-Key", key)
    .send({ value, expectedVersion: version, reason: "Independent concurrent commission agreement" });
}
async function userState(id: string) {
  return {
    user: await db.user.findUniqueOrThrow({ where: { id } }),
    audits: await db.adminAuditLog.findMany({ where: { entityType: "USER", entityId: id }, orderBy: { id: "asc" } }),
    notices: await db.notification.findMany({ where: { entityType: "USER", entityId: id }, orderBy: { id: "asc" } }),
  };
}
// Fixture roles are assigned before requests. The UUID order is deliberate:
// target-first permits a block to retain target while waiting for its admin;
// admin-first permits a session revocation after the actor lock is already held.
async function orderedActors(targetFirst: boolean) {
  const actors = [await f.actor(), await f.actor()].sort((a, b) => a.id.localeCompare(b.id));
  const admin = actors[targetFirst ? 1 : 0]!, target = actors[targetFirst ? 0 : 1]!;
  await db.user.update({ where: { id: admin.id }, data: { role: "ADMIN" } });
  return { admin, target };
}

/** Prove follower -> leader -> barrier using PostgreSQL's real blocking graph.
 * No delay or HTTP launch order is accepted as evidence of serialization. */
async function orderedRace(lock: Lock, first: Command, second: Command, whileWaiting: () => Promise<void>) {
  const barrier = await holdFulfillmentLock(db, lock);
  const leading = start(first);
  let following: Promise<Response> | undefined;
  try {
    const [leaderPid] = await waitForFulfillmentBlock(db, barrier.pid); assert.ok(leaderPid);
    following = start(second);
    await waitForFulfillmentBlock(db, leaderPid);
    await waitForFulfillmentBlock(db, barrier.pid, 2);
    await whileWaiting();
  } finally {
    barrier.release();
    try { await barrier.done; }
    finally { await Promise.allSettled([leading, ...(following ? [following] : [])]); }
  }
  assert.ok(following);
  return Promise.all([leading, following]);
}

describe("independent administrative authorization and commerce races", { skip: !testDatabase, concurrency: false }, () => {
  // The shared fixture owns advisory lock (42010, 1), restores commission, and
  // retires only its own users/categories without deleting immutable history.
  before(f.setup);
  after(async () => { try { await f.retire(); } finally { await db.$disconnect(); } });

  for (const participant of ["buyer", "seller"] as const) for (const first of ["block", "capture"] as const)
    test(`${participant} User ${first} wins block versus capture under proven lock ordering`, async () => {
      const { admin, target } = await orderedActors(true);
      const buyer = participant === "buyer" ? target : await f.actor();
      const seller = await f.shop(participant === "seller" ? target : undefined), item = await f.product(seller);
      const pending = await f.checkout(buyer, [{ product: item }], false), order = pending.read.storeOrders[0]!;
      const before = await f.businessState(pending.created.checkoutId), originalUser = await userState(target.id);
      const originalOrder = await db.storeOrder.findUniqueOrThrow({ where: { id: order.id }, include: { items: true } });
      const blockKey = randomUUID(), captureKey = randomUUID();
      const blockBody = { expectedVersion: 0, reason: `Concurrent ${participant} moderation` };
      const block = () => f.post(`/admin/users/${target.id}/block`, admin, blockBody, blockKey);
      const capture = () => f.post(`/payments/${pending.created.paymentId}/confirm-demo`, buyer, { outcome: "SUCCESS" }, captureKey);
      const lock: Lock = first === "block"
        ? tx => tx.$queryRaw`SELECT id FROM "User" WHERE id = ${admin.id}::uuid FOR NO KEY UPDATE`
        : tx => tx.$queryRaw`SELECT id FROM "CheckoutOrder" WHERE id = ${pending.created.checkoutId}::uuid FOR UPDATE`;
      const responses = await orderedRace(lock, first === "block" ? block : capture, first === "block" ? capture : block, async () => {
        assert.equal(await f.businessState(pending.created.checkoutId), before, "The held barrier prevents all commerce effects");
        assert.deepEqual(await userState(target.id), originalUser, "Moderation has not escaped its participant locks");
      });
      const blocked = responses[first === "block" ? 0 : 1]!, captured = responses[first === "capture" ? 0 : 1]!;
      assert.equal(blocked.status, 200, JSON.stringify(blocked.body));
      const moderated = await userState(target.id);
      assert.equal(moderated.user.status, "BLOCKED"); assert.equal(moderated.user.moderationVersion, 1);
      assert.equal(moderated.user.blockedByAdminId, admin.id); assert.equal(moderated.user.blockedReason, blockBody.reason);
      assert.equal(moderated.audits.length, 1); assert.equal(moderated.audits[0]!.action, "USER_BLOCKED");
      assert.equal(moderated.notices.length, 1); assert.equal(moderated.notices[0]!.type, "USER_BLOCKED");
      assert.equal((await db.authSession.findUniqueOrThrow({ where: { id: target.sessionId } })).revokedAt, null);
      assert.equal((await db.store.findUniqueOrThrow({ where: { id: seller.store.id } })).status, "ACTIVE");
      if (first === "block") {
        rejected(captured, participant === "buyer" ? 403 : 409,
          participant === "buyer" ? "ACCOUNT_BLOCKED" : "CHECKOUT_ITEMS_UNAVAILABLE");
        assert.equal(await f.businessState(pending.created.checkoutId), before,
          "Block-first must leave checkout, payment, allocations, stock, cart, histories and notices unchanged");
      } else {
        assert.equal(captured.status, 200, JSON.stringify(captured.body));
        const saved = await db.storeOrder.findUniqueOrThrow({ where: { id: order.id }, include: {
          items: true, paymentAllocation: { include: { statusHistory: true } }, statusHistory: true,
          checkoutOrder: { include: { successfulPayment: true } },
        } });
        assert.equal(saved.status, "PAID"); assert.equal(saved.version, originalOrder.version + 1);
        assert.deepEqual(saved.items, originalOrder.items);
        for (const field of ["itemsSubtotalMinor", "commissionRateBps", "platformFeeMinor", "sellerAmountMinor"] as const)
          assert.equal(saved[field], originalOrder[field]);
        assert.equal(saved.checkoutOrder.status, "PAID"); assert.equal(saved.checkoutOrder.successfulPaymentId, pending.created.paymentId);
        assert.equal(saved.checkoutOrder.successfulPayment!.status, "PAID");
        assert.equal(saved.paymentAllocation!.status, "HELD"); assert.equal(saved.paymentAllocation!.grossAmountMinor, saved.itemsSubtotalMinor);
        assert.equal(saved.paymentAllocation!.commissionRateBps, saved.commissionRateBps);
        assert.equal(saved.paymentAllocation!.platformFeeMinor, saved.platformFeeMinor);
        assert.equal(saved.paymentAllocation!.sellerAmountMinor, saved.sellerAmountMinor);
        assert.equal(saved.paymentAllocation!.statusHistory.length, 1);
        assert.equal(saved.statusHistory.filter(event => event.toStatus === "PAID").length, 1);
        const movements = await db.inventoryMovement.findMany({ where: { orderItem: { storeOrderId: order.id } } });
        assert.equal(movements.length, 1); assert.equal(movements[0]!.reason, "PAYMENT_CAPTURE");
        assert.equal(movements[0]!.quantityDelta, -1);
        assert.equal((await db.product.findUniqueOrThrow({ where: { id: item.id } })).stockQuantity, 19);
        assert.equal(await db.cartItem.count({ where: { cart: { userId: buyer.id } } }), 0);
        assert.equal(await db.notification.count({ where: { entityId: pending.created.checkoutId, type: "CHECKOUT_PAID" } }), 1);
        assert.equal(await db.notification.count({ where: { entityId: order.id, type: "ORDER_PAID" } }), 1);
        await f.get(`/orders/${order.id}`, buyer).expect(200);
        await f.get(`/seller/orders/${order.id}`, seller.owner).expect(200);
      }
      const settled = await f.businessState(pending.created.checkoutId);
      assert.deepEqual((await block().expect(200)).body, blocked.body);
      if (participant === "seller") {
        const replay = await capture(); assert.equal(replay.status, captured.status); assert.deepEqual(replay.body, captured.body);
      } else rejected(await capture(), 403, "ACCOUNT_BLOCKED");
      assert.equal(await f.businessState(pending.created.checkoutId), settled);
      assert.deepEqual(await userState(target.id), moderated, "Replays must not duplicate user moderation effects");
    });

  for (const change of ["role", "session"] as const)
    test(`admin ${change} revoked while waiting for target User prevents moderation and all effects`, async () => {
      const { admin, target } = await orderedActors(change === "role"), before = await userState(target.id);
      const key = randomUUID(), body = { expectedVersion: 0, reason: "Authorization changed while target was locked" };
      const block = () => f.post(`/admin/users/${target.id}/block`, admin, body, key);
      const barrier = await holdFulfillmentLock(db,
        tx => tx.$queryRaw`SELECT id FROM "User" WHERE id = ${target.id}::uuid FOR NO KEY UPDATE`,
        tx => change === "role"
          ? tx.user.update({ where: { id: admin.id }, data: { role: "USER" } })
          : tx.authSession.update({ where: { id: admin.sessionId }, data: { revokedAt: new Date() } }));
      const pending = start(block);
      try {
        await waitForFulfillmentBlock(db, barrier.pid);
        assert.deepEqual(await userState(target.id), before);
      } finally {
        barrier.release(); try { await barrier.done; } finally { await Promise.allSettled([pending]); }
      }
      rejected(await pending, change === "role" ? 403 : 401, change === "role" ? "FORBIDDEN" : "SESSION_EXPIRED");
      if (change === "role") assert.equal((await db.user.findUniqueOrThrow({ where: { id: admin.id } })).role, "USER");
      else assert.ok((await db.authSession.findUniqueOrThrow({ where: { id: admin.sessionId } })).revokedAt);
      rejected(await block(), change === "role" ? 403 : 401, change === "role" ? "FORBIDDEN" : "SESSION_EXPIRED");
      assert.deepEqual(await userState(target.id), before, "No status/version, audit or notification may commit under stale authorization");
      const claims = await db.idempotencyRecord.findMany({ where: { actorUserId: admin.id, key } });
      assert.equal(claims.length, 1);
      assert.notEqual(claims[0]!.status, "SUCCEEDED", "Revoked authorization cannot leave a successful receipt");
      assert.equal(claims[0]!.responseStatus, null); assert.equal(claims[0]!.completedAt, null);
    });

  test("actual buyer and seller moderation preserves paid cancellation, complete return and both-party dispute obligations", async () => {
    const admin = await f.actor("ADMIN"), buyer = await f.actor(), seller = await f.shop(), item = await f.product(seller);
    const flows = [];
    for (let index = 0; index < 4; index++) flows.push(await f.checkout(buyer, [{ product: item }]));
    const before = await Promise.all(flows.map(flow => f.businessState(flow.created.checkoutId)));
    for (const actor of [buyer, seller.owner]) {
      await f.post(`/admin/users/${actor.id}/block`, admin, { expectedVersion: 0, reason: "Paid obligations must remain available" }).expect(200);
      assert.equal((await db.authSession.findUniqueOrThrow({ where: { id: actor.sessionId } })).revokedAt, null);
    }
    assert.deepEqual(await Promise.all(flows.map(flow => f.businessState(flow.created.checkoutId))), before,
      "Moderation alone must not refund, cancel, restock, release or rewrite paid agreements");
    const [buyerCancel, sellerCancel, returned, disputed] = flows.map(flow => flow.read.storeOrders[0]!);
    await f.post(`/orders/${buyerCancel!.id}/cancel`, buyer,
      { expectedVersion: buyerCancel!.version, reason: "BUYER_CHANGED_MIND" }).expect(200);
    await f.post(`/seller/orders/${sellerCancel!.id}/cancel`, seller.owner,
      { expectedVersion: sellerCancel!.version, reason: "SELLER_OUT_OF_STOCK" }).expect(200);
    const returnedVersion = await f.advance(seller.owner, returned!.id, returned!.version, "SHIPPED");
    let returnRow = (await f.post(`/orders/${returned!.id}/returns`, buyer,
      { expectedVersion: returnedVersion, reason: "WRONG_ITEM", comment: "Return the paid original item" }).expect(201)).body.data;
    returnRow = (await f.post(`/seller/returns/${returnRow.returnId}/approve`, seller.owner,
      { expectedVersion: returnRow.version, decisionReason: "Please send the original item back" }).expect(200)).body.data;
    returnRow = (await f.post(`/returns/${returnRow.returnId}/ship`, buyer,
      { expectedVersion: returnRow.version, returnCarrier: "Obligation carrier", returnTrackingNumber: randomUUID() }).expect(200)).body.data;
    await f.post(`/seller/returns/${returnRow.returnId}/receive-and-refund`, seller.owner,
      { expectedVersion: returnRow.version, restockDecision: "RESTOCK", reason: "All original goods received" }).expect(200);
    const returnedState = await db.returnRequest.findUniqueOrThrow({ where: { id: returnRow.returnId },
      include: { events: { orderBy: { returnVersion: "asc" } } } });
    assert.equal(returnedState.status, "REFUNDED"); assert.equal(returnedState.restockDecision, "RESTOCK");
    assert.deepEqual(returnedState.events.map(event => event.action), ["REQUEST", "APPROVE", "SHIP", "RECEIVE", "REFUND"]);
    assert.deepEqual(returnedState.events.map(event => event.returnVersion), [0, 1, 2, 3, 4]);
    const disputedVersion = await f.advance(seller.owner, disputed!.id, disputed!.version, "SHIPPED");
    let disputeRow = (await f.post(`/orders/${disputed!.id}/disputes`, buyer,
      { expectedVersion: disputedVersion, reason: "NOT_RECEIVED", description: "The paid goods were not received" }).expect(201)).body.data;
    const disputeId = disputeRow.disputeId;
    disputeRow = (await f.post(`/disputes/${disputeId}/evidence`, buyer,
      { expectedVersion: disputeRow.version, description: "Buyer explanation after account moderation" }).expect(201)).body.data;
    disputeRow = (await f.post(`/seller/disputes/${disputeId}/evidence`, seller.owner,
      { expectedVersion: disputeRow.version, description: "Seller explanation after account moderation" }).expect(201)).body.data;
    await f.post(`/admin/disputes/${disputeId}/resolve`, admin,
      { expectedVersion: disputeRow.version, decision: "BUYER", returnRequired: false, decisionReason: "Refund the paid unreceived order" }).expect(200);
    assert.equal(await db.disputeEvidence.count({ where: { disputeId } }), 2);
    for (const flow of flows) {
      const order = flow.read.storeOrders[0]!;
      await f.get(`/orders/${order.id}`, buyer).expect(200);
      await f.get(`/seller/orders/${order.id}`, seller.owner).expect(200);
      assert.equal((await db.payment.findUniqueOrThrow({ where: { id: flow.created.paymentId } })).status, "REFUNDED");
      assert.equal((await db.paymentAllocation.findUniqueOrThrow({ where: { storeOrderId: order.id } })).status, "REFUNDED");
    }
    assert.equal((await db.product.findUniqueOrThrow({ where: { id: item.id } })).stockQuantity, 19,
      "Only two cancellations and the received physical return restock; the dispute refund does not");
    for (const actor of [buyer, seller.owner]) {
      assert.equal((await db.user.findUniqueOrThrow({ where: { id: actor.id } })).status, "BLOCKED");
      assert.equal((await db.authSession.findUniqueOrThrow({ where: { id: actor.sessionId } })).revokedAt, null);
    }
  });

  test("commission update waits behind checkout creation and a later update during capture cannot reprice its agreement", async () => {
    const admin = await f.actor("ADMIN"), buyer = await f.actor(), seller = await f.shop(), item = await f.product(seller);
    const setting = await db.platformSetting.findUniqueOrThrow({ where: { key: "commissionRateBps" } });
    assert.equal(setting.value, 500);
    await f.post("/cart/items", buyer, { productId: item.id, variantId: null, quantity: 1 }).expect(201);
    const cart = (await f.get("/cart", buyer).expect(200)).body.data;
    const quote = (await f.post("/checkout/preview", buyer,
      { expectedCartVersion: cart.version, delivery: resolutionDelivery }).expect(200)).body.data;
    const createKey = randomUUID(), settingKey = randomUUID();
    const create = () => f.post("/checkouts", buyer, { quoteId: quote.quoteId, quoteToken: quote.quoteToken }, createKey);
    const update = () => putCommission(admin, 750, setting.version, settingKey);
    const [createdResponse, updatedResponse] = await orderedRace(
      tx => tx.$queryRaw`SELECT id FROM "CheckoutQuote" WHERE id = ${quote.quoteId}::uuid FOR UPDATE`, create, update, async () => {
        assert.deepEqual(await db.platformSetting.findUniqueOrThrow({ where: { id: setting.id } }), setting);
        assert.equal(await db.checkoutOrder.count({ where: { quoteId: quote.quoteId } }), 0);
        assert.equal((await db.product.findUniqueOrThrow({ where: { id: item.id } })).stockQuantity, 20);
      });
    assert.equal(createdResponse!.status, 201, JSON.stringify(createdResponse!.body));
    assert.equal(updatedResponse!.status, 200, JSON.stringify(updatedResponse!.body));
    const created = createdResponse!.body.data;
    const order = await db.storeOrder.findFirstOrThrow({ where: { checkoutOrderId: created.checkoutId }, include: { items: true } });
    assert.equal(order.commissionRateBps, 500); assert.equal(order.platformFeeMinor, 500n); assert.equal(order.sellerAmountMinor, 9500n);
    const current = await db.platformSetting.findUniqueOrThrow({ where: { id: setting.id } });
    assert.equal(current.value, 750); assert.equal(current.version, setting.version + 1);
    const frozen = await f.businessState(created.checkoutId);
    const barrier = await holdFulfillmentLock(db,
      tx => tx.$queryRaw`SELECT id FROM "CheckoutOrder" WHERE id = ${created.checkoutId}::uuid FOR UPDATE`);
    const capture = start(() => f.post(`/payments/${created.paymentId}/confirm-demo`, buyer, { outcome: "SUCCESS" }));
    try {
      await waitForFulfillmentBlock(db, barrier.pid);
      // This update must finish while capture is still paused: capture consumes
      // the agreed snapshot, not a mutable commission-setting read or lock.
      await putCommission(admin, 900, current.version).timeout({ response: 5_000, deadline: 7_000 }).expect(200);
      assert.equal((await db.platformSetting.findUniqueOrThrow({ where: { id: setting.id } })).value, 900);
      assert.equal(await f.businessState(created.checkoutId), frozen);
    } finally {
      barrier.release(); try { await barrier.done; } finally { await Promise.allSettled([capture]); }
    }
    assert.equal((await capture).status, 200, JSON.stringify((await capture).body));
    const paid = await db.storeOrder.findUniqueOrThrow({ where: { id: order.id }, include: { items: true, paymentAllocation: true } });
    assert.equal(paid.status, "PAID"); assert.deepEqual(paid.items, order.items);
    for (const field of ["commissionRateBps", "platformFeeMinor", "sellerAmountMinor"] as const) {
      assert.equal(paid[field], order[field]); assert.equal(paid.paymentAllocation![field], order[field]);
    }
    const settled = await f.businessState(created.checkoutId);
    assert.deepEqual((await create().expect(201)).body, createdResponse!.body);
    assert.deepEqual((await update().expect(200)).body, updatedResponse!.body);
    assert.equal(await f.businessState(created.checkoutId), settled);
    assert.equal((await db.platformSetting.findUniqueOrThrow({ where: { id: setting.id } })).value, 900);
    assert.equal(await db.adminAuditLog.count({ where: { entityId: setting.id, adminId: admin.id, action: "PLATFORM_SETTING_UPDATED" } }), 2);
  });
});
