import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, describe, test } from "node:test";
import request from "supertest";
import type { NotificationContext, NotificationPreferences } from "@marketplace/shared";
import { holdFulfillmentLock, waitForFulfillmentBlock } from "./helpers/fulfillment-fixtures.js";

const testDatabase = process.env.DATABASE_TEST_URL;
if (testDatabase) assert.match(new URL(testDatabase).pathname, /(?:^|[_/-])test(?:ing)?(?:$|[_-])/i,
  "Notification fixtures require an isolated test database");
process.env.DATABASE_URL = testDatabase ?? "postgresql://test:test@127.0.0.1:1/notifications_test";
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "notifications-integration-only-secret-".repeat(4);
process.env.APP_ORIGIN = "http://localhost:8088";
process.env.LOG_LEVEL = "silent";
const { createApp } = await import("../src/app.js");
const { db } = await import("../src/db.js");
const { signAccess } = await import("../src/auth/crypto.js");
const { safeNotificationUrl } = await import("../src/notifications/reads.js");
const input = await import("../src/notifications/validation.js");
const app = createApp({ credentialLimit: 1000, mailer: async () => {} });
const prefix = `notifications-${randomUUID().slice(0, 8)}`;
const actors: string[] = [];
type Actor = { id: string; bearer: string; sessionId: string };
async function actor(role: "USER" | "ADMIN" = "USER"): Promise<Actor> {
  const user = await db.user.create({ data: { email: `${prefix}-${randomUUID()}@example.invalid`, firstName: "Notification",
    lastName: "Fixture", passwordHash: "unused-notification-fixture-hash", role } });
  actors.push(user.id);
  const session = await db.authSession.create({ data: { userId: user.id, refreshTokenHash: randomUUID() + randomUUID(),
    expiresAt: new Date(Date.now() + 3600000) } });
  return { id: user.id, sessionId: session.id, bearer: `Bearer ${await signAccess(user.id, session.id)}` };
}
function noticeData(as: Actor, context: NotificationContext = "BUYER", extra: { actionUrl?: string; createdAt?: Date } = {}) {
  return { recipientUserId: as.id, context, type: "TEST_COMMITTED", title: "Тестове сповіщення", body: "Текст без приватних реквізитів.",
    actionUrl: "/account", deduplicationKey: `${prefix}:${randomUUID()}`, metadata: { privateSecret: "MUST_NOT_LEAK" }, ...extra };
}
function notice(as: Actor, context: NotificationContext = "BUYER", extra: { actionUrl?: string; createdAt?: Date } = {}) {
  return db.notification.create({ data: noticeData(as, context, extra) });
}
function get(as: Actor, path = "/notifications", instance = app) {
  return request(instance).get(`/api/v1${path}`).set("Authorization", as.bearer);
}
function post(as: Actor, path: string, body: unknown = {}, key?: string) {
  const req = request(app).post(`/api/v1${path}`).set("Authorization", as.bearer).set("Origin", process.env.APP_ORIGIN!);
  if (key) req.set("Idempotency-Key", key);
  return req.send(body);
}
const flags = { emailOrderUpdates: false, emailDisputeReturnUpdates: false, emailStoreModeration: false,
  emailReviewUpdates: false, emailLowStock: false, marketingEmail: false };
function patch(as: Actor, body: unknown, key = randomUUID()) {
  return request(app).patch("/api/v1/notification-preferences").set("Authorization", as.bearer)
    .set("Origin", process.env.APP_ORIGIN!).set("Idempotency-Key", key).send(body);
}

after(async () => {
  if (testDatabase) {
    await db.authSession.updateMany({ where: { userId: { in: actors } }, data: { revokedAt: new Date() } });
    await db.user.updateMany({ where: { id: { in: actors } }, data: { status: "BLOCKED", blockedAt: new Date(), blockedReason: "Completed isolated notification fixture" } });
  }
  await db.$disconnect();
});

