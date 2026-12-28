import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import sharp from "sharp";
import request from "supertest";
import { errorCode, resolutionFixtures, type ResolutionActor } from "./helpers/resolution-fixtures.js";
import { holdFulfillmentLock, waitForFulfillmentBlock } from "./helpers/fulfillment-fixtures.js";

const database = process.env.DATABASE_TEST_URL;
if (database) assert.match(decodeURIComponent(new URL(database).pathname), /(?:^|[_/-])test(?:ing)?(?:$|[_-])/i);
const uploads = await mkdtemp(join(tmpdir(), "marketplace-store-settings-"));
process.env.DATABASE_URL = database ?? "postgresql://test:test@127.0.0.1:1/store_settings_test";
process.env.UPLOAD_DIR = uploads; process.env.NODE_ENV = "test"; process.env.JWT_SECRET = "store-settings-integration-".repeat(6);
process.env.APP_ORIGIN = "http://localhost:8088"; process.env.LOG_LEVEL = "silent";
const { createApp } = await import("../src/app.js"), { db } = await import("../src/db.js"), { signAccess } = await import("../src/auth/crypto.js");
const { storeSettingsInput } = await import("../src/store-settings/validation.js");
const app = createApp({ credentialLimit: 1000, mailer: async () => {} });
const f = resolutionFixtures(db, app, signAccess, process.env.DATABASE_URL);
function patch(actor: ResolutionActor, body: object, key = randomUUID()) {
  return request(app).patch("/api/v1/seller/store/settings").set("Authorization", actor.bearer).set("Origin", process.env.APP_ORIGIN!)
    .set("Idempotency-Key", key).send(body);
}
async function media(store: Awaited<ReturnType<typeof f.shop>>, deleted = false) {
  const id = randomUUID(), createdAt = new Date();
  return db.storefrontMedia.create({ data: { id, storeId: store.store.id, ownerUserId: store.owner.id,
    storageKey: `${id}.webp`, mimeType: "image/webp", sizeBytes: 100, width: 10, height: 10,
    sha256: "0".repeat(64), createdAt, deletedAt: deleted ? createdAt : null } });
}

test("settings reuse normalized editable text without defaults and reject bypasses, URLs and invalid numbers", () => {
  assert.deepEqual(storeSettingsInput.parse({ expectedVersion: 1, name: "  Крамниця  " }), { expectedVersion: 1, name: "Крамниця" });
  assert.deepEqual(storeSettingsInput.parse({ expectedVersion: 1, slug: "  NEW-SHOP  " }), { expectedVersion: 1, slug: "new-shop" });
  for (const value of [0, 2147483647]) assert.equal(storeSettingsInput.safeParse({ expectedVersion: 1, lowStockThreshold: value }).success, true);
  for (const body of [
    { expectedVersion: 1 }, { expectedVersion: 0, name: "Shop" }, { expectedVersion: "1", name: "Shop" },
    { expectedVersion: 1, status: "ACTIVE" }, { expectedVersion: 1, ownerId: randomUUID() }, { expectedVersion: 1, version: 2 },
    { expectedVersion: 1, activePublishedDesignId: randomUUID() }, { expectedVersion: 1, logoUrl: "https://example.invalid/logo.png" },
    { expectedVersion: 1, logoMediaId: "javascript:alert(1)" }, { expectedVersion: 1, primaryCategoryId: "foreign" },
    ...[-1, 1.5, 2147483648, "5", null].map(lowStockThreshold => ({ expectedVersion: 1, lowStockThreshold })),
    ...["admin", "bad--slug", "a", "Mixed Spaces"].map(slug => ({ expectedVersion: 1, slug })),
  ]) assert.equal(storeSettingsInput.safeParse(body).success, false, JSON.stringify(body));
});

