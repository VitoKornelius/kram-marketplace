import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { Client } from "pg";
import request from "supertest";
import type { AdminDashboardDTO, ShippedAttentionListDTO } from "@marketplace/shared";
import type { Prisma } from "../src/generated/prisma/client.js";
import { poolForTests } from "./helpers/db-fixtures.js";
import { seedFulfillment, fulfillmentEffects } from "./helpers/fulfillment-fixtures.js";
import { deactivateFixtureCategories } from "./helpers/fixture-cleanup.js";

const testDatabase = process.env.DATABASE_TEST_URL;
if (testDatabase) assert.match(new URL(testDatabase).pathname, /(?:^|[_/-])test(?:ing)?(?:$|[_-])/i);
process.env.DATABASE_URL = testDatabase ?? "postgresql://test:test@127.0.0.1:1/admin_attention_settings_test";
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "attention-settings-fixture-only-secret-".repeat(4);
process.env.APP_ORIGIN = "http://localhost:8088";
process.env.LOG_LEVEL = "silent";
const { createApp } = await import("../src/app.js");
const { db } = await import("../src/db.js");
const { signAccess } = await import("../src/auth/crypto.js");
const { readShippedAttentionDays } = await import("../src/platform-settings/reads.js");
const { readShippedAttention, readShippedAttentionCount } = await import("../src/fulfillment/reads.js");
const app = createApp({ credentialLimit: 1000, mailer: async () => {} }), pool = poolForTests();
const users = new Set<string>(), categories = new Set<string>();
let serial: Client | undefined;
let original: { id: string; value: Prisma.JsonValue; version: number; updatedByAdminId: string; createdAt: Date; updatedAt: Date } | null = null;
let captured = false, admin: { id: string; bearer: string };
function get(path: string) { return request(app).get(`/api/v1${path}`).set("Authorization", admin.bearer); }
async function setDays(value: Prisma.InputJsonValue) {
  await db.platformSetting.upsert({ where: { key: "shippedAttentionDays" },
    create: { key: "shippedAttentionDays", value, updatedByAdminId: admin.id },
    update: { value, version: { increment: 1 }, updatedByAdminId: admin.id } });
}
async function fixture(shippedAt: Date) {
  const f = await seedFulfillment(pool!, { stage: "SHIPPED", shippedAt });
  users.add(f.buyerId);
  for (const order of f.orders) { users.add(order.userId); categories.add(order.categoryId); }
  return f;
}
async function attentionItems() {
  const first = (await get("/admin/orders/shipped-attention?pageSize=100").expect(200)).body.data as ShippedAttentionListDTO;
  const items = [...first.items];
  for (let page = 2; page <= Math.ceil(first.total / 100); page++) {
    const next = (await get(`/admin/orders/shipped-attention?pageSize=100&page=${page}`).expect(200)).body.data as ShippedAttentionListDTO;
    items.push(...next.items);
  }
  return { ...first, items };
}

describe("shipped attention stored setting contract", () => {
  test("one same-transaction lookup defaults only when absent and rejects malformed saved values", async () => {
    let lookups = 0;
    const tx = (value: unknown, absent = false) => ({ platformSetting: { findUnique: async () => { lookups++; return absent ? null : { value }; } } } as unknown as Pick<Prisma.TransactionClient, "platformSetting">);
    assert.equal(await readShippedAttentionDays(tx(null, true)), 14); assert.equal(lookups, 1);
    for (const value of [1, 7, 14, 90]) {
      const before = lookups; assert.equal(await readShippedAttentionDays(tx(value)), value); assert.equal(lookups, before + 1);
    }
    for (const value of [0, 91, -1, 1.5, "14", true, null, {}, [14]])
      await assert.rejects(readShippedAttentionDays(tx(value)), { status: 503, code: "PLATFORM_SETTING_INVALID" });
  });
});

