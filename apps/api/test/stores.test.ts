import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import request, { type Response as HttpResponse } from "supertest";

const testDatabase = process.env.DATABASE_TEST_URL;
if (testDatabase) {
  assert.match(new URL(testDatabase).pathname, /(?:^|[_/-])test(?:ing)?(?:$|[_-])/i, "Store fixtures require an explicit isolated test database");
}
process.env.DATABASE_URL = testDatabase ?? "postgresql://test:test@127.0.0.1:1/store_test";
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "store-integration-test-only-secret-".repeat(4);
process.env.APP_ORIGIN = "http://localhost:8088";
process.env.LOG_LEVEL = "silent";
const { createApp } = await import("../src/app.js");
const { db } = await import("../src/db.js");
const { signAccess } = await import("../src/auth/crypto.js");
const app = createApp({ credentialLimit: 1000, mailer: async () => {} });
const origin = process.env.APP_ORIGIN;
const prefix = `store-${randomUUID().slice(0, 8)}`;
const userIds: string[] = [];
type Actor = { id: string; bearer: string };
type Store = { id: string; ownerId: string; name: string; slug: string; version: number; status: string; moderationReason: string | null; reviewedAt: string | null; reviewedByAdminId?: string; blockedAt: string | null };
let admin: Actor, otherAdmin: Actor, ordinary: Actor;

async function actor(role: "USER" | "ADMIN" = "USER"): Promise<Actor> {
  const user = await db.user.create({ data: { email: `${prefix}-${randomUUID()}@example.invalid`, firstName: "Store", lastName: "Fixture", passwordHash: "unused-fixture-password-hash", role, notificationPreference: { create: {} } } });
  userIds.push(user.id);
  const session = await db.authSession.create({ data: { userId: user.id, refreshTokenHash: randomUUID().replaceAll("-", "") + randomUUID().replaceAll("-", ""), expiresAt: new Date(Date.now() + 3_600_000) } });
  return { id: user.id, bearer: `Bearer ${await signAccess(user.id, session.id)}` };
}
function post(path: string, as: Actor, body: object = {}, key?: string) {
  const req = request(app).post(`/api/v1${path}`).set("Authorization", as.bearer).set("Origin", origin);
  if (key) req.set("Idempotency-Key", key);
  return req.send(body);
}
function patch(as: Actor, body: object) {
  return request(app).patch("/api/v1/seller/store").set("Authorization", as.bearer).set("Origin", origin).send(body);
}
function get(path: string, as: Actor) { return request(app).get(`/api/v1${path}`).set("Authorization", as.bearer); }
function code(response: HttpResponse, expected: string) { assert.equal(response.body.error.code, expected); assert.ok(response.body.error.requestId); }
function data(overrides: Record<string, unknown> = {}) {
  return { name: `${prefix} Майстерня`, slug: `${prefix}-${randomUUID().slice(0, 8)}`, shortDescription: "Речі для дому від незалежної майстерні", description: null, primaryCategoryId: null, ...overrides };
}
async function draft(as: Actor, overrides: Record<string, unknown> = {}) {
  const response = await post("/seller/store", as, data(overrides)).expect(201);
  return response.body.data.store as Store;
}
async function submit(as: Actor, store: Store, key = randomUUID()) {
  const response = await post("/seller/store/submit", as, { expectedVersion: store.version }, key).expect(200);
  return response.body.data.store as Store;
}
function moderate(store: Store, action: string, reason = "Рішення за перевіреною заявкою", as = admin, key = randomUUID()) {
  return post(`/admin/stores/${store.id}/${action}`, as, { reason, expectedVersion: store.version }, key);
}
async function activeStore(as: Actor) {
  const pending = await submit(as, await draft(as));
  return (await moderate(pending, "approve").expect(200)).body.data.store as Store;
}
after(async () => {
  // History/audit are intentionally append-only. Keep uniquely named fixtures,
  // revoke their sessions and deactivate only this run's actors; never disable guards.
  if (testDatabase && userIds.length) {
    await db.authSession.updateMany({ where: { userId: { in: userIds } }, data: { revokedAt: new Date() } });
    await db.user.updateMany({ where: { id: { in: userIds } }, data: { status: "BLOCKED", blockedAt: new Date(), blockedReason: "Completed isolated store integration fixture" } });
  }
  await db.$disconnect();
});

