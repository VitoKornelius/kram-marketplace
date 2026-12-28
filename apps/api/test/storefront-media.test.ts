import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, describe, test } from "node:test";
import request from "supertest";
import sharp from "sharp";
import { deactivateFixtureCategories } from "./helpers/fixture-cleanup.js";

const testDatabase = process.env.DATABASE_TEST_URL;
if (testDatabase) assert.match(new URL(testDatabase).pathname, /(?:^|[_/-])test(?:ing)?(?:$|[_-])/i);
const uploadDirectory = await mkdtemp(join(tmpdir(), "marketplace-storefront-media-"));
process.env.UPLOAD_DIR = uploadDirectory;
process.env.DATABASE_URL = testDatabase ?? "postgresql://test:test@127.0.0.1:1/storefront_media_test";
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "storefront-media-fixture-only-".repeat(4);
process.env.APP_ORIGIN = "http://localhost:8088";
process.env.LOG_LEVEL = "silent";
const { createApp } = await import("../src/app.js");
const { db } = await import("../src/db.js");
const { signAccess } = await import("../src/auth/crypto.js");
const app = createApp({ credentialLimit: 1000, mailer: async () => {} });
const users: string[] = [], categories: string[] = [];
const origin = process.env.APP_ORIGIN;
type Actor = { id: string; bearer: string };
type Fixture = Awaited<ReturnType<typeof fixture>>;
async function actor(role: "USER" | "ADMIN" = "USER"): Promise<Actor> {
  const row = await db.user.create({ data: { email: `storefront-media-${randomUUID()}@example.invalid`, firstName: "Storefront", lastName: "Media", passwordHash: "test-unused-password", role } });
  users.push(row.id);
  const session = await db.authSession.create({ data: { userId: row.id, refreshTokenHash: randomUUID().replaceAll("-", "") + randomUUID().replaceAll("-", ""), expiresAt: new Date(Date.now() + 3600000) } });
  return { id: row.id, bearer: `Bearer ${await signAccess(row.id, session.id)}` };
}
async function fixture() {
  const owner = await actor();
  const store = await db.store.create({ data: { ownerId: owner.id, name: "Storefront media fixture", slug: `sf-media-${randomUUID()}`, shortDescription: "Isolated test", status: "ACTIVE" } });
  return { owner, store };
}
const png = (color = "#2a5a70") => sharp({ create: { width: 16, height: 12, channels: 3, background: color } }).png().toBuffer();
function upload(as: Actor, bytes: Buffer, key = randomUUID(), mime = "image/png") {
  return request(app).post("/api/v1/seller/store/uploads").set("Authorization", as.bearer).set("Origin", origin).set("Idempotency-Key", key).set("Content-Type", mime).send(bytes);
}
const privateImage = (id: string, as: Actor) => request(app).get(`/api/v1/store-media/${id}/private`).set("Authorization", as.bearer);
const publicImage = (id: string) => request(app).get(`/api/v1/store-media/${id}`);
async function visibleProduct(f: Fixture) {
  const slug = `sf-media-${randomUUID()}`;
  const category = await db.category.create({ data: { name: "Media category", slug, path: slug } }); categories.push(category.id);
  const product = await db.$transaction(async tx => {
    const row = await tx.product.create({ data: { storeId: f.store.id, categoryId: category.id, name: "Zero stock product", slug: "media-product", description: "Fixture", priceMinor: 100n, stockQuantity: 0, publicationStatus: "ACTIVE", publishedAt: new Date() } });
    await tx.skuRegistry.create({ data: { storeId: f.store.id, productId: row.id, sku: `SF-MEDIA-${row.id.toUpperCase()}` } });
    return row;
  });
  return { product, category };
}

after(async () => {
  if (testDatabase && users.length) {
    await db.authSession.updateMany({ where: { userId: { in: users } }, data: { revokedAt: new Date() } });
    await db.user.updateMany({ where: { id: { in: users } }, data: { status: "BLOCKED", blockedAt: new Date(), blockedReason: "Finished isolated storefront media fixture" } });
    await deactivateFixtureCategories(db, categories);
  }
  await db.$disconnect();
  assert.equal(dirname(resolve(uploadDirectory)), resolve(tmpdir()));
  assert.match(uploadDirectory, /marketplace-storefront-media-[^/\\]+$/);
  await rm(uploadDirectory, { recursive: true, force: true });
});

