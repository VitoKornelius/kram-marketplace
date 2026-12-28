import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import request from "supertest";
import { errorCode, resolutionDelivery, resolutionFixtures, type ResolutionActor } from "./helpers/resolution-fixtures.js";
const database = process.env.DATABASE_TEST_URL;
if (database) assert.match(new URL(database).pathname, /(?:^|[_/-])test(?:ing)?(?:$|[_-])/i);
process.env.DATABASE_URL = database ?? "postgresql://test:test@127.0.0.1:1/platform_settings_test";
process.env.NODE_ENV = "test"; process.env.JWT_SECRET = "platform-settings-tests-".repeat(8);
process.env.APP_ORIGIN = "http://localhost:8088"; process.env.LOG_LEVEL = "silent";
const { createApp } = await import("../src/app.js"), { db } = await import("../src/db.js"), { signAccess } = await import("../src/auth/crypto.js");
const { Prisma } = await import("../src/generated/prisma/client.js");
const input = await import("../src/platform-settings/validation.js"), { readShippedAttentionDays } = await import("../src/platform-settings/reads.js");
const app = createApp({ credentialLimit: 1000, mailer: async () => {} });
const f = resolutionFixtures(db, app, signAccess, process.env.DATABASE_URL);
function put(key: string, actor: ResolutionActor, body: object, idempotencyKey = randomUUID()) {
  return request(app).put(`/api/v1/admin/settings/${key}`).set("Authorization", actor.bearer).set("Origin", process.env.APP_ORIGIN!)
    .set("Idempotency-Key", idempotencyKey).send(body);
}
test("six typed settings reject unknown keys and coercion and normalize names/contact", () => {
  for (const key of ["MAINTENANCE_MODE", "COMMISSION_RATE_BPS", "JWT_SECRET", "toString"]) assert.equal(input.settingKeyInput.safeParse(key).success, false);
  for (const value of ["500", -1, 10001, 0.5, null]) assert.equal(input.settingInput("commissionRateBps").safeParse({ value, expectedVersion: 1, reason: "x" }).success, false);
  for (const value of [0, 91, "14"]) assert.equal(input.valueInputs.shippedAttentionDays.safeParse(value).success, false);
  for (const value of [1023, 5242881, "5242880", 1.5, null]) assert.equal(input.valueInputs.chatImageMaxBytes.safeParse(value).success, false);
  for (const value of [1024, 5242880]) assert.equal(input.valueInputs.chatImageMaxBytes.safeParse(value).success, true);
  for (const value of ["true", "false", 0, 1, null, {}, []]) assert.equal(input.valueInputs.maintenanceMode.safeParse(value).success, false);
  for (const value of [true, false]) assert.equal(input.settingInput("maintenanceMode").safeParse({ value, expectedVersion: null, reason: "Пауза покупок" }).success, true);
  assert.equal(input.valueInputs.supportEmail.parse("  HELP@Example.COM  "), "help@example.com");
  assert.equal(input.valueInputs.marketplaceName.parse("  Крам  "), "Крам");
  for (const expectedVersion of [0, "1", -1]) assert.equal(input.settingInput("supportEmail").safeParse({ value: "a@example.com", expectedVersion, reason: "x" }).success, false);
  assert.equal(input.settingInput("marketplaceName").safeParse({ value: "Крам", expectedVersion: null, reason: "x", unknown: true }).success, false);
});
test("attention reader reads once from supplied snapshot, absent14, malformed controlled503", async () => {
  let calls = 0;
  const mock = (value: unknown) => ({ platformSetting: { findUnique: async () => { calls++; return value; } } }) as unknown as Parameters<typeof readShippedAttentionDays>[0];
  assert.equal(await readShippedAttentionDays(mock(null)), 14); assert.equal(calls, 1);
  assert.equal(await readShippedAttentionDays(mock({ value: 30 })), 30); assert.equal(calls, 2);
  for (const value of ["14", 0, 91, 1.5, null, { secret: "hidden" }])
    await assert.rejects(readShippedAttentionDays(mock({ value })), (error: unknown) => {
      assert.equal((error as { status: number }).status, 503); assert.equal((error as { code: string }).code, "PLATFORM_SETTING_INVALID"); return true;
    });
});
describe("operational settings", { skip: !database }, () => {
  const keys = ["marketplaceName", "supportEmail", "shippedAttentionDays", "chatImageMaxBytes", "maintenanceMode"];
  let originals: Awaited<ReturnType<typeof db.platformSetting.findMany>> = [];
  before(async () => { await f.setup(); originals = await db.platformSetting.findMany({ where: { key: { in: keys } } }); await db.platformSetting.deleteMany({ where: { key: { in: keys } } }); });
  after(async () => {
    try { await db.platformSetting.deleteMany({ where: { key: { in: keys } } });
      for (const row of originals) await db.platformSetting.create({ data: { ...row, value: row.value === null ? Prisma.JsonNull : row.value } });
    } finally { await f.retire(); await db.$disconnect(); }
  });
  test("absent defaults, key allowlist, repairable malformed descriptors and public safe projection", async () => {
    const admin = await f.actor("ADMIN"), user = await f.actor();
    await request(app).get("/api/v1/admin/settings").expect(401); await f.get("/admin/settings", user).expect(403);
    const publicInfo = (await request(app).get("/api/v1/platform-info").expect("Cache-Control", "no-store").expect(200)).body.data;
    assert.deepEqual(publicInfo, { marketplaceName: "Крам", supportEmail: null, maintenanceMode: false });
    const page = (await f.get("/admin/settings", admin).expect(200)).body.data;
    assert.equal(page.items.length, 6);
    const maintenance = page.items.find((row: { key: string }) => row.key === "maintenanceMode");
    assert.equal(maintenance.value, false); assert.equal(maintenance.version, null); assert.equal(maintenance.invalid, false);
    assert.equal(page.items.find((row: { key: string }) => row.key === "chatImageMaxBytes").value, 5242880);
    const absent = page.items.find((row: { key: string }) => row.key === "shippedAttentionDays");
    assert.equal(absent.value, 14); assert.equal(absent.version, null); assert.equal(absent.configured, false); assert.equal(absent.invalid, false);
    const bad = await db.platformSetting.create({ data: { key: "marketplaceName", value: { passwordHash: "DO_NOT_EXPOSE" }, version: 3, updatedByAdminId: admin.id } });
    const malformed = (await f.get("/admin/settings", admin).expect(200)).body.data.items.find((row: { key: string }) => row.key === "marketplaceName");
    assert.equal(malformed.value, null); assert.equal(malformed.version, 3); assert.equal(malformed.invalid, true); assert.equal(malformed.configured, false);
    assert.equal(JSON.stringify(malformed).includes("DO_NOT_EXPOSE"), false);
    errorCode(await request(app).get("/api/v1/platform-info").expect(503), "PLATFORM_SETTING_INVALID");
    await put("marketplaceName", admin, { value: "  Новий Крам  ", expectedVersion: 3, reason: "Виправлення" }).expect(200);
    assert.equal((await db.platformSetting.findUniqueOrThrow({ where: { id: bad.id } })).version, 4);
    await put("supportEmail", admin, { value: "SUPPORT@Example.COM", expectedVersion: null, reason: "Контакт" }).expect(200);
    assert.deepEqual((await request(app).get("/api/v1/platform-info").expect(200)).body.data, { marketplaceName: "Новий Крам", supportEmail: "support@example.com", maintenanceMode: false });
    for (const key of ["MAINTENANCE_MODE", "JWT_SECRET"]) await put(key, admin, { value: true, expectedVersion: null, reason: "x" }).expect(400);
    await f.get("/admin/settings?unknown=1", admin).expect(400);
  });
  test("absent-key race, CAS, no-op timestamp/audit and historical replay are exact", async () => {
    const admin = await f.actor("ADMIN"), other = await f.actor("ADMIN"), body = { value: 21, expectedVersion: null, reason: "Новий поріг" };
    const results = await Promise.all([put("shippedAttentionDays", admin, body), put("shippedAttentionDays", other, body)]);
    assert.deepEqual(results.map(row => row.status).sort(), [200, 409]); errorCode(results.find(row => row.status === 409)!, "VERSION_CONFLICT");
    const row = await db.platformSetting.findUniqueOrThrow({ where: { key: "shippedAttentionDays" } }), key = randomUUID();
    const noOp = await put("shippedAttentionDays", admin, { value: 21, expectedVersion: 1, reason: "Без змін" }, key).expect(200);
    assert.equal(noOp.body.data.changed, false);
    assert.deepEqual(await db.platformSetting.findUniqueOrThrow({ where: { id: row.id } }), row);
    assert.equal(await db.adminAuditLog.count({ where: { entityId: row.id } }), 1);
    await put("shippedAttentionDays", admin, { value: 22, expectedVersion: 1, reason: "Зміна" }).expect(200);
    assert.deepEqual((await put("shippedAttentionDays", admin, { value: 21, expectedVersion: 1, reason: "Без змін" }, key).expect(200)).body, noOp.body);
    await db.authSession.update({ where: { id: admin.sessionId }, data: { revokedAt: new Date() } });
    await put("shippedAttentionDays", admin, { value: 21, expectedVersion: 1, reason: "Без змін" }, key).expect(401);
  });
  test("commission change expires old quote, preserves pending checkout agreement and paid snapshots", async () => {
    const admin = await f.actor("ADMIN"), buyer = await f.actor(), seller = await f.shop(), item = await f.product(seller);
    const pending = await f.checkout(buyer, [{ product: item }], false);
    const pendingRow = await db.storeOrder.findUniqueOrThrow({ where: { id: pending.read.storeOrders[0]!.id } });
    const second = await f.actor(); await f.post("/cart/items", second, { productId: item.id, variantId: null, quantity: 1 }).expect(201);
    const cart = (await f.get("/cart", second).expect(200)).body.data;
    const quote = (await f.post("/checkout/preview", second, { expectedCartVersion: cart.version, delivery: resolutionDelivery }).expect(200)).body.data;
    const setting = await db.platformSetting.findUniqueOrThrow({ where: { key: "commissionRateBps" } });
    await put("commissionRateBps", admin, { value: 750, expectedVersion: setting.version, reason: "Нова комісія" }).expect(200);
    errorCode(await f.post("/checkouts", second, { quoteId: quote.quoteId, quoteToken: quote.quoteToken }).expect(409), "CHECKOUT_QUOTE_STALE");
    await f.post(`/payments/${pending.created.paymentId}/confirm-demo`, buyer, { outcome: "SUCCESS" }).expect(200);
    const paidRow = await db.storeOrder.findUniqueOrThrow({ where: { id: pendingRow.id } });
    assert.equal(paidRow.commissionRateBps, pendingRow.commissionRateBps); assert.equal(paidRow.platformFeeMinor, pendingRow.platformFeeMinor);
    assert.equal(paidRow.sellerAmountMinor, pendingRow.sellerAmountMinor);
    const paid = await f.businessState(pending.created.checkoutId), next = await db.platformSetting.findUniqueOrThrow({ where: { key: "commissionRateBps" } });
    await put("commissionRateBps", admin, { value: 1000, expectedVersion: next.version, reason: "Наступна ставка" }).expect(200);
    assert.equal(await f.businessState(pending.created.checkoutId), paid);
  });
});