describe("store onboarding and moderation HTTP transactions", { skip: !testDatabase, concurrency: false }, () => {
  before(async () => { admin = await actor("ADMIN"); otherAdmin = await actor("ADMIN"); ordinary = await actor(); });

  test("private store endpoints require identity and admin endpoints require current ADMIN", async () => {
    await request(app).get("/api/v1/seller/store").expect(401);
    await get("/admin/stores", ordinary).expect(403);
    const empty = await get("/seller/store", ordinary).expect(200);
    assert.equal(empty.body.data.store, null);
    assert.deepEqual(empty.body.data.history, []);
    assert.match(empty.headers["cache-control"], /no-store/);
  });

  test("create derives owner, normalizes slug and creates immutable DRAFT history without a category", async () => {
    const owner = await actor();
    const slug = `${prefix}-normalized`;
    const created = await draft(owner, { name: "  Майстерня  ", slug: ` ${slug.toUpperCase()} ` });
    assert.equal(created.ownerId, owner.id);
    assert.equal(created.slug, slug);
    assert.equal(created.name, "Майстерня");
    assert.equal(created.status, "DRAFT"); assert.equal(created.version, 1);
    const fetched = await get("/seller/store", owner).expect(200);
    assert.equal(fetched.body.data.store.primaryCategoryId, null);
    assert.equal(fetched.body.data.history.length, 1);
    const event = await db.storeStatusHistory.findFirstOrThrow({ where: { storeId: created.id } });
    assert.equal(event.fromStatus, null); assert.equal(event.toStatus, "DRAFT");
    assert.equal(event.actorUserId, owner.id); assert.equal(event.actorType, "OWNER");
    await assert.rejects(db.storeStatusHistory.update({ where: { id: event.id }, data: { reason: "rewritten" } }));
    await assert.rejects(db.storeStatusHistory.delete({ where: { id: event.id } }));
  });

  test("concurrent creation gives one Store to one owner and one owner per normalized slug", async () => {
    const owner = await actor();
    const created = await Promise.all([post("/seller/store", owner, data()), post("/seller/store", owner, data())]);
    assert.deepEqual(created.map(item => item.status).sort(), [201, 409]);
    code(created.find(item => item.status === 409)!, "STORE_ALREADY_EXISTS");
    assert.equal(await db.store.count({ where: { ownerId: owner.id } }), 1);
    const [first, second] = await Promise.all([actor(), actor()]);
    const slug = `${prefix}-collision`;
    const collisions = await Promise.all([post("/seller/store", first, data({ slug })), post("/seller/store", second, data({ slug: slug.toUpperCase() }))]);
    assert.deepEqual(collisions.map(item => item.status).sort(), [201, 409]);
    code(collisions.find(item => item.status === 409)!, "SLUG_ALREADY_EXISTS");
    assert.equal(await db.store.count({ where: { slug } }), 1);
  });

  test("mass assignment, invalid slugs and category references never partially create a store", async () => {
    const owner = await actor();
    for (const invalid of [{ ownerId: admin.id }, { status: "ACTIVE" }, { logoUrl: "https://example.com/unowned.png" }, { reviewedByAdminId: admin.id }, { slug: "admin" }, { slug: "a--b" }, { name: "   " }]) {
      code(await post("/seller/store", owner, data(invalid)).expect(400), "VALIDATION_ERROR");
    }
    const missingCategory = await post("/seller/store", owner, data({ primaryCategoryId: randomUUID() }));
    assert.equal(missingCategory.status, 400); code(missingCategory, "CATEGORY_UNAVAILABLE");
    const category = await db.category.create({ data: { name: "Inactive", slug: `${prefix}-inactive`, path: `${prefix}-inactive`, status: "INACTIVE" } });
    const inactive = await post("/seller/store", owner, data({ primaryCategoryId: category.id }));
    assert.equal(inactive.status, 400); code(inactive, "CATEGORY_UNAVAILABLE");
    assert.equal(await db.store.count({ where: { ownerId: owner.id } }), 0);
    await db.category.delete({ where: { id: category.id } });
  });

  test("seller read always resolves own Store and rejects attempts to target another private Store", async () => {
    const first = await actor(), second = await actor();
    const a = await draft(first), b = await draft(second);
    assert.equal((await get("/seller/store", first).expect(200)).body.data.store.id, a.id);
    await get(`/admin/stores/${b.id}`, first).expect(403);
    await request(app).patch(`/api/v1/seller/store/${b.id}`).set("Authorization", first.bearer).set("Origin", origin).send({ name: "Stolen", expectedVersion: b.version }).expect(404);
    await patch(first, { ownerId: second.id, expectedVersion: a.version }).expect(400);
    assert.equal((await db.store.findUniqueOrThrow({ where: { id: b.id } })).name, b.name);
  });

  test("reject, edit, resubmit and approve preserve all transitions and the actual admin audit", async () => {
    const owner = await actor();
    const created = await draft(owner);
    const pending = await submit(owner, created);
    const rejected = (await moderate(pending, "reject", "Уточніть опис майстерні").expect(200)).body.data.store as Store;
    assert.equal(rejected.status, "REJECTED");
    assert.equal(rejected.moderationReason, "Уточніть опис майстерні");
    const edited = (await patch(owner, { expectedVersion: rejected.version, shortDescription: "Оновлений повний опис майстерні" }).expect(200)).body.data.store as Store;
    assert.equal(edited.status, "REJECTED"); assert.equal(edited.moderationReason, rejected.moderationReason);
    const resubmitted = await submit(owner, edited);
    assert.equal(resubmitted.moderationReason, null); assert.equal(resubmitted.reviewedAt, null);
    const approved = (await moderate(resubmitted, "approve").expect(200)).body.data.store as Store;
    assert.equal(approved.status, "ACTIVE"); assert.ok(approved.reviewedAt);
    const history = await db.storeStatusHistory.findMany({ where: { storeId: created.id }, orderBy: { createdAt: "asc" } });
    assert.deepEqual(history.map(event => event.toStatus), ["DRAFT", "PENDING_REVIEW", "REJECTED", "PENDING_REVIEW", "ACTIVE"]);
    assert.deepEqual(history.map(event => event.actorType), ["OWNER", "OWNER", "ADMIN", "OWNER", "ADMIN"]);
    const audits = await db.adminAuditLog.findMany({ where: { entityId: created.id }, orderBy: { createdAt: "asc" } });
    assert.equal(audits.length, 2); assert.ok(audits.every(event => event.adminId === admin.id && event.reason.length > 0 && event.requestId));
    assert.equal((await db.store.findUniqueOrThrow({ where: { id: created.id } })).reviewedByAdminId, admin.id);
    assert.equal(await db.notification.count({ where: { entityId: created.id, recipientUserId: admin.id, type: "STORE_SUBMITTED" } }), 2);
    assert.equal(await db.notification.count({ where: { entityId: created.id, recipientUserId: owner.id } }), 2);
  });

  test("same key replays old result without reverting later state; new key cannot approve twice", async () => {
    const owner = await actor(); const pending = await submit(owner, await draft(owner)); const key = randomUUID();
    const first = await moderate(pending, "approve", "Перевірено", admin, key).expect(200);
    const active = first.body.data.store as Store;
    const blocked = (await moderate(active, "block", "Тимчасова перевірка").expect(200)).body.data.store as Store;
    const replay = await moderate(pending, "approve", "Перевірено", admin, key).expect(200);
    assert.deepEqual(replay.body, first.body);
    assert.equal((await db.store.findUniqueOrThrow({ where: { id: pending.id } })).status, "BLOCKED");
    code(await moderate(pending, "approve", "Інше рішення", admin, key).expect(409), "IDEMPOTENCY_CONFLICT");
    const current = (await moderate(blocked, "unblock", "Перевірку завершено").expect(200)).body.data.store as Store;
    code(await moderate(current, "approve").expect(409), "STATUS_CONFLICT");
    assert.equal(await db.adminAuditLog.count({ where: { entityId: pending.id, action: "STORE_APPROVE" } }), 1);
  });

  test("repeat block after unblock creates another history/audit/notification event", async () => {
    const owner = await actor(); const active = await activeStore(owner);
    const blocked = (await moderate(active, "block", "Перша перевірка").expect(200)).body.data.store as Store;
    const restored = (await moderate(blocked, "unblock", "Першу перевірку завершено").expect(200)).body.data.store as Store;
    assert.equal(restored.blockedAt, null); assert.equal(restored.moderationReason, null);
    await moderate(restored, "block", "Нова причина").expect(200);
    assert.equal(await db.adminAuditLog.count({ where: { entityId: active.id, action: "STORE_BLOCK" } }), 2);
    assert.equal(await db.notification.count({ where: { entityId: active.id, recipientUserId: owner.id, type: "STORE_BLOCKED" } }), 2);
    assert.equal(await db.storeStatusHistory.count({ where: { storeId: active.id, toStatus: "BLOCKED" } }), 2);
  });

  test("competing admin decisions allow one transition and a stale screen cannot approve a new submission", async () => {
    const owner = await actor(); const pending = await submit(owner, await draft(owner));
    const race = await Promise.all([moderate(pending, "approve", "Перевірка A", admin), moderate(pending, "reject", "Перевірка B", otherAdmin)]);
    assert.deepEqual(race.map(response => response.status).sort(), [200, 409]);
    assert.equal(await db.adminAuditLog.count({ where: { entityId: pending.id } }), 1);
    const otherOwner = await actor(); const old = await submit(otherOwner, await draft(otherOwner));
    const rejected = (await moderate(old, "reject", "Потрібне уточнення").expect(200)).body.data.store as Store;
    const resubmitted = await submit(otherOwner, rejected);
    code(await moderate(old, "approve").expect(409), "VERSION_CONFLICT");
    assert.equal((await db.store.findUniqueOrThrow({ where: { id: old.id } })).version, resubmitted.version);
    assert.equal(await db.adminAuditLog.count({ where: { entityId: old.id } }), 1);
  });

  test("PATCH uses optimistic versioning and cannot edit pending, active or blocked Store", async () => {
    const owner = await actor(); const created = await draft(owner);
    const changed = (await patch(owner, { expectedVersion: created.version, slug: `${prefix}-changed`, name: "Уточнена назва" }).expect(200)).body.data.store as Store;
    assert.equal(changed.version, created.version + 1);
    code(await patch(owner, { expectedVersion: created.version, name: "Stale" }).expect(409), "VERSION_CONFLICT");
    const pending = await submit(owner, changed);
    code(await patch(owner, { expectedVersion: pending.version, name: "Pending edit" }).expect(409), "STATUS_CONFLICT");
    const active = (await moderate(pending, "approve").expect(200)).body.data.store as Store;
    code(await patch(owner, { expectedVersion: active.version, name: "Active edit" }).expect(409), "STATUS_CONFLICT");
    const blocked = (await moderate(active, "block").expect(200)).body.data.store as Store;
    code(await patch(owner, { expectedVersion: blocked.version, name: "Blocked edit" }).expect(409), "STATUS_CONFLICT");
  });

  test("blocked actor keeps read access but cannot create, edit or submit; admin cannot approve blocked owner", async () => {
    const owner = await actor(); const created = await draft(owner);
    await db.user.update({ where: { id: owner.id }, data: { status: "BLOCKED", blockedAt: new Date(), blockedReason: "Fixture restriction" } });
    assert.equal((await get("/seller/store", owner).expect(200)).body.data.store.id, created.id);
    code(await patch(owner, { expectedVersion: created.version, name: "Forbidden" }).expect(403), "ACCOUNT_BLOCKED");
    code(await post("/seller/store/submit", owner, { expectedVersion: created.version }, randomUUID()).expect(403), "ACCOUNT_BLOCKED");
    code(await post("/seller/store", owner, data()).expect(403), "ACCOUNT_BLOCKED");
    const pendingOwner = await actor(); const pending = await submit(pendingOwner, await draft(pendingOwner));
    await db.user.update({ where: { id: pendingOwner.id }, data: { status: "BLOCKED", blockedAt: new Date(), blockedReason: "Fixture restriction" } });
    code(await moderate(pending, "approve").expect(409), "OWNER_BLOCKED");
    assert.equal((await db.store.findUniqueOrThrow({ where: { id: pending.id } })).status, "PENDING_REVIEW");
    assert.equal(await db.adminAuditLog.count({ where: { entityId: pending.id } }), 0);
  });

  test("restoring Store never unblocks its owner and a demoted admin token loses moderation rights", async () => {
    const owner = await actor(); const active = await activeStore(owner);
    const blocked = (await moderate(active, "block").expect(200)).body.data.store as Store;
    await db.user.update({ where: { id: owner.id }, data: { status: "BLOCKED", blockedAt: new Date(), blockedReason: "Independent User restriction" } });
    const restored = (await moderate(blocked, "unblock").expect(200)).body.data.store as Store;
    assert.equal(restored.status, "ACTIVE");
    assert.equal((await db.user.findUniqueOrThrow({ where: { id: owner.id } })).status, "BLOCKED");
    const temporaryAdmin = await actor("ADMIN");
    await db.user.update({ where: { id: temporaryAdmin.id }, data: { role: "USER" } });
    await moderate(restored, "block", "Forbidden old claim", temporaryAdmin).expect(403);
  });

  test("admin list validates filters/pagination and details expose only permitted owner fields", async () => {
    const owner = await actor(); const store = await draft(owner, { name: `${prefix} searchable` });
    const listed = await get(`/admin/stores?search=${encodeURIComponent(`${prefix} searchable`)}&status=DRAFT&page=1&pageSize=1`, admin).expect(200);
    assert.equal(listed.body.data.items.length, 1); assert.equal(listed.body.data.items[0].id, store.id);
    assert.equal(listed.body.data.pagination.totalItems, 1);
    assert.deepEqual(Object.keys(listed.body.data.items[0].owner).sort(), ["email", "firstName", "id", "lastName", "phone", "status"]);
    const detail = await get(`/admin/stores/${store.id}`, admin).expect(200);
    assert.equal(detail.body.data.history.length, 1);
    assert.ok(!JSON.stringify(detail.body).includes("passwordHash"));
    assert.ok(!JSON.stringify(detail.body).includes("refreshToken"));
    for (const query of ["page=0", "pageSize=101", "status=UNKNOWN", "arbitrary=true"]) await get(`/admin/stores?${query}`, admin).expect(400);
    await get("/admin/stores/not-a-uuid", admin).expect(400);
    await get(`/admin/stores/${randomUUID()}`, admin).expect(404);
  });

  test("moderation requires nonempty reason, expectedVersion, idempotency key and exact Origin", async () => {
    const owner = await actor(); const pending = await submit(owner, await draft(owner));
    await moderate(pending, "approve", "   ").expect(400);
    await post(`/admin/stores/${pending.id}/approve`, admin, { reason: "Verified" }, randomUUID()).expect(400);
    await post(`/admin/stores/${pending.id}/approve`, admin, { reason: "Verified", expectedVersion: pending.version }).expect(400);
    await request(app).post(`/api/v1/admin/stores/${pending.id}/approve`).set("Authorization", admin.bearer).set("Origin", "http://evil.example")
      .set("Idempotency-Key", randomUUID()).send({ reason: "Verified", expectedVersion: pending.version }).expect(403);
    assert.equal((await db.store.findUniqueOrThrow({ where: { id: pending.id } })).status, "PENDING_REVIEW");
    assert.equal(await db.adminAuditLog.count({ where: { entityId: pending.id } }), 0);
  });

  test("notification failure rolls back Store, history, audit and terminal result, then same-key recovery commits once", async () => {
    const owner = await actor(); const pending = await submit(owner, await draft(owner));
    const key = randomUUID();
    // Generated identifiers and fixture UUID only. The temporary fault applies to
    // this Store alone; existing append-only guards remain enabled throughout.
    const fault = `store_fault_${randomUUID().replaceAll("-", "")}`;
    await db.$executeRawUnsafe(`CREATE FUNCTION "${fault}"() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW."entityId" = '${pending.id}'::uuid THEN
        RAISE EXCEPTION 'isolated notification failure' USING ERRCODE = '23514';
      END IF; RETURN NEW; END $$`);
    try {
      await db.$executeRawUnsafe(`CREATE TRIGGER "${fault}" BEFORE INSERT ON "Notification" FOR EACH ROW EXECUTE FUNCTION "${fault}"()`);
      await moderate(pending, "approve", "Atomic decision", admin, key).expect(500);
      const current = await db.store.findUniqueOrThrow({ where: { id: pending.id } });
      assert.equal(current.status, "PENDING_REVIEW"); assert.equal(current.version, pending.version);
      assert.equal(await db.storeStatusHistory.count({ where: { storeId: pending.id } }), 2);
      assert.equal(await db.adminAuditLog.count({ where: { entityId: pending.id } }), 0);
      assert.equal(await db.notification.count({ where: { entityId: pending.id, recipientUserId: owner.id } }), 0);
      const claim = await db.idempotencyRecord.findUniqueOrThrow({ where: { actorUserId_scope_key: { actorUserId: admin.id, scope: "STORE_APPROVE", key } } });
      assert.equal(claim.status, "PROCESSING"); assert.equal(claim.completedAt, null); assert.equal(claim.responseStatus, null);
      code(await moderate(pending, "approve", "Atomic decision", admin, key).expect(409), "IDEMPOTENCY_IN_PROGRESS");
    } finally {
      await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS "${fault}" ON "Notification"`);
      await db.$executeRawUnsafe(`DROP FUNCTION "${fault}"()`);
    }
    await db.idempotencyRecord.update({
      where: { actorUserId_scope_key: { actorUserId: admin.id, scope: "STORE_APPROVE", key } },
      data: { processingStartedAt: new Date(Date.now() - 120_000), lockedUntil: new Date(Date.now() - 60_000) },
    });
    const retried = await moderate(pending, "approve", "Atomic decision", admin, key).expect(200);
    const replay = await moderate(pending, "approve", "Atomic decision", admin, key).expect(200);
    assert.deepEqual(replay.body, retried.body);
    assert.equal(await db.storeStatusHistory.count({ where: { storeId: pending.id } }), 3);
    assert.equal(await db.adminAuditLog.count({ where: { entityId: pending.id } }), 1);
    assert.equal(await db.notification.count({ where: { entityId: pending.id, recipientUserId: owner.id } }), 1);
  });

  test("admin role is rechecked after waiting for a concurrent User update", async () => {
    const owner = await actor(); const pending = await submit(owner, await draft(owner));
    const temporaryAdmin = await actor("ADMIN"), key = randomUUID();
    let inFlight: Promise<HttpResponse> | undefined;
    await db.$transaction(async tx => {
      await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${temporaryAdmin.id}::uuid FOR NO KEY UPDATE`;
      inFlight = moderate(pending, "approve", "Stale middleware identity", temporaryAdmin, key).then(response => response);
      const deadline = Date.now() + 3000;
      // The committed claim proves HTTP auth has passed before role mutation;
      // the business transaction is waiting on the User lock held here.
      while (!await db.idempotencyRecord.findUnique({ where: { actorUserId_scope_key: { actorUserId: temporaryAdmin.id, scope: "STORE_APPROVE", key } } })) {
        assert.ok(Date.now() < deadline, "moderation must acquire a claim while the User is locked");
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      await tx.user.update({ where: { id: temporaryAdmin.id }, data: { role: "USER" } });
    }, { timeout: 5000 });
    const denied = await inFlight!;
    assert.equal(denied.status, 403); code(denied, "FORBIDDEN");
    assert.equal((await db.store.findUniqueOrThrow({ where: { id: pending.id } })).status, "PENDING_REVIEW");
    assert.equal(await db.adminAuditLog.count({ where: { entityId: pending.id } }), 0);
  });
});
