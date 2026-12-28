import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import request, { type Response } from "supertest";

const testDatabase = process.env.DATABASE_TEST_URL;
if (testDatabase) assert.match(new URL(testDatabase).pathname, /(?:^|[_/-])test(?:ing)?(?:$|[_-])/i, "Product fixtures require an isolated test database");
process.env.DATABASE_URL = testDatabase ?? "postgresql://test:test@127.0.0.1:1/product_test";
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "product-integration-only-secret-".repeat(4);
process.env.APP_ORIGIN = "http://localhost:8088";
process.env.LOG_LEVEL = "silent";
const { createApp } = await import("../src/app.js");
const { db } = await import("../src/db.js");
const { signAccess } = await import("../src/auth/crypto.js");
const app = createApp({ credentialLimit: 1000, mailer: async () => {} });
const prefix = `product-${randomUUID().slice(0, 8)}`;
const actorIds: string[] = [];
type Actor = { id: string; bearer: string };
type Product = { id: string; storeId: string; categoryId: string; version: number; publicationStatus: string;
  name: string; slug: string; description: string; sku: string; stockQuantity: number; publiclyVisible: boolean;
  blockedReason: string | null; publishedAt: string | null };
type Detail = { product: Product; images: { id: string; url: string; previewPath: string; position: number; isPrimary: boolean; altText: string | null }[];
  attributes: { attributeId: string; value: unknown; isAvailable: boolean }[];
  history: { id: string; fromStatus: string | null; toStatus: string; reason: string | null }[] };
let admin: Actor, ordinary: Actor;

async function actor(role: "USER" | "ADMIN" = "USER"): Promise<Actor> {
  const user = await db.user.create({ data: { email: `${prefix}-${randomUUID()}@example.invalid`, firstName: "Product",
    lastName: "Fixture", passwordHash: "unused-product-fixture-hash", role, notificationPreference: { create: {} } } });
  actorIds.push(user.id);
  const session = await db.authSession.create({ data: { userId: user.id,
    refreshTokenHash: randomUUID().replaceAll("-", "") + randomUUID().replaceAll("-", ""), expiresAt: new Date(Date.now() + 3_600_000) } });
  return { id: user.id, bearer: `Bearer ${await signAccess(user.id, session.id)}` };
}
function send(method: "post" | "patch" | "put" | "delete", path: string, as: Actor, body: object, key = randomUUID()) {
  return request(app)[method](`/api/v1${path}`).set("Authorization", as.bearer).set("Origin", process.env.APP_ORIGIN!)
    .set("Idempotency-Key", key).send(body);
}
function get(path: string, as?: Actor) {
  const req = request(app).get(`/api/v1${path}`);
  return as ? req.set("Authorization", as.bearer) : req;
}
function code(response: Response, expected: string) { assert.equal(response.body.error.code, expected); assert.ok(response.body.error.requestId); }
async function category() {
  const slug = `${prefix}-${randomUUID().slice(0, 8)}`;
  return db.category.create({ data: { name: "Product fixture category", slug, path: slug, status: "ACTIVE" } });
}
async function fixture(categoryId?: string) {
  const owner = await actor();
  const store = await db.store.create({ data: { ownerId: owner.id, name: "Product fixture store", slug: `${prefix}-${randomUUID()}`,
    shortDescription: "Product isolated HTTP fixture", status: "ACTIVE" } });
  return { owner, store, categoryId: categoryId ?? (await category()).id };
}
function input(categoryId: string, overrides: Record<string, unknown> = {}) {
  return { categoryId, name: "Тестовий товар", slug: `${prefix}-${randomUUID().slice(0, 8)}`, description: "<p>Опис товару</p>",
    priceMinor: "10000", salePriceMinor: null, sku: `PRODUCT-${randomUUID().toUpperCase()}`, initialStockQuantity: 0, attributes: [], ...overrides };
}
async function draft(f: Awaited<ReturnType<typeof fixture>>, overrides: Record<string, unknown> = {}, key = randomUUID()) {
  const result = await send("post", "/seller/products", f.owner, input(f.categoryId, overrides), key).expect(201);
  return result.body.data as Detail;
}
async function current(id: string) { return db.product.findUniqueOrThrow({ where: { id } }); }
async function patch(owner: Actor, id: string, fields: Record<string, unknown>, expectedStatus = 200, key = randomUUID()) {
  return send("patch", `/seller/products/${id}`, owner, { expectedVersion: (await current(id)).version, ...fields }, key).expect(expectedStatus);
}
async function action(owner: Actor, id: string, name: string, expectedStatus = 200, key = randomUUID()) {
  return send("post", `/seller/products/${id}/${name}`, owner, { expectedVersion: (await current(id)).version }, key).expect(expectedStatus);
}
async function moderate(id: string, name: "block" | "unblock", expectedStatus = 200, as = admin, key = randomUUID()) {
  return send("post", `/admin/products/${id}/${name}`, as, { expectedVersion: (await current(id)).version, reason: "Перевірене рішення модерації" }, key).expect(expectedStatus);
}
async function uploadRecord(owner: Actor, productId: string) {
  // Product tests exercise attachment policy using verified-record fixtures.
  // Real byte validation, storage and delivery are covered separately by media.test.ts.
  return db.uploadedFile.create({ data: { ownerUserId: owner.id, productId, storageKey: `${randomUUID()}.webp`,
    purpose: "PRODUCT", mimeType: "image/webp", sizeBytes: 44, width: 1, height: 1, sha256: "a".repeat(64) } });
}
async function attach(owner: Actor, id: string) {
  const file = await uploadRecord(owner, id);
  const result = await send("post", `/seller/products/${id}/images`, owner,
    { uploadId: file.id, expectedVersion: (await current(id)).version }).expect(200);
  return result.body.data as Detail;
}
async function published(f: Awaited<ReturnType<typeof fixture>>, overrides: Record<string, unknown> = {}) {
  const item = await draft(f, overrides);
  await attach(f.owner, item.product.id);
  return (await action(f.owner, item.product.id, "publish")).body.data as Detail;
}
async function definition(categoryId: string, type: "TEXT" | "NUMBER" | "BOOLEAN" | "SELECT" | "MULTISELECT" = "TEXT", required = false) {
  return db.categoryAttribute.create({ data: { categoryId, name: "Fixture characteristic", slug: `attr-${randomUUID().slice(0, 8)}`, type, required } });
}