describe("storefront verified uploads and access", { skip: !testDatabase, concurrency: false }, () => {
  test("preflight rejects unauthenticated, inactive, invalid-origin, unsupported and excessive bodies", async () => {
    const f = await fixture(), noStore = await actor(), bytes = await png();
    const before = (await readdir(uploadDirectory)).sort();
    await request(app).post("/api/v1/seller/store/uploads").set("Origin", origin).set("Content-Type", "image/png").send(bytes).expect(401);
    await request(app).post("/api/v1/seller/store/uploads").set("Authorization", f.owner.bearer).set("Content-Type", "image/png").send(bytes).expect(403);
    await upload(noStore, bytes).expect(404);
    await upload(f.owner, bytes, randomUUID(), "image/svg+xml").expect(415);
    await upload(f.owner, Buffer.from("<svg/>"), randomUUID(), "image/png").expect(400);
    await upload(f.owner, Buffer.alloc(5242881)).expect(413);
    await db.store.update({ where: { id: f.store.id }, data: { status: "BLOCKED" } });
    await upload(f.owner, bytes).expect(403);
    assert.equal(await db.storefrontMedia.count({ where: { storeId: f.store.id } }), 0);
    assert.deepEqual((await readdir(uploadDirectory)).sort(), before);
  });

  test("upload replay returns the same verified WebP without duplicates; private access is owner-only", async () => {
    const f = await fixture(), other = await actor(), admin = await actor("ADMIN"), key = randomUUID(), bytes = await png();
    const first = await upload(f.owner, bytes, key).expect(201);
    const id = first.body.data.upload.id as string;
    const again = await upload(f.owner, bytes, key).expect(201);
    assert.deepEqual(again.body, first.body);
    assert.equal(await db.storefrontMedia.count({ where: { storeId: f.store.id } }), 1);
    const registry = await db.storefrontMedia.findUniqueOrThrow({ where: { id } });
    assert.equal(registry.mimeType, "image/webp"); assert.equal(registry.width, 16); assert.equal(registry.height, 12);
    assert.equal(first.body.data.upload.previewPath, `/store-media/${id}/private`);
    assert.doesNotMatch(JSON.stringify(first.body), /storageKey|sha256|ownerUserId/);
    const image = await privateImage(id, f.owner).expect(200);
    assert.match(image.headers["content-type"], /image\/webp/); assert.equal(image.headers["cache-control"], "no-store"); assert.equal(image.headers["x-content-type-options"], "nosniff");
    assert.equal(image.body.length, registry.sizeBytes);
    await publicImage(id).expect(404);
    await request(app).get(`/api/v1/store-media/${id}/private`).expect(401);
    await privateImage(id, other).expect(404); await privateImage(id, admin).expect(404);
    await upload(f.owner, await png("#fb3300"), key).expect(409).expect(res => assert.equal(res.body.error.code, "IDEMPOTENCY_CONFLICT"));
    assert.deepEqual((await privateImage(id, f.owner).expect(200)).body, image.body);
    assert.equal((await readdir(uploadDirectory)).filter(name => name === `${id}.webp`).length, 1);
  });

  test("staging quota counts unattached recent media and a finalized refusal remains replayable", async () => {
    const f = await fixture(); const ids = Array.from({ length: 30 }, () => randomUUID());
    await db.storefrontMedia.createMany({ data: ids.map(id => ({ id, storeId: f.store.id, ownerUserId: f.owner.id, storageKey: `${id}.webp`, mimeType: "image/webp", sizeBytes: 1, width: 1, height: 1, sha256: "0".repeat(64) })) });
    const bytes = await png(), key = randomUUID();
    await upload(f.owner, bytes, key).expect(409).expect(res => assert.equal(res.body.error.code, "UPLOAD_LIMIT_REACHED"));
    await db.collection.create({ data: { storeId: f.store.id, name: "Private attachment", slug: "private-attachment", status: "INACTIVE", imageMediaId: ids[0] } });
    await upload(f.owner, bytes, key).expect(409).expect(res => assert.equal(res.body.error.code, "UPLOAD_LIMIT_REACHED"));
    await upload(f.owner, bytes).expect(201);
    assert.equal(await db.storefrontMedia.count({ where: { storeId: f.store.id } }), 31);
  });

  test("verified metadata cannot be rewritten/deleted or tombstones reversed", async () => {
    const f = await fixture(); const response = await upload(f.owner, await png()).expect(201); const id = response.body.data.upload.id as string;
    await assert.rejects(db.$executeRaw`UPDATE "StorefrontMedia" SET "width" = "width" + 1 WHERE "id" = ${id}::uuid`);
    await assert.rejects(db.$executeRaw`UPDATE "StorefrontMedia" SET "storageKey" = ${`${randomUUID()}.webp`} WHERE "id" = ${id}::uuid`);
    await assert.rejects(db.$executeRaw`DELETE FROM "StorefrontMedia" WHERE "id" = ${id}::uuid`);
    await db.storefrontMedia.update({ where: { id }, data: { deletedAt: new Date() } });
    await assert.rejects(db.storefrontMedia.update({ where: { id }, data: { deletedAt: null } }));
    await privateImage(id, f.owner).expect(404); await publicImage(id).expect(404);
    assert.ok((await readdir(uploadDirectory)).includes(`${id}.webp`), "A tombstone does not delete durable bytes");
  });

  test("collection image access follows nonempty current visibility, including zero stock and category/owner moderation", async () => {
    const f = await fixture(), other = await fixture(); const uploaded = await upload(f.owner, await png()).expect(201); const id = uploaded.body.data.upload.id as string;
    await assert.rejects(db.collection.create({ data: { storeId: other.store.id, name: "Foreign", slug: "foreign-image", imageMediaId: id } }));
    const collection = await db.collection.create({ data: { storeId: f.store.id, name: "Live image", slug: "live-image", status: "ACTIVE", imageMediaId: id } });
    await publicImage(id).expect(404);
    const { product, category } = await visibleProduct(f);
    await db.collectionProduct.create({ data: { collectionId: collection.id, productId: product.id, position: 0 } });
    await publicImage(id).expect(200);
    await db.collection.update({ where: { id: collection.id }, data: { status: "INACTIVE" } }); await publicImage(id).expect(404);
    await db.collection.update({ where: { id: collection.id }, data: { status: "ACTIVE" } }); await publicImage(id).expect(200);
    await db.category.update({ where: { id: category.id }, data: { status: "INACTIVE" } }); await publicImage(id).expect(404);
    await db.category.update({ where: { id: category.id }, data: { status: "ACTIVE" } });
    await db.user.update({ where: { id: f.owner.id }, data: { status: "BLOCKED", blockedAt: new Date(), blockedReason: "Media access check" } });
    await publicImage(id).expect(404); await privateImage(id, f.owner).expect(403);
  });
});