describe("attention setting and dashboard share elapsed deadline semantics", { skip: !testDatabase, concurrency: false }, () => {
  before(async () => {
    serial = new Client({ connectionString: testDatabase }); await serial.connect();
    await serial.query("SELECT pg_advisory_lock(42010, 1)");
    original = await db.platformSetting.findUnique({ where: { key: "shippedAttentionDays" } }); captured = true;
    const user = await db.user.create({ data: { email: `attention-admin-${randomUUID()}@example.invalid`, role: "ADMIN",
      firstName: "Attention", lastName: "Fixture", passwordHash: "unused-attention-fixture" } }); users.add(user.id);
    const session = await db.authSession.create({ data: { userId: user.id, refreshTokenHash: randomUUID() + randomUUID(),
      expiresAt: new Date(Date.now() + 3_600_000) } });
    admin = { id: user.id, bearer: `Bearer ${await signAccess(user.id, session.id)}` };
  });
  test("default14 and edited thresholds affect existing shipments and never settle funds", async () => {
    await db.platformSetting.deleteMany({ where: { key: "shippedAttentionDays" } });
    assert.equal((await get("/admin/orders/shipped-attention").expect(200)).body.data.thresholdDays, 14);
    const f = await fixture(new Date(Date.now() - 3 * 24 * 60 * 60 * 1000)), id = f.orders[0]!.orderId;
    const before = await fulfillmentEffects(db, f);
    await setDays(2);
    const shorter = await attentionItems(), item = shorter.items.find(row => row.storeOrderId === id);
    assert.ok(item); assert.equal(shorter.thresholdDays, 2);
    assert.equal(new Date(item.attentionAfter).getTime() - new Date(item.shippedAt).getTime(), 2 * 24 * 60 * 60 * 1000);
    const dashboard = (await get("/admin/dashboard").expect(200)).body.data as AdminDashboardDTO;
    assert.equal(dashboard.shippedAttentionThresholdDays, 2); assert.equal(dashboard.asOf, dashboard.finance.asOf);
    assert.equal(dashboard.actions.find(action => action.key === "SHIPPED_ATTENTION")!.count, shorter.total);
    await setDays(4);
    const longer = await attentionItems(); assert.equal(longer.thresholdDays, 4);
    assert.equal(longer.items.some(row => row.storeOrderId === id), false);
    const updatedDashboard = (await get("/admin/dashboard").expect(200)).body.data as AdminDashboardDTO;
    assert.equal(updatedDashboard.shippedAttentionThresholdDays, 4);
    assert.equal(updatedDashboard.actions.find(action => action.key === "SHIPPED_ATTENTION")!.count, longer.total);
    assert.deepEqual(await fulfillmentEffects(db, f), before);
    for (const key of ["buyerId", "passwordHash", "recipientEmail", "recipientPhone", "metadata", "delivery"])
      assert.equal(JSON.stringify(item).includes(`"${key}"`), false, key);
  });
  test("the actual queue reader excludes exactly N*24h and includes +1ms across DST", async () => {
    const days = 7, shippedAt = new Date("2026-10-24T12:00:00.000Z"), deadline = new Date(shippedAt.getTime() + days * 86_400_000);
    const f = await fixture(shippedAt), id = f.orders[0]!.orderId;
    await setDays(days);
    await db.$transaction(async tx => {
      await tx.$executeRaw`SET TRANSACTION READ ONLY`;
      await tx.$executeRaw`SET LOCAL TIME ZONE 'Europe/Kyiv'`;
      const configured = await readShippedAttentionDays(tx);
      const before = await readShippedAttention(tx, { page: 1, pageSize: 100 }, new Date(deadline.getTime() - 1), configured);
      const exactly = await readShippedAttention(tx, { page: 1, pageSize: 100 }, deadline, configured);
      const after = await readShippedAttention(tx, { page: 1, pageSize: 100 }, new Date(deadline.getTime() + 1), configured);
      // Paid historical fixtures remain visible to this global queue on repeated runs.
      // The current order must cross at +1ms; other orders can share its exact deadline.
      assert.equal(exactly.total, before.total); assert.ok(after.total > exactly.total);
      assert.equal(before.items.some(row => row.storeOrderId === id), false);
      assert.equal(exactly.items.some(row => row.storeOrderId === id), false);
      assert.equal(after.total, await readShippedAttentionCount(tx, new Date(deadline.getTime() + 1), configured));
      const items = [...after.items];
      for (let page = 2; page <= Math.ceil(after.total / 100); page++)
        items.push(...(await readShippedAttention(tx, { page, pageSize: 100 }, new Date(deadline.getTime() + 1), configured)).items);
      const item = items.find(row => row.storeOrderId === id); assert.ok(item);
      assert.equal(item.shippedAt, shippedAt.toISOString());
      assert.equal(item.attentionAfter, deadline.toISOString()); assert.equal(after.asOf, new Date(deadline.getTime() + 1).toISOString());
      assert.equal(after.thresholdDays, days);
      assert.equal(items.length, after.total);
      for (let index = 1; index < items.length; index++) {
        const prev = items[index - 1]!, next = items[index]!;
        assert.ok(prev.shippedAt < next.shippedAt || (prev.shippedAt === next.shippedAt && prev.storeOrderId < next.storeOrderId));
      }
    }, { isolationLevel: "RepeatableRead", timeout: 10000 });
  });
  test("invalid persisted values produce safe 503 for queue and dashboard, not false empty success", async () => {
    for (const value of [0, 91, "14", { secret: "must-not-leak" }]) {
      await setDays(value);
      for (const path of ["/admin/orders/shipped-attention", "/admin/dashboard"]) {
        const response = await get(path).expect(503);
        assert.equal(response.body.error.code, "PLATFORM_SETTING_INVALID"); assert.ok(response.body.error.requestId);
        assert.equal(response.headers["cache-control"], "no-store");
        assert.equal(JSON.stringify(response.body).includes("must-not-leak"), false);
        assert.equal(response.body.data, undefined);
      }
    }
    await setDays(14);
    await get("/admin/orders/shipped-attention?thresholdDays=1").expect(400);
    await get("/admin/orders/shipped-attention?page=1&page=2").expect(400);
    await get("/admin/orders/shipped-attention").send({ thresholdDays: 1 }).expect(400);
  });
});