after(async () => {
  if (testDatabase && actorIds.length) {
    await db.authSession.updateMany({ where: { userId: { in: actorIds } }, data: { revokedAt: new Date() } });
    await db.user.updateMany({ where: { id: { in: actorIds } }, data: { status: "BLOCKED", blockedAt: new Date(), blockedReason: "Completed isolated product fixture" } });
  }
  await db.$disconnect();
});

describe("simple product HTTP transactions", { skip: !testDatabase, concurrency: false }, () => {
  before(async () => { admin = await actor("ADMIN"); ordinary = await actor(); });

  test("private reads and writes enforce roles, owner scope and Origin without disclosing foreign products", async () => {
    const f = await fixture(), item = await draft(f), id = item.product.id;
    await get("/seller/products").expect(401);
    await get("/admin/products", ordinary).expect(403);
    await get(`/seller/products/${id}`, ordinary).expect(404);
    await get(`/seller/products/${id}/inventory`, ordinary).expect(404);
    await patch(ordinary, id, { name: "Stolen" }, 404);
    await request(app).patch(`/api/v1/seller/products/${id}`).set("Authorization", f.owner.bearer)
      .set("Idempotency-Key", randomUUID()).send({ name: "No Origin", expectedVersion: 1 }).expect(403);
    await get(`/products/${id}`, f.owner).expect(404);
    assert.equal((await current(id)).name, item.product.name);
  });

  test("create normalizes content, creates zero opening stock and history atomically, and replays once", async () => {
    const f = await fixture(), key = randomUUID(), body = input(f.categoryId, { sku: "  sku-zero  ", name: "  Назва  ", priceMinor: "0" });
    const first = await send("post", "/seller/products", f.owner, body, key).expect(201);
    const item = first.body.data as Detail;
    assert.equal(item.product.sku, "SKU-ZERO"); assert.equal(item.product.name, "Назва");
    assert.equal(item.product.version, 1); assert.equal(item.product.stockQuantity, 0);
    assert.deepEqual((await send("post", "/seller/products", f.owner, body, key).expect(201)).body, first.body);
    const movements = await db.inventoryMovement.findMany({ where: { productId: item.product.id } });
    assert.equal(movements.length, 1); assert.equal(movements[0]!.reason, "INITIAL_STOCK");
    assert.equal(movements[0]!.quantityBefore, 0); assert.equal(movements[0]!.quantityDelta, 0); assert.equal(movements[0]!.quantityAfter, 0);
    assert.deepEqual(item.history.map(event => [event.fromStatus, event.toStatus]), [[null, "DRAFT"]]);
    await assert.rejects(db.productStatusHistory.delete({ where: { id: item.history[0]!.id } }));
    await assert.rejects(db.inventoryMovement.update({ where: { id: movements[0]!.id }, data: { quantityDelta: 1 } }));
    code(await send("post", "/seller/products", f.owner, { ...body, name: "Different" }, key).expect(409), "IDEMPOTENCY_CONFLICT");
  });

  test("strict body rejects system fields and invalid or overflowing money without server errors", async () => {
    const f = await fixture();
    for (const extra of [{ storeId: f.store.id }, { publicationStatus: "ACTIVE" }, { hasVariants: true }, { stockQuantity: 3 }, { rating: 5 }]) {
      await send("post", "/seller/products", f.owner, input(f.categoryId, extra)).expect(400);
    }
    for (const priceMinor of ["1.1", "1e3", "-1", "01", "9223372036854775808", 100, "NaN"]) {
      await send("post", "/seller/products", f.owner, input(f.categoryId, { priceMinor })).expect(400);
    }
    await send("post", "/seller/products", f.owner, input(f.categoryId, { salePriceMinor: "10000" })).expect(400);
    const item = await draft(f, { priceMinor: "9223372036854775807", salePriceMinor: "9223372036854775806" });
    assert.equal((await current(item.product.id)).priceMinor.toString(), "9223372036854775807");
    await patch(f.owner, item.product.id, { stockQuantity: 2 }, 400);
    await patch(f.owner, item.product.id, { publicationStatus: "ACTIVE" }, 400);
  });

  test("store SKU and slug collisions are deterministic under concurrent creation", async () => {
    const f = await fixture(), sku = `COLLISION-${randomUUID().toUpperCase()}`;
    const results = await Promise.all([send("post", "/seller/products", f.owner, input(f.categoryId, { sku })),
      send("post", "/seller/products", f.owner, input(f.categoryId, { sku: sku.toLowerCase() }))]);
    assert.deepEqual(results.map(result => result.status).sort(), [201, 409]);
    code(results.find(result => result.status === 409)!, "SKU_ALREADY_EXISTS");
    const item = results.find(result => result.status === 201)!.body.data as Detail;
    code(await send("post", "/seller/products", f.owner, input(f.categoryId, { slug: item.product.slug })).expect(409), "PRODUCT_SLUG_EXISTS");
    const another = await fixture(f.categoryId);
    await draft(another, { sku, slug: item.product.slug });
    assert.equal(await db.skuRegistry.count({ where: { storeId: f.store.id, sku } }), 1);
  });

  test("incomplete drafts persist while publish requires description, verified image and active required values", async () => {
    const f = await fixture(), attr = await definition(f.categoryId, "BOOLEAN", true);
    const item = await draft(f, { description: "", attributes: [] });
    code(await action(f.owner, item.product.id, "publish", 409), "PRODUCT_INCOMPLETE");
    await attach(f.owner, item.product.id);
    await patch(f.owner, item.product.id, { description: "<p>Повний опис</p>" });
    code(await action(f.owner, item.product.id, "publish", 409), "PRODUCT_INCOMPLETE");
    await patch(f.owner, item.product.id, { attributes: [{ attributeId: attr.id, value: false }] });
    const result = await action(f.owner, item.product.id, "publish");
    assert.equal(result.body.data.product.publicationStatus, "ACTIVE");
    assert.equal(result.body.data.product.publiclyVisible, true);
    const publicResult = await get(`/products/${item.product.id}`).expect(200);
    assert.equal(publicResult.body.data.product.availability, "OUT_OF_STOCK");
    assert.equal(publicResult.body.data.attributes[0].displayValue, "Ні");
  });

  test("description sanitizer preserves supported formatting and removes executable embedded content", async () => {
    const f = await fixture();
    const item = await published(f, { description: '<h2 onclick="attack()">Назва</h2><p><b>Жирний</b><i>Курсив</i></p><script>secretScript</script><style>secretStyle</style><iframe>secretFrame</iframe><svg>secretSvg</svg><math>secretMath</math><img src=x onerror=attack()><a href="javascript:attack()">Текст</a>' });
    assert.match(item.product.description, /<strong>Жирний<\/strong>/);
    assert.match(item.product.description, /<em>Курсив<\/em>/);
    assert.doesNotMatch(item.product.description, /onclick|onerror|script|style|iframe|svg|math|secret|<img|<a /i);
    const publicResult = await get(`/products/${item.product.id}`).expect(200);
    assert.equal(publicResult.body.data.product.description, item.product.description);
    await patch(f.owner, item.product.id, { description: "<p>&nbsp; \u200b</p>" }, 409);
    assert.equal((await current(item.product.id)).description, item.product.description);
  });

  test("typed values enforce category and option ownership and preserve exact decimals", async () => {
    const f = await fixture(), number = await definition(f.categoryId, "NUMBER"), choice = await definition(f.categoryId, "SELECT");
    const option = await db.categoryAttributeOption.create({ data: { attributeId: choice.id, label: "Синій", value: "blue" } });
    const foreign = await definition((await category()).id, "TEXT");
    await draft(f, { attributes: [{ attributeId: number.id, value: "99999999999999999999.1234567891" }, { attributeId: choice.id, value: option.id }] });
    const value = await db.productAttributeValue.findFirstOrThrow({ where: { attributeId: number.id } });
    assert.equal(value.numberValue?.toFixed(), "99999999999999999999.1234567891");
    await send("post", "/seller/products", f.owner, input(f.categoryId, { attributes: [{ attributeId: foreign.id, value: "foreign" }] })).expect(400);
    await send("post", "/seller/products", f.owner, input(f.categoryId, { attributes: [{ attributeId: choice.id, value: randomUUID() }] })).expect(400);
  });

  test("inactive definitions and choices survive unrelated edits; public display omits unavailable references", async () => {
    const f = await fixture(), old = await definition(f.categoryId), selected = await definition(f.categoryId, "SELECT", true);
    const option = await db.categoryAttributeOption.create({ data: { attributeId: selected.id, label: "Retired", value: "retired" } });
    const replacement = await db.categoryAttributeOption.create({ data: { attributeId: selected.id, label: "Current", value: "current" } });
    const item = await published(f, { attributes: [{ attributeId: old.id, value: "Preserved history" }, { attributeId: selected.id, value: option.id }] });
    const marker = (await db.categoryAttribute.findUniqueOrThrow({ where: { id: old.id } })).firstUsedAt;
    await db.categoryAttribute.update({ where: { id: old.id }, data: { status: "INACTIVE" } });
    await db.categoryAttributeOption.update({ where: { id: option.id }, data: { isActive: false } });
    await patch(f.owner, item.product.id, { name: "New name" });
    assert.equal(await db.productAttributeValue.count({ where: { productId: item.product.id } }), 2);
    assert.equal((await get(`/products/${item.product.id}`).expect(200)).body.data.attributes.length, 0);
    await patch(f.owner, item.product.id, { attributes: [{ attributeId: selected.id, value: option.id }] }, 400);
    await patch(f.owner, item.product.id, { attributes: [{ attributeId: selected.id, value: replacement.id }] });
    assert.equal(await db.productAttributeValue.count({ where: { productId: item.product.id, attributeId: old.id } }), 1);
    assert.equal((await db.categoryAttribute.findUniqueOrThrow({ where: { id: old.id } })).firstUsedAt?.getTime(), marker?.getTime());
  });

  test("category change replaces all category values atomically and requires explicit matching values", async () => {
    const f = await fixture(), old = await definition(f.categoryId), next = await category(), required = await definition(next.id, "TEXT", true);
    const item = await published(f, { attributes: [{ attributeId: old.id, value: "Old category" }] });
    await patch(f.owner, item.product.id, { categoryId: next.id }, 400);
    await patch(f.owner, item.product.id, { categoryId: next.id, attributes: [] }, 400);
    assert.equal((await current(item.product.id)).categoryId, f.categoryId);
    await patch(f.owner, item.product.id, { categoryId: next.id, attributes: [{ attributeId: required.id, value: "New category" }] });
    assert.equal((await current(item.product.id)).categoryId, next.id);
    const values = await db.productAttributeValue.findMany({ where: { productId: item.product.id } });
    assert.deepEqual(values.map(value => value.attributeId), [required.id]);
    assert.ok((await db.categoryAttribute.findUniqueOrThrow({ where: { id: old.id } })).firstUsedAt);
    assert.equal(await db.productStatusHistory.count({ where: { productId: item.product.id } }), 2);
  });

  test("only owner publication transitions are allowed; first published timestamp survives restore and replay", async () => {
    const f = await fixture(), item = await published(f), id = item.product.id, firstPublished = item.product.publishedAt;
    const key = randomUUID(), body = { expectedVersion: item.product.version };
    const archived = await send("post", `/seller/products/${id}/archive`, f.owner, body, key).expect(200);
    await get(`/products/${id}`).expect(404);
    code(await action(f.owner, id, "publish", 409), "STATUS_CONFLICT");
    const restored = await action(f.owner, id, "restore");
    assert.equal(restored.body.data.product.publishedAt, firstPublished);
    assert.deepEqual((await send("post", `/seller/products/${id}/archive`, f.owner, body, key).expect(200)).body, archived.body);
    assert.equal((await current(id)).publicationStatus, "ACTIVE");
    assert.equal(await db.productStatusHistory.count({ where: { productId: id } }), 4);
  });

  test("moderation preserves reasons and immutable history; seller correction cannot remove a sanction", async () => {
    const f = await fixture(), item = await published(f), id = item.product.id;
    await moderate(id, "block", 403, ordinary);
    const blocked = await moderate(id, "block");
    assert.equal(blocked.body.data.product.publicationStatus, "BLOCKED");
    await get(`/products/${id}`).expect(404);
    await patch(f.owner, id, { description: "<p>Виправлений опис</p>" });
    for (const name of ["publish", "restore", "archive"]) code(await action(f.owner, id, name, 409), "STATUS_CONFLICT");
    assert.equal((await current(id)).publicationStatus, "BLOCKED");
    await moderate(id, "unblock");
    const read = (await get(`/seller/products/${id}`, f.owner).expect(200)).body.data as Detail;
    assert.equal(read.product.blockedReason, null);
    assert.equal(read.history.filter(event => event.reason === "Перевірене рішення модерації").length, 2);
    assert.equal(await db.adminAuditLog.count({ where: { entityId: id, entityType: "PRODUCT" } }), 2);
    assert.equal(await db.notification.count({ where: { recipientUserId: f.owner.id, entityId: id, entityType: "PRODUCT" } }), 2);
    const publicBody = JSON.stringify((await get(`/products/${id}`).expect(200)).body);
    assert.doesNotMatch(publicBody, /blockedReason|ownerStatus|visibilityReason|storageKey|password|actorType/);
  });

  test("unblock revalidates content but can restore under unavailable category/store/owner without public visibility", async () => {
    const f = await fixture(), attr = await definition(f.categoryId, "TEXT", true);
    const item = await published(f, { attributes: [{ attributeId: attr.id, value: "Present" }] }), id = item.product.id;
    await moderate(id, "block");
    await patch(f.owner, id, { attributes: [], description: "" });
    code(await moderate(id, "unblock", 409), "PRODUCT_INCOMPLETE");
    await patch(f.owner, id, { attributes: [{ attributeId: attr.id, value: "Corrected" }], description: "<p>Corrected</p>" });
    await db.category.update({ where: { id: f.categoryId }, data: { status: "INACTIVE" } });
    await db.store.update({ where: { id: f.store.id }, data: { status: "BLOCKED", blockedAt: new Date(), moderationReason: "Store restriction" } });
    await db.user.update({ where: { id: f.owner.id }, data: { status: "BLOCKED", blockedAt: new Date(), blockedReason: "Owner restriction" } });
    const result = await moderate(id, "unblock");
    assert.equal(result.body.data.product.publicationStatus, "ACTIVE"); assert.equal(result.body.data.product.publiclyVisible, false);
    await get(`/products/${id}`).expect(404);
    await get(`/seller/products/${id}`, f.owner).expect(200);
    await get(`/seller/products/${id}/inventory`, f.owner).expect(200);
    await patch(f.owner, id, { name: "Forbidden" }, 403);
  });

  test("public detail follows category ancestors and owner/store status without rewriting Product", async () => {
    const f = await fixture(), item = await published(f), id = item.product.id;
    const parent = await category();
    await db.category.update({ where: { id: f.categoryId }, data: { parentId: parent.id, path: `${parent.path}/child` } });
    await db.category.update({ where: { id: parent.id }, data: { status: "INACTIVE" } });
    await get(`/products/${id}`).expect(404);
    await db.category.update({ where: { id: parent.id }, data: { status: "ACTIVE" } });
    await get(`/products/${id}`).expect(200);
    await db.user.update({ where: { id: f.owner.id }, data: { status: "BLOCKED", blockedAt: new Date(), blockedReason: "Visibility fixture" } });
    await get(`/products/${id}`).expect(404);
    assert.equal((await current(id)).publicationStatus, "ACTIVE");
  });

  test("stock adjustment and exact replay create one movement; concurrent versions prevent lost updates", async () => {
    const f = await fixture(), item = await draft(f, { initialStockQuantity: 5 }), id = item.product.id;
    const key = randomUUID(), body = { productId: id, expectedVersion: 1, quantityDelta: -2, reason: "Inventory correction" };
    const first = await send("post", "/seller/inventory/adjustments", f.owner, body, key).expect(200);
    assert.equal(first.body.data.product.stockQuantity, 3);
    assert.deepEqual((await send("post", "/seller/inventory/adjustments", f.owner, body, key).expect(200)).body, first.body);
    const results = await Promise.all([1, 2].map(quantityDelta => send("post", "/seller/inventory/adjustments", f.owner,
      { productId: id, expectedVersion: 2, quantityDelta, reason: "Concurrent correction" })));
    assert.deepEqual(results.map(result => result.status).sort(), [200, 409]);
    code(results.find(result => result.status === 409)!, "VERSION_CONFLICT");
    const rows = await db.inventoryMovement.findMany({ where: { productId: id } });
    const latest = await current(id);
    assert.equal(rows.length, 3); assert.equal(rows.reduce((sum, row) => sum + row.quantityDelta, 0), latest.stockQuantity);
    assert.equal(latest.version, 3);
    const listed = await get(`/seller/products/${id}/inventory?pageSize=2`, f.owner).expect(200);
    assert.equal(listed.body.data.pagination.total, 3); assert.equal(listed.body.data.items.length, 2);
  });

  test("same-key concurrent stock requests converge to one effect and reject negative or excessive balances", async () => {
    const f = await fixture(), item = await draft(f, { initialStockQuantity: 1 }), id = item.product.id;
    const key = randomUUID(), body = { productId: id, expectedVersion: 1, quantityDelta: -1, reason: "One effect only" };
    const results = await Promise.all([send("post", "/seller/inventory/adjustments", f.owner, body, key), send("post", "/seller/inventory/adjustments", f.owner, body, key)]);
    assert.ok(results.some(result => result.status === 200));
    for (const result of results) if (result.status !== 200) { assert.equal(result.status, 409); code(result, "IDEMPOTENCY_IN_PROGRESS"); }
    await send("post", "/seller/inventory/adjustments", f.owner, body, key).expect(200);
    assert.equal((await current(id)).stockQuantity, 0);
    assert.equal(await db.inventoryMovement.count({ where: { productId: id } }), 2);
    code(await send("post", "/seller/inventory/adjustments", f.owner, { ...body, expectedVersion: 2 }).expect(409), "INSUFFICIENT_STOCK");
    await send("post", "/seller/inventory/adjustments", f.owner, { ...body, expectedVersion: 2, quantityDelta: 2147483647 }).expect(200);
    code(await send("post", "/seller/inventory/adjustments", f.owner, { ...body, expectedVersion: 3, quantityDelta: 1 }).expect(409), "STOCK_LIMIT_EXCEEDED");
  });

  test("movement insert failure rolls stock/version back and leaves no successful replay record", async () => {
    const f = await fixture(), item = await draft(f, { initialStockQuantity: 5 }), id = item.product.id, key = randomUUID();
    const fault = `product_stock_fault_${randomUUID().replaceAll("-", "")}`;
    await db.$executeRawUnsafe(`CREATE FUNCTION "${fault}"() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW."productId" = '${id}'::uuid THEN RAISE EXCEPTION 'isolated stock failure' USING ERRCODE='23514'; END IF; RETURN NEW; END $$`);
    try {
      await db.$executeRawUnsafe(`CREATE TRIGGER "${fault}" BEFORE INSERT ON "InventoryMovement" FOR EACH ROW EXECUTE FUNCTION "${fault}"()`);
      await send("post", "/seller/inventory/adjustments", f.owner, { productId: id, expectedVersion: 1, quantityDelta: 2, reason: "Rollback fixture" }, key).expect(500);
      assert.equal((await current(id)).stockQuantity, 5); assert.equal((await current(id)).version, 1);
      assert.equal(await db.inventoryMovement.count({ where: { productId: id } }), 1);
      const claim = await db.idempotencyRecord.findFirstOrThrow({ where: { actorUserId: f.owner.id, key } });
      assert.equal(claim.status, "PROCESSING"); assert.equal(claim.responseStatus, null);
    } finally {
      await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS "${fault}" ON "InventoryMovement"`);
      await db.$executeRawUnsafe(`DROP FUNCTION "${fault}"()`);
    }
  });

  test("notification insert failure rolls moderation, history and audit back together", async () => {
    const f = await fixture(), item = await published(f), id = item.product.id, key = randomUUID();
    const fault = `product_notification_fault_${randomUUID().replaceAll("-", "")}`;
    await db.$executeRawUnsafe(`CREATE FUNCTION "${fault}"() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW."entityId" = '${id}'::uuid THEN RAISE EXCEPTION 'isolated notification failure' USING ERRCODE='23514'; END IF; RETURN NEW; END $$`);
    try {
      await db.$executeRawUnsafe(`CREATE TRIGGER "${fault}" BEFORE INSERT ON "Notification" FOR EACH ROW EXECUTE FUNCTION "${fault}"()`);
      await moderate(id, "block", 500, admin, key);
      assert.equal((await current(id)).publicationStatus, "ACTIVE"); assert.equal((await current(id)).version, item.product.version);
      assert.equal(await db.productStatusHistory.count({ where: { productId: id } }), 2);
      assert.equal(await db.adminAuditLog.count({ where: { entityId: id } }), 0);
      assert.equal(await db.notification.count({ where: { entityId: id } }), 0);
      assert.equal((await db.idempotencyRecord.findFirstOrThrow({ where: { actorUserId: admin.id, key } })).status, "PROCESSING");
    } finally {
      await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS "${fault}" ON "Notification"`);
      await db.$executeRawUnsafe(`DROP FUNCTION "${fault}"()`);
    }
  });

  test("images enforce upload ownership, exact ordering, one primary and last-image protection", async () => {
    const f = await fixture(), other = await fixture(), item = await draft(f), another = await draft(other), id = item.product.id;
    const foreign = await uploadRecord(other.owner, another.product.id);
    await send("post", `/seller/products/${id}/images`, f.owner, { uploadId: foreign.id, expectedVersion: 1 }).expect(404);
    await attach(f.owner, id); const attached = await attach(f.owner, id);
    const ids = attached.images.map(image => image.id).reverse();
    const ordered = await send("put", `/seller/products/${id}/images/order`, f.owner,
      { imageIds: ids, primaryImageId: ids[1], expectedVersion: attached.product.version }).expect(200);
    assert.deepEqual(ordered.body.data.images.map((image: { id: string }) => image.id), ids);
    assert.equal(ordered.body.data.images.filter((image: { isPrimary: boolean }) => image.isPrimary).length, 1);
    code(await send("put", `/seller/products/${id}/images/order`, f.owner,
      { imageIds: [ids[0], ids[0]], primaryImageId: ids[0], expectedVersion: (await current(id)).version }).expect(409), "IMAGE_ORDER_INVALID");
    await action(f.owner, id, "publish");
    const removed = await send("delete", `/seller/products/${id}/images/${ids[1]}`, f.owner, { expectedVersion: (await current(id)).version }).expect(200);
    assert.equal(removed.body.data.images[0].isPrimary, true); assert.equal(removed.body.data.images[0].position, 0);
    code(await send("delete", `/seller/products/${id}/images/${ids[0]}`, f.owner, { expectedVersion: (await current(id)).version }).expect(409), "IMAGE_REQUIRED");
    assert.equal(await db.uploadedFile.count({ where: { productId: id, deletedAt: null } }), 2);
  });

  test("image duplicate, limit, foreign nested ids and alt edits do not bypass version or ownership", async () => {
    const f = await fixture(), item = await draft(f), id = item.product.id;
    const first = await attach(f.owner, id), file = await db.productImage.findUniqueOrThrow({ where: { id: first.images[0]!.id } });
    code(await send("post", `/seller/products/${id}/images`, f.owner, { uploadId: file.uploadedFileId, expectedVersion: first.product.version }).expect(409), "IMAGE_ALREADY_ATTACHED");
    await send("patch", `/seller/products/${id}/images/${randomUUID()}`, f.owner, { altText: "foreign", expectedVersion: first.product.version }).expect(404);
    const changed = await send("patch", `/seller/products/${id}/images/${file.id}`, f.owner, { altText: "  Опис фото  ", expectedVersion: first.product.version }).expect(200);
    assert.equal(changed.body.data.images[0].altText, "Опис фото");
    for (let i = 1; i < 10; i++) await attach(f.owner, id);
    const extra = await uploadRecord(f.owner, id);
    code(await send("post", `/seller/products/${id}/images`, f.owner, { uploadId: extra.id, expectedVersion: (await current(id)).version }).expect(409), "IMAGE_LIMIT_REACHED");
    assert.equal(await db.productImage.count({ where: { productId: id } }), 10);
  });

  test("concurrent first attribute uses in different stores both succeed with one permanent marker", async () => {
    const c = await category(), attr = await definition(c.id, "BOOLEAN"), first = await fixture(c.id), second = await fixture(c.id);
    const results = await Promise.all([first, second].map(f => send("post", "/seller/products", f.owner,
      input(c.id, { attributes: [{ attributeId: attr.id, value: false }] }))));
    assert.deepEqual(results.map(result => result.status), [201, 201]);
    assert.equal(await db.productAttributeValue.count({ where: { attributeId: attr.id } }), 2);
    assert.ok((await db.categoryAttribute.findUniqueOrThrow({ where: { id: attr.id } })).firstUsedAt);
  });

  test("publication and adding a required schema field cannot commit an incomplete active product", async () => {
    const f = await fixture(), item = await draft(f), id = item.product.id;
    await attach(f.owner, id);
    const categoryRow = await db.category.findUniqueOrThrow({ where: { id: f.categoryId } });
    const results = await Promise.all([
      send("post", `/seller/products/${id}/publish`, f.owner, { expectedVersion: (await current(id)).version }),
      send("post", `/admin/categories/${f.categoryId}/attributes`, admin,
        { expectedVersion: categoryRow.version, reason: "Concurrent required field", name: "Required field", slug: "required-race", type: "TEXT", required: true }),
    ]);
    assert.ok(results[0]!.status === 200 || results[0]!.status === 409);
    assert.ok(results[1]!.status === 201 || results[1]!.status === 409);
    assert.ok(!(results[0]!.status === 200 && results[1]!.status === 201));
    if ((await current(id)).publicationStatus === "ACTIVE") assert.equal(await db.categoryAttribute.count({ where: { categoryId: f.categoryId, required: true, status: "ACTIVE" } }), 0);
  });

  test("write authorization is rechecked under locks after middleware accepted the user", async () => {
    const f = await fixture(), item = await draft(f), id = item.product.id, key = randomUUID();
    let pending: Promise<Response> | undefined;
    await db.$transaction(async tx => {
      await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${f.owner.id}::uuid FOR NO KEY UPDATE`;
      pending = send("patch", `/seller/products/${id}`, f.owner, { expectedVersion: 1, name: "Forbidden after check" }, key).then(result => result);
      const deadline = Date.now() + 3000;
      while (!await db.idempotencyRecord.findFirst({ where: { actorUserId: f.owner.id, key } })) {
        assert.ok(Date.now() < deadline, "request must acquire a claim after middleware");
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      await tx.user.update({ where: { id: f.owner.id }, data: { status: "BLOCKED", blockedAt: new Date(), blockedReason: "Concurrent block fixture" } });
    }, { timeout: 5000 });
    const result = await pending!;
    assert.equal(result.status, 403); code(result, "ACCOUNT_BLOCKED");
    assert.equal((await current(id)).name, item.product.name); assert.equal((await current(id)).version, 1);
  });
});
