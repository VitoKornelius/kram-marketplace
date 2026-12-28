import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, describe, test } from "node:test";
import sharp from "sharp";
import request from "supertest";

const testDatabase = process.env.DATABASE_TEST_URL;
if (testDatabase) assert.match(new URL(testDatabase).pathname, /(?:^|[_/-])test(?:ing)?(?:$|[_-])/i, "Media fixtures require an explicitly isolated test database");
const uploadDirectory = await mkdtemp(join(tmpdir(), "marketplace-media-"));
process.env.UPLOAD_DIR = uploadDirectory;
process.env.DATABASE_URL = testDatabase ?? "postgresql://test:test@127.0.0.1:1/media_test";
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "media-integration-test-only-secret-".repeat(4);
process.env.APP_ORIGIN = "http://localhost:8088";
process.env.LOG_LEVEL = "silent";
const { createApp } = await import("../src/app.js");
const { db } = await import("../src/db.js");
const { signAccess } = await import("../src/auth/crypto.js");
const { normalizeImage, MAX_IMAGE_BYTES } = await import("../src/media/images.js");
const { resolveStoragePath, writeCandidate } = await import("../src/media/storage.js");
const app = createApp({ credentialLimit: 1000, mailer: async () => {} });
const origin = process.env.APP_ORIGIN;
const userIds: string[] = [];
type Actor = { id: string; bearer: string };
type Fixture = { owner: Actor; productId: string; storeId: string; categoryId: string; parentId: string };

async function actor(role: "USER" | "ADMIN" = "USER"): Promise<Actor> {
  const user = await db.user.create({ data: { email: `media-${randomUUID()}@example.invalid`, firstName: "Media", lastName: "Fixture",
    passwordHash: "unused-fixture-password-hash", role } });
  userIds.push(user.id);
  const session = await db.authSession.create({ data: { userId: user.id, refreshTokenHash: randomUUID().replaceAll("-", "") + randomUUID().replaceAll("-", ""),
    expiresAt: new Date(Date.now() + 3_600_000) } });
  return { id: user.id, bearer: `Bearer ${await signAccess(user.id, session.id)}` };
}

async function fixture(): Promise<Fixture> {
  const owner = await actor();
  return db.$transaction(async tx => {
    const slug = `media-${randomUUID()}`;
    const store = await tx.store.create({ data: { ownerId: owner.id, name: "Media fixture", slug, shortDescription: "Isolated media fixture", status: "ACTIVE" } });
    const parent = await tx.category.create({ data: { name: "Media parent", slug, path: slug } });
    const category = await tx.category.create({ data: { parentId: parent.id, name: "Media leaf", slug: "leaf", path: `${slug}/leaf` } });
    const product = await tx.product.create({ data: { storeId: store.id, categoryId: category.id, name: "Media product", slug: "item",
      description: "<p>Verified image fixture</p>", priceMinor: 100n, stockQuantity: 0 } });
    await tx.skuRegistry.create({ data: { productId: product.id, storeId: store.id, sku: `MEDIA-${randomUUID()}`.toUpperCase() } });
    await tx.inventoryMovement.create({ data: { storeId: store.id, productId: product.id, reason: "INITIAL_STOCK", quantityBefore: 0, quantityDelta: 0,
      quantityAfter: 0, actorUserId: owner.id, operationKey: `initial:${product.id}` } });
    return { owner, productId: product.id, storeId: store.id, categoryId: category.id, parentId: parent.id };
  });
}
const png = (color = "#246eaf") => sharp({ create: { width: 12, height: 8, channels: 3, background: color } }).png().toBuffer();
function upload(target: Fixture, bytes: Buffer, key = randomUUID(), as = target.owner, mime = "image/png") {
  return request(app).post(`/api/v1/seller/products/${target.productId}/uploads`)
    .set("Authorization", as.bearer).set("Origin", origin).set("Idempotency-Key", key).set("Content-Type", mime).send(bytes);
}
function privateImage(id: string, as: Actor) {
  return request(app).get(`/api/v1/media/${id}/private`).set("Authorization", as.bearer);
}
async function attach(target: Fixture, uploadId: string) {
  const file = await db.uploadedFile.findUniqueOrThrow({ where: { id: uploadId } });
  return db.productImage.create({ data: { productId: target.productId, uploadedFileId: file.id, storageKey: file.storageKey,
    url: `/api/v1/media/${file.id}`, position: 0, isPrimary: true } });
}