after(async () => {
  try {
    if (testDatabase) {
      if (captured) {
        if (original) await serial!.query(`INSERT INTO "PlatformSetting" ("id", "key", "value", "version", "updatedByAdminId", "createdAt", "updatedAt")
          VALUES ($1, 'shippedAttentionDays', $2::jsonb, $3, $4, $5, $6) ON CONFLICT ("key") DO UPDATE
          SET "id" = EXCLUDED."id", "value" = EXCLUDED."value", "version" = EXCLUDED."version",
            "updatedByAdminId" = EXCLUDED."updatedByAdminId", "createdAt" = EXCLUDED."createdAt", "updatedAt" = EXCLUDED."updatedAt"`,
          [original.id, JSON.stringify(original.value), original.version, original.updatedByAdminId, original.createdAt, original.updatedAt]);
        else await db.platformSetting.deleteMany({ where: { key: "shippedAttentionDays" } });
      }
      await deactivateFixtureCategories(db, [...categories]);
      await db.authSession.updateMany({ where: { userId: { in: [...users] } }, data: { revokedAt: new Date() } });
      await db.user.updateMany({ where: { id: { in: [...users] } }, data: { status: "BLOCKED", blockedAt: new Date(), blockedReason: "Completed attention fixture" } });
    }
  } finally {
    if (serial) { await serial.query("SELECT pg_advisory_unlock(42010, 1)"); await serial.end(); }
    await pool?.end(); await db.$disconnect();
  }
});