describe("owner settings for an ACTIVE store", { skip: !database, concurrency: false }, () => {
  before(f.setup);
  after(async () => { try { await f.retire(); } finally { await db.$disconnect(); } });

  test("current active ownership, strict read/write envelopes and origin are enforced", async () => {
    const own = await f.shop(), none = await f.actor();
    await request(app).get("/api/v1/seller/store/settings").expect(401);
    await f.get("/seller/store/settings", none).expect(404);
    const read = (await f.get("/seller/store/settings", own.owner).expect("Cache-Control", "no-store").expect(200)).body.data.store;
    assert.equal(read.id, own.store.id); assert.equal(read.lowStockThreshold, 5); assert.equal(read.status, "ACTIVE");
    assert.equal("ownerId" in read, false); assert.equal("reviewedByAdminId" in read, false);
    await f.get("/seller/store/settings?storeId=" + own.store.id, own.owner).expect(400);
    await patch(own.owner, { expectedVersion: 1, status: "ACTIVE" }).expect(400);
    await request(app).patch("/api/v1/seller/store/settings").set("Authorization", own.owner.bearer)
      .set("Idempotency-Key", randomUUID()).send({ expectedVersion: 1, name: "Changed" }).expect(403);
    for (const status of ["DRAFT", "PENDING_REVIEW", "REJECTED", "BLOCKED"] as const) {
      await db.store.update({ where: { id: own.store.id }, data: { status } });
      errorCode(await f.get("/seller/store/settings", own.owner).expect(403), "STORE_NOT_ACTIVE");
      errorCode(await patch(own.owner, { expectedVersion: 1, name: "Changed" }).expect(403), "STORE_NOT_ACTIVE");
    }
    await db.store.update({ where: { id: own.store.id }, data: { status: "ACTIVE" } });
    await db.user.update({ where: { id: own.owner.id }, data: { status: "BLOCKED", blockedReason: "Fixture" } });
    errorCode(await patch(own.owner, { expectedVersion: 1, name: "Changed" }).expect(403), "ACCOUNT_BLOCKED");
    assert.equal((await db.store.findUniqueOrThrow({ where: { id: own.store.id } })).name, own.store.name);
  });

  test("ordinary edits, exact no-op and historical replay preserve status history and paid snapshots", async () => {
    const own = await f.shop(), product = await f.product(own), buyer = await f.actor();
    const paid = await f.checkout(buyer, [{ product }]), frozen = await f.businessState(paid.created.checkoutId);
    const before = await db.store.findUniqueOrThrow({ where: { id: own.store.id } });
    const history = await db.storeStatusHistory.findMany({ where: { storeId: own.store.id } });
    const key = randomUUID(), body = { expectedVersion: before.version, name: "  Нова назва  ", slug: `settings-${randomUUID()}`,
      shortDescription: "  Короткий опис  ", description: "  Детальний опис\nДругий абзац.  ", primaryCategoryId: own.category.id, lowStockThreshold: 17 };
    const edited = await patch(own.owner, body, key).expect(200), result = edited.body.data;
    assert.equal(result.changed, true); assert.equal(result.store.version, before.version + 1); assert.equal(result.store.name, "Нова назва");
    assert.equal(result.store.description, "Детальний опис\nДругий абзац."); assert.equal(result.store.primaryCategoryId, own.category.id);
    const afterEdit = await db.store.findUniqueOrThrow({ where: { id: own.store.id } });
    for (const field of ["status", "ownerId", "submittedAt", "reviewedAt", "reviewedByAdminId", "blockedAt", "moderationReason", "activePublishedDesignId"] as const)
      assert.deepEqual(afterEdit[field], before[field]);
    const noOp = (await patch(own.owner, { expectedVersion: result.store.version, name: result.store.name }).expect(200)).body.data;
    assert.equal(noOp.changed, false); assert.equal(noOp.store.version, result.store.version);
    assert.deepEqual(await db.store.findUniqueOrThrow({ where: { id: own.store.id } }), afterEdit);
    await patch(own.owner, { expectedVersion: result.store.version, description: null }).expect(200);
    assert.deepEqual((await patch(own.owner, body, key).expect(200)).body, edited.body);
    errorCode(await patch(own.owner, { ...body, name: "Інший намір" }, key).expect(409), "IDEMPOTENCY_CONFLICT");
    assert.deepEqual(await db.storeStatusHistory.findMany({ where: { storeId: own.store.id } }), history);
    assert.equal(await f.businessState(paid.created.checkoutId), frozen);
    await db.store.update({ where: { id: own.store.id }, data: { status: "BLOCKED" } });
    errorCode(await patch(own.owner, body, key).expect(403), "STORE_NOT_ACTIVE");
    await db.store.update({ where: { id: own.store.id }, data: { status: "ACTIVE" } });
    await db.authSession.update({ where: { id: own.owner.sessionId }, data: { revokedAt: new Date() } });
    await patch(own.owner, body, key).expect(401);
  });

  test("concurrent CAS updates have one winner and duplicate-slug refusal remains replayable", async () => {
    const own = await f.shop(), other = await f.shop();
    const responses = await Promise.all([patch(own.owner, { expectedVersion: 1, name: "Перша" }), patch(own.owner, { expectedVersion: 1, name: "Друга" })]);
    assert.deepEqual(responses.map(response => response.status).sort(), [200, 409]);
    errorCode(responses.find(response => response.status === 409)!, "VERSION_CONFLICT");
    const key = randomUUID(), body = { expectedVersion: 2, slug: other.store.slug };
    const collision = await patch(own.owner, body, key).expect(409); errorCode(collision, "SLUG_ALREADY_EXISTS");
    const claim = await db.idempotencyRecord.findFirstOrThrow({ where: { actorUserId: own.owner.id, scope: "STORE_SETTINGS_UPDATE", key } });
    assert.equal(claim.status, "FAILED"); assert.equal(claim.errorCode, "SLUG_ALREADY_EXISTS");
    await patch(other.owner, { expectedVersion: 1, slug: `released-${randomUUID()}` }).expect(200);
    assert.deepEqual((await patch(own.owner, body, key).expect(409)).body, collision.body);
    await patch(own.owner, body).expect(200);
    assert.equal((await db.store.findUniqueOrThrow({ where: { id: own.store.id } })).slug, other.store.slug);
    const a = await f.shop(), b = await f.shop(), slug = `race-${randomUUID()}`;
    const competing = await Promise.all([patch(a.owner, { expectedVersion: 1, slug }), patch(b.owner, { expectedVersion: 1, slug })]);
    assert.deepEqual(competing.map(response => response.status).sort(), [200, 409]);
    errorCode(competing.find(response => response.status === 409)!, "SLUG_ALREADY_EXISTS");
    assert.equal(await db.store.count({ where: { slug } }), 1);
  });

  test("primary category must exist and have active ancestors", async () => {
    const own = await f.shop(), parent = await f.shop(), child = await f.shop();
    await db.category.update({ where: { id: child.category.id }, data: { parentId: parent.category.id } });
    await db.category.update({ where: { id: parent.category.id }, data: { status: "INACTIVE" } });
    for (const primaryCategoryId of [randomUUID(), parent.category.id, child.category.id])
      errorCode(await patch(own.owner, { expectedVersion: 1, primaryCategoryId }).expect(400), "CATEGORY_UNAVAILABLE");
    await patch(own.owner, { expectedVersion: 1, primaryCategoryId: own.category.id }).expect(200);
    await patch(own.owner, { expectedVersion: 2, primaryCategoryId: null }).expect(200);
    assert.equal((await db.store.findUniqueOrThrow({ where: { id: own.store.id } })).primaryCategoryId, null);
  });

  test("logo assignment accepts only an owned live asset and safe canonical URLs are exposed", async () => {
    const own = await f.shop(), foreign = await f.shop(), asset = await media(own), dead = await media(own, true), foreignAsset = await media(foreign);
    const before = await db.store.findUniqueOrThrow({ where: { id: own.store.id } });
    for (const logoMediaId of [randomUUID(), dead.id, foreignAsset.id]) await patch(own.owner, { expectedVersion: 1, logoMediaId }).expect(404);
    await patch(own.owner, { expectedVersion: 1, logoUrl: "https://example.invalid/private" }).expect(400);
    assert.deepEqual(await db.store.findUniqueOrThrow({ where: { id: own.store.id } }), before);
    const result = (await patch(own.owner, { expectedVersion: 1, logoMediaId: asset.id.toUpperCase() }).expect(200)).body.data.store;
    assert.equal(result.logoMediaId, asset.id); assert.equal(result.logoUrl, `/api/v1/store-media/${asset.id}`);
    assert.equal((await db.store.findUniqueOrThrow({ where: { id: own.store.id } })).logoUrl, result.logoUrl);
    await patch(own.owner, { expectedVersion: 2, logoMediaId: null }).expect(200);
    await db.store.update({ where: { id: own.store.id }, data: { logoUrl: "https://example.invalid/raw-private-legacy" } });
    const safe = (await f.get("/seller/store/settings", own.owner).expect(200)).body.data.store;
    assert.equal(safe.logoMediaId, null); assert.equal(safe.logoUrl, null);
  });

  test("uploaded current logo is publicly readable, removal and store blocking revoke that reference", async () => {
    const own = await f.shop();
    const png = await sharp({ create: { width: 16, height: 16, channels: 3, background: "#357456" } }).png().toBuffer();
    const uploaded = (await request(app).post("/api/v1/seller/store/uploads").set("Authorization", own.owner.bearer)
      .set("Origin", process.env.APP_ORIGIN!).set("Idempotency-Key", randomUUID()).set("Content-Type", "image/png").send(png).expect(201)).body.data.upload;
    const path = `/api/v1/store-media/${uploaded.id}`;
    await request(app).get(path).expect(404);
    await patch(own.owner, { expectedVersion: 1, logoMediaId: uploaded.id }).expect(200);
    await request(app).get(path).expect("Content-Type", /image\/webp/).expect(200);
    await patch(own.owner, { expectedVersion: 2, logoMediaId: null }).expect(200);
    await request(app).get(path).expect(404);
    await patch(own.owner, { expectedVersion: 3, logoMediaId: uploaded.id }).expect(200);
    await db.store.update({ where: { id: own.store.id }, data: { status: "BLOCKED" } });
    await request(app).get(path).expect(404);
  });

  test("low stock threshold changes the inventory projection and subsequent notification crossing", async () => {
    const own = await f.shop(), product = await f.product(own);
    assert.equal((await f.get("/seller/inventory?stockState=LOW", own.owner).expect(200)).body.data.items.length, 0);
    await patch(own.owner, { expectedVersion: 1, lowStockThreshold: 20 }).expect(200);
    assert.equal((await f.get("/seller/inventory?stockState=LOW", own.owner).expect(200)).body.data.items.length, 1);
    assert.equal(await db.notification.count({ where: { recipientUserId: own.owner.id, type: "LOW_STOCK" } }), 0);
    await patch(own.owner, { expectedVersion: 2, lowStockThreshold: 19 }).expect(200);
    await f.post("/seller/inventory/adjustments", own.owner, { productId: product.id, expectedVersion: product.version,
      quantityDelta: -1, reason: "Перевірка нового порога" }).expect(200);
    const low = (await f.get("/seller/inventory?stockState=LOW", own.owner).expect(200)).body.data.items;
    assert.equal(low.length, 1); assert.equal(low[0].lowStockThreshold, 19);
    assert.equal(await db.notification.count({ where: { recipientUserId: own.owner.id, type: "LOW_STOCK" } }), 1);
  });

  for (const change of ["session", "store", "owner", "logo", "category"] as const)
    test(`${change} authorization/state is rechecked after a proven lock wait`, async () => {
      const own = await f.shop(), asset = await media(own);
      const before = await db.store.findUniqueOrThrow({ where: { id: own.store.id } });
      const body = { expectedVersion: 1, name: "Should not be applied", ...(change === "logo" ? { logoMediaId: asset.id } : {}),
        ...(change === "category" ? { primaryCategoryId: own.category.id } : {}) };
      const barrier = await holdFulfillmentLock(db, async tx => {
        if (change === "owner") return tx.$queryRaw`SELECT id FROM "User" WHERE id = ${own.owner.id}::uuid FOR NO KEY UPDATE`;
        if (change === "logo") return tx.$queryRaw`SELECT id FROM "StorefrontMedia" WHERE id = ${asset.id}::uuid FOR UPDATE`;
        if (change === "category") return tx.$queryRaw`SELECT id FROM "Category" WHERE id = ${own.category.id}::uuid FOR UPDATE`;
        return tx.$queryRaw`SELECT id FROM "Store" WHERE id = ${own.store.id}::uuid FOR UPDATE`;
      }, async tx => {
        if (change === "session") await tx.authSession.update({ where: { id: own.owner.sessionId }, data: { revokedAt: new Date() } });
        if (change === "store") await tx.store.update({ where: { id: own.store.id }, data: { status: "BLOCKED" } });
        if (change === "owner") await tx.user.update({ where: { id: own.owner.id }, data: { status: "BLOCKED", blockedReason: "Fixture" } });
        if (change === "logo") await tx.storefrontMedia.update({ where: { id: asset.id }, data: { deletedAt: new Date() } });
        if (change === "category") await tx.category.update({ where: { id: own.category.id }, data: { status: "INACTIVE" } });
      });
      const pending = patch(own.owner, body).then(response => response);
      try { await waitForFulfillmentBlock(db, barrier.pid); }
      finally { barrier.release(); try { await barrier.done; } finally { await Promise.allSettled([pending]); } }
      const response = await pending;
      assert.equal(response.status, change === "session" ? 401 : change === "logo" ? 404 : change === "category" ? 400 : 403, JSON.stringify(response.body));
      const after = await db.store.findUniqueOrThrow({ where: { id: own.store.id } });
      assert.equal(after.name, before.name); assert.equal(after.version, before.version); assert.equal(after.logoUrl, before.logoUrl);
    });
});
after(async () => { await rm(uploads, { recursive: true, force: true }); });