after(async () => {
  if (testDatabase && userIds.length) {
    await db.authSession.updateMany({ where: { userId: { in: userIds } }, data: { revokedAt: new Date() } });
    await db.user.updateMany({ where: { id: { in: userIds } }, data: { status: "BLOCKED", blockedAt: new Date(), blockedReason: "Completed isolated media test fixture" } });
  }
  await db.$disconnect();
  // This directory was created by this test process; never touch configured runtime storage.
  assert.equal(dirname(resolve(uploadDirectory)), resolve(tmpdir()));
  assert.match(uploadDirectory, /marketplace-media-[^/\\]+$/);
  await rm(uploadDirectory, { recursive: true, force: true });
});

describe("verified image normalization and isolated storage", { concurrency: false }, () => {
  test("normalizes orientation, bounds dimensions, strips metadata and hashes only stored WebP bytes", async () => {
    const input = await sharp({ create: { width: 4000, height: 200, channels: 3, background: "#567890" } })
      .withMetadata({ orientation: 6 }).jpeg().toBuffer();
    const normalized = await normalizeImage(input, "image/jpeg");
    const metadata = await sharp(normalized.bytes).metadata();
    assert.equal(normalized.mimeType, "image/webp");
    assert.equal(metadata.format, "webp");
    assert.equal(metadata.width, 160); assert.equal(metadata.height, 3200);
    assert.equal(metadata.orientation, undefined); assert.equal(metadata.exif, undefined); assert.equal(metadata.icc, undefined);
    assert.equal(normalized.sizeBytes, normalized.bytes.length);
    assert.equal(normalized.sha256, createHash("sha256").update(normalized.bytes).digest("hex"));
  });

  test("rejects mismatched, truncated, SVG/GIF and animated PNG/WebP input before accepting any bytes", async () => {
    const valid = await png();
    const animationChunk = Buffer.alloc(20);
    animationChunk.writeUInt32BE(8, 0); animationChunk.write("acTL", 4); animationChunk.writeUInt32BE(2, 8);
    const apng = Buffer.concat([valid.subarray(0, valid.length - 12), animationChunk, valid.subarray(valid.length - 12)]);
    const webp = await sharp(valid).webp().toBuffer();
    const anim = Buffer.concat([webp, Buffer.from("ANIM"), Buffer.alloc(4)]);
    anim.writeUInt32LE(anim.length - 8, 4);
    for (const [input, mime] of [
      [valid, "image/jpeg"], [valid.subarray(0, valid.length - 3), "image/png"],
      [Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/ >"), "image/png"], [Buffer.from("GIF89a"), "image/webp"],
      [apng, "image/png"], [anim, "image/webp"], [Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16]), "image/jpeg"],
    ] as const) await assert.rejects(normalizeImage(input, mime), (error: unknown) => !!error && typeof error === "object" && "code" in error && error.code === "INVALID_IMAGE");
    // Failed decoders must release the bounded processing slot.
    assert.equal((await normalizeImage(valid, "image/png")).width, 12);
  });

  test("rejects excessive decoded dimensions and refuses unsafe keys or overwrite of a stored candidate", async () => {
    const hugeHeader = Buffer.from(await png());
    hugeHeader.writeUInt32BE(100_000, 16); hugeHeader.writeUInt32BE(100_000, 20);
    await assert.rejects(normalizeImage(hugeHeader, "image/png"));
    for (const key of ["../secret.webp", "x/../../secret", "C:\\secret.webp", "/etc/passwd", `${randomUUID()}.svg`]) {
      assert.throws(() => resolveStoragePath(uploadDirectory, key));
    }
    const key = `${randomUUID()}.webp`;
    const original = Buffer.from("original isolated bytes");
    await writeCandidate(key, original);
    await assert.rejects(writeCandidate(key, Buffer.from("replacement")), { code: "EEXIST" });
    assert.deepEqual(await readFile(resolveStoragePath(uploadDirectory, key)), original);
  });
});