describe("Notification strict input and safe internal links", () => {
  test("allows exact supported internal links and rejects protocol/encoding/unknown routes", () => {
    const id = randomUUID();
    for (const path of ["/profile", "/seller/application", `/checkout/${id}`, `/orders/${id}`, `/seller/orders/${id}`,
      `/seller/products/${id}`, `/disputes/${id}`, `/returns/${id}`, `/admin/stores/${id}`, `/admin/reports/${id}`,
      `/account/reports/${id}`, `/account/reviews?type=PRODUCT_REVIEW&reviewId=${id}`, `/seller/reviews?type=STORE_REVIEW&reviewId=${id}`])
      assert.equal(safeNotificationUrl(path), path);
    assert.equal(safeNotificationUrl("/account"), "/profile");
    for (const value of ["https://evil.invalid", "//evil.invalid", "javascript:alert(1)", "data:text/html,x", "/\\evil.invalid",
      "/%2f%2fevil.invalid", "/%252f", `/orders/${id}%00`, `/orders/${id}\n`, `/orders/${id}?next=//evil.invalid`,
      `/orders/${id}/../x`, `/unknown/${id}`, "/seller/products/not-a-uuid", "/profile#x", " /profile"])
      assert.equal(safeNotificationUrl(value), null, value);
  });
  test("strict defaults, bounded pages, no duplicate/prototype queries, exact booleans", () => {
    assert.deepEqual(input.listInput.parse({}), { context: "ALL", unreadOnly: false, page: 1, pageSize: 20 });
    for (const query of ["context=ADMIN", "unreadOnly=1", "page=01", "page=0", "page=100001", "pageSize=101", "userId=x",
      "page=1&page=1", "__proto__=x", "constructor=x", "page=%FF", "page=1&&pageSize=20"])
      assert.throws(() => input.listInput.parse(input.query(`/notifications?${query}`)), query);
    assert.throws(() => input.adminListInput.parse({ context: "ADMIN" }));
    assert.throws(() => input.preferencesInput.parse({ expectedVersion: 0, ...flags, emailLowStock: "false" }));
    assert.throws(() => input.preferencesInput.parse({ expectedVersion: 0, ...flags, inAppAlwaysEnabled: false }));
  });
});

