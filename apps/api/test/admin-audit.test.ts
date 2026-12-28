import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import request from "supertest";
import { resolutionFixtures } from "./helpers/resolution-fixtures.js";
const database = process.env.DATABASE_TEST_URL;
if (database) assert.match(new URL(database).pathname, /(?:^|[_/-])test(?:ing)?(?:$|[_-])/i);
process.env.DATABASE_URL = database ?? "postgresql://test:test@127.0.0.1:1/admin_audit_test";
process.env.NODE_ENV = "test"; process.env.JWT_SECRET = "admin-audit-tests-".repeat(8);
process.env.APP_ORIGIN = "http://localhost:8088"; process.env.LOG_LEVEL = "silent";
const { createApp } = await import("../src/app.js"), { db } = await import("../src/db.js"), { signAccess } = await import("../src/auth/crypto.js");
const { projectAuditChange } = await import("../src/admin-audit/projection.js"), { listInput } = await import("../src/admin-audit/validation.js");
const app = createApp({ credentialLimit: 1000, mailer: async () => {} });
const f = resolutionFixtures(db, app, signAccess, process.env.DATABASE_URL);

test("audit explicitly projects legacy status/version and suppresses unknown schemas and metadata", () => {
  const secret = "private@example.invalid token password address storage://evidence";
  const metadata = { before: { status: "ACTIVE", version: 2, email: secret, passwordHash: secret, description: secret, images: [{ url: secret }] },
    after: { status: "BLOCKED", version: 3, phone: secret, contact: secret }, transitionId: randomUUID(), secret };
  const change = projectAuditChange("STORE_BLOCK", "STORE", metadata);
  assert.deepEqual(change.before, { status: "ACTIVE", version: 2 }); assert.deepEqual(change.after, { status: "BLOCKED", version: 3 });
  assert.equal(JSON.stringify(change).includes(secret), false); assert.equal(change.references.transitionId, metadata.transitionId);
  for (const [action, entity, value] of [["UNKNOWN_ACTION", "STORE", metadata], ["STORE_BLOCK", "USER", metadata],
    ["STORE_BLOCK", "STORE", { ...metadata, schemaVersion: 2 }], ["STORE_BLOCK", "STORE", [metadata]],
    ["STORE_BLOCK", "STORE", { before: { status: secret, version: secret }, after: {} }],
    ["USER_BLOCKED", "USER", { schemaVersion: 1, before: { status: "ACTIVE" }, after: { status: "BLOCKED", version: 1 } }]] as const)
    assert.deepEqual(projectAuditChange(action, entity, value), { available: false, before: null, after: null, references: {} });
});
test("settings projection is key typed; report outcome and sanctioned audit linkage are safe", () => {
  const settings = { schemaVersion: 1, key: "supportEmail", before: { value: null, version: null }, after: { value: "help@example.com", version: 1 } };
  assert.equal(projectAuditChange("PLATFORM_SETTING_UPDATED", "PLATFORM_SETTING", settings).after?.value, "help@example.com");
  for (const metadata of [{ ...settings, key: "JWT_SECRET" }, { ...settings, key: "commissionRateBps" },
    { ...settings, after: { value: { secret: "never" }, version: 1 } }])
    assert.equal(projectAuditChange("PLATFORM_SETTING_UPDATED", "PLATFORM_SETTING", metadata).available, false);
  const targetAuditId = randomUUID();
  const report = projectAuditChange("REPORT_RESOLVED", "MODERATION_REPORT", { schemaVersion: 1, targetAuditId,
    before: { status: "OPEN", version: 0, description: "private" }, after: { status: "RESOLVED", version: 1, resolutionAction: "REVIEW_HIDDEN", email: "private" } });
  assert.equal(report.after?.resolutionAction, "REVIEW_HIDDEN"); assert.equal(report.references.targetAuditId, targetAuditId);
  assert.equal(JSON.stringify(report).includes("private"), false);
});
test("audit filters use paired strict real UTC instants and bounded exact tokens", () => {
  for (const query of [{ from: "2026-10-24T00:00:00Z" }, { from: "2026-02-30T00:00:00Z", to: "2026-03-01T00:00:00Z" },
    { from: "2026-10-24T00:00:00+00:00", to: "2026-10-25T00:00:00Z" }, { from: "2026-10-25T00:00:00Z", to: "2026-10-24T00:00:00Z" },
    { action: ["USER_BLOCKED", "USER_UNBLOCKED"] }, { page: "1e2" }, { action: "USER_%" }, { raw: "true" }]) assert.equal(listInput.safeParse(query).success, false);
  assert.equal(listInput.safeParse({ from: "2026-10-24T00:00:00Z", to: "2026-10-24T00:00:00.001Z" }).success, true);
});
describe("read-only audit API", { skip: !database }, () => {
  before(f.setup); after(async () => { await f.retire(); await db.$disconnect(); });
  test("private rows stay protected; stable pagination and half-open dates return explicit safe DTOs", async () => {
    const admin = await f.actor("ADMIN"), user = await f.actor(), instant = new Date("2026-01-12T13:14:15.000Z"), requestId = randomUUID();
    const ids = [randomUUID(), randomUUID()].sort().reverse();
    for (const id of ids) await db.adminAuditLog.create({ data: { id, adminId: admin.id, action: "USER_BLOCKED", entityType: "USER", entityId: user.id,
      requestId, reason: "<script>Plain reason</script>", createdAt: instant,
      metadata: { schemaVersion: 1, passwordHash: "SECRET", before: { status: "ACTIVE", version: 0, email: "SECRET" }, after: { status: "BLOCKED", version: 1, accessToken: "SECRET" } } } });
    await request(app).get("/api/v1/admin/audit-log").expect(401); await f.get(`/admin/audit-log/${ids[0]}`, user).expect(403);
    const filter = `adminId=${admin.id}&requestId=${requestId}&action=USER_BLOCKED&entityType=USER&entityId=${user.id}`;
    const first = (await f.get(`/admin/audit-log?${filter}&pageSize=1`, admin).expect("Cache-Control", "no-store").expect(200)).body.data;
    const second = (await f.get(`/admin/audit-log?${filter}&pageSize=1&page=2`, admin).expect(200)).body.data;
    assert.equal(first.items[0].id, ids[0]); assert.equal(second.items[0].id, ids[1]); assert.equal(first.total, 2); assert.ok(first.asOf);
    const detail = (await f.get(`/admin/audit-log/${ids[0]}`, admin).expect(200)).body.data;
    assert.equal(detail.reason, "<script>Plain reason</script>"); assert.equal(detail.author.id, admin.id);
    assert.equal(JSON.stringify(detail).includes("SECRET"), false); assert.equal(Object.hasOwn(detail, "metadata"), false);
    const empty = (await f.get(`/admin/audit-log?${filter}&from=2026-01-12T13:14:14.000Z&to=2026-01-12T13:14:15.000Z`, admin).expect(200)).body.data;
    assert.equal(empty.total, 0);
    assert.equal((await f.get(`/admin/audit-log?${filter}&from=2026-01-12T13:14:15Z&to=2026-01-12T13:14:15.001Z`, admin).expect(200)).body.data.total, 2);
    await f.get(`/admin/audit-log/${ids[0]}?raw=true`, admin).expect(400);
    await request(app).patch(`/api/v1/admin/audit-log/${ids[0]}`).set("Authorization", admin.bearer).send({ reason: "changed" }).expect(404);
    await db.user.update({ where: { id: admin.id }, data: { status: "BLOCKED", blockedAt: new Date(), blockedReason: "Fixture" } });
    await f.get(`/admin/audit-log/${ids[0]}`, admin).expect(403);
  });
  test("unknown persisted action keeps base record but no metadata details", async () => {
    const admin = await f.actor("ADMIN");
    const row = await db.adminAuditLog.create({ data: { adminId: admin.id, action: "FUTURE_ACTION", entityType: "USER", entityId: admin.id,
      reason: "Unknown history", requestId: randomUUID(), metadata: { before: { status: "ACTIVE" }, passwordHash: "DO_NOT_EXPOSE" } } });
    const detail = (await f.get(`/admin/audit-log/${row.id}`, admin).expect(200)).body.data;
    assert.equal(detail.action, "FUTURE_ACTION"); assert.equal(detail.change.available, false);
    assert.equal(JSON.stringify(detail).includes("DO_NOT_EXPOSE"), false);
  });
});