describe("owned media HTTP and durable upload transactions", { skip: !testDatabase, concurrency: false }, () => {
  test("auth, Origin, ownership, MIME, key and body size checks reject uploads without registry or storage changes", async () => {
    const target = await fixture(), other = await actor(), bytes = await png();
    const filesBefore = (await readdir(uploadDirectory)).sort();
    await request(app).post(`/api/v1/seller/products/${target.productId}/uploads`).set("Content-Type", "image/png").send(bytes).expect(401);
    await upload(target, bytes, randomUUID(), other).expect(404);
    await request(app).post(`/api/v1/seller/products/${target.productId}/uploads`).set("Authorization", target.owner.bearer)
      .set("Origin", "https://foreign.example").set("Content-Type", "image/png").set("Idempotency-Key", randomUUID()).send(bytes).expect(403);
    await request(app).post(`/api/v1/seller/products/${target.productId}/uploads`).set("Authorization", target.owner.bearer)
      .set("Origin", origin).set("Content-Type", "image/png").send(bytes).expect(400);
    await upload(target, bytes, randomUUID(), target.owner, "image/svg+xml").expect(415);
    await upload(target, Buffer.alloc(MAX_IMAGE_BYTES + 1)).expect(413);
    await upload(target, bytes.subarray(0, bytes.length - 2)).expect(400);
    assert.equal(await db.uploadedFile.count({ where: { productId: target.productId } }), 0);
    assert.deepEqual((await readdir(uploadDirectory)).sort(), filesBefore);
  });

  test("upload stores normalized bytes, exposes no key and grants only owner or active ADMIN staging preview", async () => {
    const target = await fixture(), other = await actor(), admin = await actor("ADMIN");
    const response = await upload(target, await png()).expect(201);
    const result = response.body.data.upload;
    assert.deepEqual(Object.keys(result).sort(), ["id", "previewPath", "contentType", "byteSize", "width", "height", "expiresAt"].sort());
    assert.equal(result.previewPath, `/media/${result.id}/private`); assert.equal(result.expiresAt, null);
    assert.equal(result.contentType, "image/webp");
    const row = await db.uploadedFile.findUniqueOrThrow({ where: { id: result.id } });
    assert.equal(row.ownerUserId, target.owner.id); assert.equal(row.productId, target.productId);
    const stored = await readFile(resolveStoragePath(uploadDirectory, row.storageKey));
    assert.equal(row.sha256, createHash("sha256").update(stored).digest("hex"));
    assert.equal((await sharp(stored).metadata()).format, "webp");
    const preview = await privateImage(result.id, target.owner).expect(200);
    assert.deepEqual(preview.body, stored); assert.match(preview.headers["content-type"], /^image\/webp/);
    assert.match(preview.headers["cache-control"], /no-store/); assert.equal(preview.headers["x-content-type-options"], "nosniff");
    await privateImage(result.id, other).expect(404); await privateImage(result.id, admin).expect(200);
    await request(app).get(`/api/v1/media/${result.id}`).expect(404);
    await request(app).get(`/uploads/${row.storageKey}`).expect(404);
    await db.user.update({ where: { id: target.owner.id }, data: { status: "BLOCKED" } });
    await privateImage(result.id, target.owner).expect(200);
    await upload(target, await png()).expect(403);
    await db.user.update({ where: { id: admin.id }, data: { status: "BLOCKED" } });
    await privateImage(result.id, admin).expect(404);
  });

  test("same upload key replays one durable blob; changed bytes conflict and discard only the new candidate", async () => {
    const target = await fixture(), bytes = await png(), key = randomUUID();
    const first = await upload(target, bytes, key).expect(201);
    const filesAfterFirst = (await readdir(uploadDirectory)).sort();
    const replay = await upload(target, bytes, key).expect(201);
    assert.deepEqual(replay.body, first.body);
    const conflict = await upload(target, await png("#ff9900"), key).expect(409);
    assert.equal(conflict.body.error.code, "IDEMPOTENCY_CONFLICT");
    assert.equal(await db.uploadedFile.count({ where: { productId: target.productId } }), 1);
    assert.deepEqual((await readdir(uploadDirectory)).sort(), filesAfterFirst);
    assert.equal((await db.product.findUniqueOrThrow({ where: { id: target.productId } })).version, 1);
    await privateImage(first.body.data.upload.id, target.owner).expect(200);
  });

  test("lost commit acknowledgement never removes an accepted file; retry recovers the committed response", async () => {
    const target = await fixture(), bytes = await png(), key = randomUUID();
    // Prisma exposes methods through a proxy without ordinary own descriptors,
    // which node:test mock.method cannot wrap. Override its writable method and
    // restore it explicitly; the real database COMMIT still happens first.
    const client = db as unknown as { $transaction: (...args: unknown[]) => Promise<unknown> };
    const originalMethod = client.$transaction;
    const originalTransaction = originalMethod.bind(db);
    client.$transaction = async (...args: unknown[]) => {
      const result = await originalTransaction(...args);
      if (result && typeof result === "object" && "status" in result && result.status === 201) throw new Error("Simulated lost COMMIT acknowledgement");
      return result;
    };
    try { await upload(target, bytes, key).expect(500); }
    finally { client.$transaction = originalMethod; }
    const accepted = await db.uploadedFile.findFirstOrThrow({ where: { productId: target.productId } });
    assert.ok((await readFile(resolveStoragePath(uploadDirectory, accepted.storageKey))).length > 0);
    const replay = await upload(target, bytes, key).expect(201);
    assert.equal(replay.body.data.upload.id, accepted.id);
    assert.equal(await db.uploadedFile.count({ where: { productId: target.productId } }), 1);
    await privateImage(accepted.id, target.owner).expect(200);
  });

  test("public image delivery follows attachment and live Product, Store, owner, ancestor and leaf visibility", async () => {
    const target = await fixture();
    const result = (await upload(target, await png()).expect(201)).body.data.upload;
    const image = await attach(target, result.id);
    await request(app).get(`/api/v1/media/${result.id}`).expect(404);
    await db.product.update({ where: { id: target.productId }, data: { publicationStatus: "ACTIVE" } });
    await request(app).get(`/api/v1/media/${result.id}`).expect(200); // zero stock stays visible
    for (const status of ["BLOCKED", "ARCHIVED", "DRAFT"] as const) {
      await db.product.update({ where: { id: target.productId }, data: { publicationStatus: status } });
      await request(app).get(`/api/v1/media/${result.id}`).expect(404);
    }
    await db.product.update({ where: { id: target.productId }, data: { publicationStatus: "ACTIVE" } });
    await db.store.update({ where: { id: target.storeId }, data: { status: "BLOCKED" } });
    await request(app).get(`/api/v1/media/${result.id}`).expect(404);
    await upload(target, await png()).expect(403);
    await db.store.update({ where: { id: target.storeId }, data: { status: "ACTIVE" } });
    await db.user.update({ where: { id: target.owner.id }, data: { status: "BLOCKED" } });
    await request(app).get(`/api/v1/media/${result.id}`).expect(404);
    await privateImage(result.id, target.owner).expect(200);
    await db.user.update({ where: { id: target.owner.id }, data: { status: "ACTIVE" } });
    for (const categoryId of [target.parentId, target.categoryId]) {
      await db.category.update({ where: { id: categoryId }, data: { status: "INACTIVE" } });
      await request(app).get(`/api/v1/media/${result.id}`).expect(404);
      await db.category.update({ where: { id: categoryId }, data: { status: "ACTIVE" } });
    }
    const child = await db.category.create({ data: { name: "Not a leaf", slug: "child", path: `media-child-${randomUUID()}`, parentId: target.categoryId, status: "INACTIVE" } });
    await request(app).get(`/api/v1/media/${result.id}`).expect(404);
    await db.category.delete({ where: { id: child.id } });
    await request(app).get(`/api/v1/media/${result.id}`).expect(200);
    await db.productImage.delete({ where: { id: image.id } });
    await request(app).get(`/api/v1/media/${result.id}`).expect(404);
    await privateImage(result.id, target.owner).expect(200); // detaching never deletes retained bytes
  });

  test("concurrent uploads cannot exceed the recent staged cap and terminal replay does not add files", async () => {
    const target = await fixture(), bytes = await png();
    const normalized = await normalizeImage(bytes, "image/png");
    await db.uploadedFile.createMany({ data: Array.from({ length: 29 }, () => ({ id: randomUUID(), ownerUserId: target.owner.id,
      productId: target.productId, purpose: "PRODUCT", storageKey: `${randomUUID()}.webp`, mimeType: "image/webp", sizeBytes: normalized.sizeBytes,
      width: normalized.width, height: normalized.height, sha256: normalized.sha256 })) });
    const keys = [randomUUID(), randomUUID()];
    const responses = await Promise.all(keys.map(key => upload(target, bytes, key)));
    assert.deepEqual(responses.map(response => response.status).sort(), [201, 409]);
    const failed = responses.findIndex(response => response.status === 409);
    assert.equal(responses[failed]!.body.error.code, "UPLOAD_LIMIT_REACHED");
    const filesAfter = (await readdir(uploadDirectory)).sort();
    await upload(target, bytes, keys[failed]!).expect(409);
    assert.equal(await db.uploadedFile.count({ where: { productId: target.productId } }), 30);
    assert.deepEqual((await readdir(uploadDirectory)).sort(), filesAfter);
  });

  test("retained detached files older than the window do not permanently exhaust the upload quota", async () => {
    const target = await fixture(), bytes = await png();
    const normalized = await normalizeImage(bytes, "image/png");
    const oldCreatedAt = new Date(Date.now() - 16 * 60 * 1000);
    await db.uploadedFile.createMany({ data: Array.from({ length: 30 }, () => ({ id: randomUUID(), ownerUserId: target.owner.id,
      productId: target.productId, purpose: "PRODUCT", storageKey: `${randomUUID()}.webp`, mimeType: "image/webp", sizeBytes: normalized.sizeBytes,
      width: normalized.width, height: normalized.height, sha256: normalized.sha256, createdAt: oldCreatedAt })) });
    const accepted = await upload(target, bytes).expect(201);
    assert.equal(await db.uploadedFile.count({ where: { productId: target.productId } }), 31);
    assert.equal(await db.uploadedFile.count({ where: { productId: target.productId, createdAt: oldCreatedAt, deletedAt: null } }), 30);
    await privateImage(accepted.body.data.upload.id, target.owner).expect(200);
  });
});
