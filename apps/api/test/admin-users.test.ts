import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import request from "supertest";
import { errorCode, resolutionFixtures } from "./helpers/resolution-fixtures.js";
const database = process.env.DATABASE_TEST_URL;
if (database) assert.match(new URL(database).pathname, /(?:^|[_/-])test(?:ing)?(?:$|[_-])/i);
process.env.DATABASE_URL = database ?? "postgresql://test:test@127.0.0.1:1/admin_users_test";
process.env.NODE_ENV = "test"; process.env.JWT_SECRET = "admin-users-tests-".repeat(8);
process.env.APP_ORIGIN = "http://localhost:8088"; process.env.LOG_LEVEL = "silent";
const { createApp } = await import("../src/app.js"), { db } = await import("../src/db.js"), { signAccess } = await import("../src/auth/crypto.js");
const input = await import("../src/admin-users/validation.js");
const app = createApp({ credentialLimit: 1000, mailer: async () => {} });
const f = resolutionFixtures(db, app, signAccess, process.env.DATABASE_URL);

test("user boundaries reject coercion, mass assignment and nondecimal or repeated pages", () => {
  for (const page of ["1e2", "0x10", " 1", "+1", "-1", "0", ["1", "2"], 1, "100001"])
    assert.equal(input.listInput.safeParse({ page }).success, false);
  for (const body of [{ expectedVersion: "0", reason: "why" }, { expectedVersion: -1, reason: "why" },
    { expectedVersion: 0, reason: " " }, { expectedVersion: 0, reason: "why", role: "ADMIN" }, { expectedVersion: 0, reason: "a\0b" }])
    assert.equal(input.moderationInput.safeParse(body).success, false);
  assert.deepEqual(input.moderationInput.parse({ expectedVersion: 0, reason: "  Причина  " }), { expectedVersion: 0, reason: "Причина" });
});
describe("administrative user moderation", { skip: !database }, () => {
  before(f.setup); after(async () => { await f.retire(); await db.$disconnect(); });
  test("access, safe summary/detail, literal search and strict wire boundaries", async () => {
    const admin = await f.actor("ADMIN"), user = await f.actor();
    await db.user.update({ where: { id: user.id }, data: { displayName: "Literal%_Name", phone: "+380501234567" } });
    await request(app).get("/api/v1/admin/users").expect(401);
    await f.get("/admin/users", user).expect(403);
    const page = (await f.get(`/admin/users?userId=${user.id}`, admin).expect("Cache-Control", "no-store").expect(200)).body.data;
    assert.equal(page.total, 1); assert.equal(page.items[0].version, 0); assert.ok(page.asOf);
    const detail = (await f.get(`/admin/users/${user.id}`, admin).expect(200)).body.data;
    assert.equal(detail.phone, "+380501234567");
    for (const secret of ["phone", "passwordHash", "authSessions", "refreshTokenHash"]) assert.equal(Object.hasOwn(page.items[0], secret), false);
    for (const secret of ["passwordHash", "authSessions", "refreshTokenHash"]) assert.equal(Object.hasOwn(detail, secret), false);
    const literal = (await f.get(`/admin/users?search=${encodeURIComponent("%_")}&userId=${user.id}`, admin).expect(200)).body.data;
    assert.equal(literal.total, 1);
    const other = await f.actor();
    assert.equal((await f.get(`/admin/users?search=${encodeURIComponent("%_")}&userId=${other.id}`, admin).expect(200)).body.data.total, 0);
    for (const path of ["/admin/users?page=1&page=2", "/admin/users?status=ACTIVE&unknown=x", `/admin/users/${user.id}?page=1`]) await f.get(path, admin).expect(400);
    await request(app).get("/api/v1/admin/users").set("Authorization", admin.bearer).send({}).expect(400);
    await request(app).post(`/api/v1/admin/users/${user.id}/block`).set("Authorization", admin.bearer)
      .set("Origin", "https://untrusted.invalid").set("Idempotency-Key", randomUUID()).send({ expectedVersion: 0, reason: "x" }).expect(403);
  });
  test("block/unblock only advances moderation version, preserves sessions and replays historical receipt", async () => {
    const admin = await f.actor("ADMIN"), user = await f.actor(), key = randomUUID(), body = { expectedVersion: 0, reason: "Перевірене порушення" };
    const blocked = await f.post(`/admin/users/${user.id}/block`, admin, body, key).expect(200);
    assert.equal(blocked.body.data.version, 1);
    assert.deepEqual((await f.post(`/admin/users/${user.id}/block`, admin, body, key).expect(200)).body, blocked.body);
    errorCode(await f.post(`/admin/users/${user.id}/block`, admin, { ...body, expectedVersion: 1 }).expect(409), "STATUS_CONFLICT");
    const row = await db.user.findUniqueOrThrow({ where: { id: user.id } });
    assert.equal(row.blockedByAdminId, admin.id); assert.equal(row.blockedReason, body.reason); assert.ok(row.blockedAt);
    assert.equal((await db.authSession.findUniqueOrThrow({ where: { id: user.sessionId } })).revokedAt, null);
    await db.user.update({ where: { id: user.id }, data: { firstName: "Profile change" } });
    await f.post(`/admin/users/${user.id}/unblock`, admin, { expectedVersion: 1, reason: "Виправлено" }).expect(200);
    const active = await db.user.findUniqueOrThrow({ where: { id: user.id } });
    assert.equal(active.moderationVersion, 2); assert.equal(active.blockedReason, null); assert.equal(active.blockedAt, null); assert.equal(active.blockedByAdminId, null);
    assert.deepEqual((await f.post(`/admin/users/${user.id}/block`, admin, body, key).expect(200)).body, blocked.body);
    assert.equal(await db.adminAuditLog.count({ where: { entityId: user.id } }), 2);
    assert.equal(await db.notification.count({ where: { entityId: user.id } }), 2);
    await db.user.update({ where: { id: admin.id }, data: { role: "USER" } });
    await f.post(`/admin/users/${user.id}/block`, admin, body, key).expect(403);
  });
  test("ADMIN/self sanctions are forbidden and competing versions have one winner", async () => {
    const admin = await f.actor("ADMIN"), otherAdmin = await f.actor("ADMIN"), user = await f.actor(), body = { expectedVersion: 0, reason: "Причина" };
    for (const target of [admin, otherAdmin]) await f.post(`/admin/users/${target.id}/block`, admin, body).expect(403);
    const results = await Promise.all([f.post(`/admin/users/${user.id}/block`, admin, body), f.post(`/admin/users/${user.id}/block`, otherAdmin, body)]);
    assert.deepEqual(results.map(row => row.status).sort(), [200, 409]);
    errorCode(results.find(row => row.status === 409)!, "VERSION_CONFLICT");
    assert.equal(await db.adminAuditLog.count({ where: { entityId: user.id } }), 1);
  });
  test("blocked seller keeps paid fulfillment and an independent store sanction survives user unblock", async () => {
    const admin = await f.actor("ADMIN"), buyer = await f.actor(), seller = await f.shop(), item = await f.product(seller);
    const paid = await f.checkout(buyer, [{ product: item }]), order = paid.read.storeOrders[0]!;
    await f.post(`/admin/users/${seller.owner.id}/block`, admin, { expectedVersion: 0, reason: "Перевірка продавця" }).expect(200);
    const sellerRow = await db.store.findUniqueOrThrow({ where: { id: seller.store.id } });
    assert.equal(sellerRow.status, "ACTIVE");
    await f.advance(seller.owner, order.id, order.version, "SHIPPED");
    await f.get(`/seller/orders/${order.id}`, seller.owner).expect(200);
    const denied = await f.post("/cart/items", buyer, { productId: item.id, variantId: null, quantity: 1 }).expect(404);
    assert.equal(denied.body.error.code, "RESOURCE_NOT_FOUND");
    assert.equal(await db.cartItem.count({ where: { cart: { userId: buyer.id }, productId: item.id } }), 0);
    await db.store.update({ where: { id: seller.store.id }, data: { status: "BLOCKED" } });
    await f.post(`/admin/users/${seller.owner.id}/unblock`, admin, { expectedVersion: 1, reason: "Доступ відновлено" }).expect(200);
    assert.equal((await db.store.findUniqueOrThrow({ where: { id: seller.store.id } })).status, "BLOCKED");
    assert.equal(await db.paymentAllocation.count({ where: { storeOrderId: order.id, status: "HELD" } }), 1);
  });
  test("notification failure rolls back user and audit, then expired claim recovery commits once", async () => {
    const admin = await f.actor("ADMIN"), user = await f.actor(), key = randomUUID(), body = { expectedVersion: 0, reason: "Атомарна зміна" };
    const fault = `user_notice_fault_${randomUUID().replaceAll("-", "")}`;
    await db.$executeRawUnsafe(`CREATE FUNCTION "${fault}"() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW."entityId" = '${user.id}'::uuid THEN RAISE EXCEPTION 'isolated notice failure' USING ERRCODE='23514'; END IF; RETURN NEW; END $$`);
    try {
      await db.$executeRawUnsafe(`CREATE TRIGGER "${fault}" BEFORE INSERT ON "Notification" FOR EACH ROW EXECUTE FUNCTION "${fault}"()`);
      await f.post(`/admin/users/${user.id}/block`, admin, body, key).expect(500);
      assert.equal((await db.user.findUniqueOrThrow({ where: { id: user.id } })).moderationVersion, 0);
      assert.equal(await db.adminAuditLog.count({ where: { entityId: user.id } }), 0);
    } finally {
      await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS "${fault}" ON "Notification"`); await db.$executeRawUnsafe(`DROP FUNCTION "${fault}"()`);
    }
    await db.idempotencyRecord.updateMany({ where: { actorUserId: admin.id, key }, data: { processingStartedAt: new Date(Date.now() - 120000), lockedUntil: new Date(Date.now() - 60000) } });
    await f.post(`/admin/users/${user.id}/block`, admin, body, key).expect(200);
    assert.equal(await db.adminAuditLog.count({ where: { entityId: user.id } }), 1);
  });
});