describe("Notification live HTTP and database contract", { skip: !testDatabase, concurrency: false }, () => {
  test("recipient/context isolation, deterministic ties, pagination, safe DTO and unread counts", async () => {
    const own = await actor(), other = await actor(), at = new Date("2026-01-02T03:04:05Z");
    const buyer = await notice(own, "BUYER", { createdAt: at }), seller = await notice(own, "SELLER", { createdAt: at });
    const system = await notice(own, "SYSTEM", { createdAt: at, actionUrl: "//evil.invalid" });
    const admin = await notice(own, "ADMIN", { createdAt: at }); await notice(other);
    const response = await get(own).expect("Cache-Control", "no-store").expect(200);
    assert.deepEqual(response.body.data.items.map((row: { id: string }) => row.id), [buyer.id, seller.id, system.id].sort().reverse());
    assert.equal(response.body.data.total, 3);
    for (const row of response.body.data.items) assert.deepEqual(Object.keys(row).sort(), ["id", "type", "context", "title", "body", "actionUrl", "createdAt", "readAt"].sort());
    assert.ok(!JSON.stringify(response.body).includes("MUST_NOT_LEAK"));
    assert.equal(response.body.data.items.find((row: { id: string }) => row.id === buyer.id).actionUrl, "/profile");
    assert.equal(response.body.data.items.find((row: { id: string }) => row.id === system.id).actionUrl, null);
    const first = await get(own, "/notifications?pageSize=1&page=1").expect(200);
    const second = await get(own, "/notifications?pageSize=1&page=2").expect(200);
    assert.notEqual(first.body.data.items[0].id, second.body.data.items[0].id);
    assert.equal((await get(own, "/notifications?context=SELLER").expect(200)).body.data.items[0].id, seller.id);
    assert.deepEqual((await get(own, "/notifications/unread-count").expect(200)).body.data,
      { total: 3, contexts: { BUYER: 1, SELLER: 1, SYSTEM: 1, ADMIN: 0 } });
    await post(other, `/notifications/${buyer.id}/read`).expect(404);
    await post(own, `/notifications/${admin.id}/read`).expect(404);
    await post(own, `/notifications/${randomUUID()}/read`).expect(404);
  });

  test("all endpoints reject unauthenticated, nonstrict and cross-origin input with no-store", async () => {
    const own = await actor(), row = await notice(own);
    for (const path of ["/notifications", "/notifications/unread-count", "/admin/notifications", "/notification-preferences"])
      await request(app).get(`/api/v1${path}`).expect("Cache-Control", "no-store").expect(401);
    for (const path of ["/notifications?context=ADMIN", "/notifications?userId=x", "/notifications?page=1&page=1", "/notification-preferences?userId=x"])
      await get(own, path).expect("Cache-Control", "no-store").expect(400);
    await get(own).send({}).expect(400);
    await post(own, `/notifications/${row.id}/read`, { readAt: new Date().toISOString() }).expect(400);
    await post(own, "/notifications/read-all", { context: "ALL" }).expect(400);
    await post(own, "/notifications/read-all", { context: "ADMIN" }, randomUUID()).expect(400);
    await request(app).post(`/api/v1/notifications/${row.id}/read`).set("Authorization", own.bearer).send({}).expect(403);
    await post(own, `/notifications/${row.id}/read`).set("Origin", "https://evil.invalid").expect(403);
    await request(app).post(`/api/v1/notifications/${row.id}/read`).set("Authorization", own.bearer)
      .set("Origin", process.env.APP_ORIGIN!).set("Content-Type", "application/json").send("{").expect("Cache-Control", "no-store").expect(400);
    await patch(own, { expectedVersion: 0, ...flags, emailOrderUpdates: "false" }).expect(400);
  });

  test("first readAt survives retries/concurrency and DB rejects reset, payload mutation and deletion", async () => {
    const own = await actor(), row = await notice(own);
    const replies = await Promise.all([post(own, `/notifications/${row.id}/read`), post(own, `/notifications/${row.id}/read`)]);
    for (const reply of replies) assert.equal(reply.status, 200);
    assert.deepEqual(replies[0]!.body.data, replies[1]!.body.data);
    assert.equal((await get(own, "/notifications?unreadOnly=true").expect(200)).body.data.total, 0);
    assert.equal((await get(own).expect(200)).body.data.total, 1);
    await assert.rejects(db.notification.update({ where: { id: row.id }, data: { readAt: null } }));
    await assert.rejects(db.notification.update({ where: { id: row.id }, data: { readAt: new Date(0) } }));
    await assert.rejects(db.notification.update({ where: { id: row.id }, data: { body: "tampered" } }));
    await assert.rejects(db.notification.delete({ where: { id: row.id } }));
    assert.equal((await db.notification.findUniqueOrThrow({ where: { id: row.id } })).readAt!.toISOString(), replies[0]!.body.data.readAt);
  });

  test("mark-all selected scope covers every page, preserves uncommitted arrivals and stable replay", async () => {
    const own = await actor(), other = await actor(), key = randomUUID();
    await Promise.all(Array.from({ length: 23 }, () => notice(own, "SELLER")));
    const buyer = await notice(own), system = await notice(own, "SYSTEM"), admin = await notice(own, "ADMIN"), foreign = await notice(other, "SELLER");
    const arrivingId = randomUUID();
    const held = await holdFulfillmentLock(db, tx => tx.notification.create({ data: { ...noticeData(own, "SELLER"), id: arrivingId } }));
    let receipt;
    try {
      receipt = await post(own, "/notifications/read-all", { context: "SELLER" }, key).expect(200);
      assert.equal(receipt.body.data.markedCount, 23);
    } finally { held.release(); await held.done; }
    const late = await notice(own, "SELLER");
    const replay = await post(own, "/notifications/read-all", { context: "SELLER" }, key).expect(200);
    assert.deepEqual(replay.body.data, receipt.body.data);
    await post(own, "/notifications/read-all", { context: "ALL" }, key).expect(409);
    for (const id of [arrivingId, late.id, buyer.id, system.id, admin.id, foreign.id])
      assert.equal((await db.notification.findUniqueOrThrow({ where: { id } })).readAt, null);
    const all = await post(own, "/notifications/read-all", { context: "ALL" }, randomUUID()).expect(200);
    assert.equal(all.body.data.markedCount, 4);
    assert.equal((await get(own, "/notifications/unread-count").expect(200)).body.data.total, 0);
    assert.equal((await db.notification.findUniqueOrThrow({ where: { id: admin.id } })).readAt, null);
  });

  test("BLOCKED identity keeps its own history/read/preferences; admin surface requires current ACTIVE ADMIN", async () => {
    const blocked = await actor(), admin = await actor("ADMIN"), secondAdmin = await actor("ADMIN");
    const own = await notice(blocked), privateAdmin = await notice(admin, "ADMIN"); await notice(admin, "BUYER"); await notice(secondAdmin, "ADMIN");
    await db.user.update({ where: { id: blocked.id }, data: { status: "BLOCKED" } });
    await get(blocked).expect(200); await post(blocked, `/notifications/${own.id}/read`).expect(200);
    await patch(blocked, { expectedVersion: 0, ...flags }).expect(200);
    await get(blocked, "/admin/notifications").expect(403);
    const listing = await get(admin, "/admin/notifications").expect(200);
    assert.deepEqual(listing.body.data.items.map((item: { id: string }) => item.id), [privateAdmin.id]);
    assert.deepEqual((await get(admin, "/admin/notifications/unread-count").expect(200)).body.data,
      { total: 1, contexts: { BUYER: 0, SELLER: 0, SYSTEM: 0, ADMIN: 1 } });
    await get(admin, "/admin/notifications?context=ADMIN").expect(400);
    await post(secondAdmin, `/admin/notifications/${privateAdmin.id}/read`).expect(404);
    const key = randomUUID();
    const receipt = await post(admin, "/admin/notifications/read-all", {}, key).expect(200);
    assert.equal(receipt.body.data.context, "ADMIN");
    assert.equal(receipt.body.data.markedCount, 1);
    await db.user.update({ where: { id: admin.id }, data: { status: "BLOCKED" } });
    await get(admin, "/admin/notifications").expect(403);
    await post(admin, "/admin/notifications/read-all", {}, key).expect(403);
    assert.equal((await get(admin).expect(200)).body.data.total, 1);
  });

  test("late authorization rejects session revoke and administrator demotion while a mutation waits", async () => {
    const own = await actor(), row = await notice(own);
    const held = await holdFulfillmentLock(db, tx => tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${own.id}::uuid FOR UPDATE`,
      tx => tx.authSession.update({ where: { id: own.sessionId }, data: { revokedAt: new Date() } }));
    const pending = post(own, `/notifications/${row.id}/read`).then(response => response);
    try { await waitForFulfillmentBlock(db, held.pid); } finally { held.release(); await held.done; }
    assert.equal((await pending).status, 401);
    assert.equal((await db.notification.findUniqueOrThrow({ where: { id: row.id } })).readAt, null);
    const admin = await actor("ADMIN"), adminRow = await notice(admin, "ADMIN");
    const adminHeld = await holdFulfillmentLock(db, tx => tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${admin.id}::uuid FOR UPDATE`,
      tx => tx.user.update({ where: { id: admin.id }, data: { role: "USER" } }));
    const adminPending = post(admin, `/admin/notifications/${adminRow.id}/read`).then(response => response);
    try { await waitForFulfillmentBlock(db, adminHeld.pid); } finally { adminHeld.release(); await adminHeld.done; }
    assert.equal((await adminPending).status, 403);
    assert.equal((await db.notification.findUniqueOrThrow({ where: { id: adminRow.id } })).readAt, null);
  });

  test("missing preferences are read-only defaults, atomic creation, optimistic versions, replay and overflow", async () => {
    const own = await actor();
    const defaults: NotificationPreferences = (await get(own, "/notification-preferences").expect(200)).body.data;
    assert.deepEqual(defaults, { version: 0, emailOrderUpdates: true, emailDisputeReturnUpdates: true, emailStoreModeration: true,
      emailReviewUpdates: true, emailLowStock: true, marketingEmail: false, inAppAlwaysEnabled: true, emailDeliveryEnabled: false });
    assert.equal(await db.notificationPreference.count({ where: { userId: own.id } }), 0);
    const key = randomUUID(), command = { expectedVersion: 0, ...flags };
    const first = await patch(own, command, key).expect(200);
    assert.equal(first.body.data.version, 1);
    assert.deepEqual((await patch(own, command, key).expect(200)).body.data, first.body.data);
    await patch(own, { ...command, marketingEmail: true }, key).expect(409);
    await patch(own, command).expect(409);
    const noChange = await patch(own, { ...flags, expectedVersion: 1 }).expect(200);
    assert.equal(noChange.body.data.version, 1);
    const concurrent = await Promise.all([
      patch(own, { ...flags, expectedVersion: 1, emailLowStock: true }),
      patch(own, { ...flags, expectedVersion: 1, emailReviewUpdates: true }),
    ]);
    assert.deepEqual(concurrent.map(res => res.status).sort(), [200, 409]);
    await assert.rejects(db.notificationPreference.update({ where: { userId: own.id }, data: { version: -1 } }));
    await db.notificationPreference.update({ where: { userId: own.id }, data: { version: 2147483647 } });
    await patch(own, { ...flags, expectedVersion: 2147483647, marketingEmail: true }).expect(409);
    await notice(own); // IN_APP remains enabled independently of every email flag.
    assert.equal((await get(own).expect(200)).body.data.total, 1);
    const missing = await actor();
    const commands = await Promise.all([patch(missing, command), patch(missing, { ...command, emailLowStock: true })]);
    assert.deepEqual(commands.map(res => res.status).sort(), [200, 409]);
    assert.equal(await db.notificationPreference.count({ where: { userId: missing.id } }), 1);
  });

  test("rollback never exposes an uncommitted notice and committed rows survive a new application instance", async () => {
    const own = await actor();
    await assert.rejects(db.$transaction(async tx => { await tx.notification.create({ data: noticeData(own) }); throw new Error("rollback fixture"); }));
    assert.equal((await get(own).expect(200)).body.data.total, 0);
    const committed = await notice(own);
    const restarted = createApp({ credentialLimit: 1000, mailer: async () => {} });
    assert.equal((await get(own, "/notifications", restarted).expect(200)).body.data.items[0].id, committed.id);
    assert.equal(await db.notification.count({ where: { recipientUserId: own.id } }), 1);
  });
});
