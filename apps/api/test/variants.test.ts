import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import request, { type Response } from "supertest";
import type { detailDTO } from "../src/products/dto.js";
import type { OptionsInput } from "../src/products/validation.js";

const testDatabase = process.env.DATABASE_TEST_URL;
if (testDatabase) assert.match(new URL(testDatabase).pathname, /(?:^|[_/-])test(?:ing)?(?:$|[_-])/i, "Variant fixtures require an isolated test database");
process.env.DATABASE_URL = testDatabase ?? "postgresql://test:test@127.0.0.1:1/variant_test";
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "variant-integration-only-secret-".repeat(4);
process.env.APP_ORIGIN = "http://localhost:8088";
process.env.LOG_LEVEL = "silent";
const { createApp } = await import("../src/app.js");
const { db } = await import("../src/db.js");
const { signAccess } = await import("../src/auth/crypto.js");
const app = createApp({ credentialLimit: 1000, mailer: async () => {} });
const prefix = `variant-${randomUUID().slice(0, 8)}`;
const actorIds: string[] = [];
type Actor = { id: string; bearer: string };
type Detail = ReturnType<typeof detailDTO>;
type Fixture = Awaited<ReturnType<typeof fixture>>;
let admin: Actor;

async function actor(role: "USER" | "ADMIN" = "USER"): Promise<Actor> {
  const user = await db.user.create({ data: { email: `${prefix}-${randomUUID()}@example.invalid`, firstName: "Variant",
    lastName: "Fixture", displayName: "Stock operator", passwordHash: "unused-variant-fixture-hash", role, notificationPreference: { create: {} } } });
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
  const req = request(app).get(`/api/v1${path}`); return as ? req.set("Authorization", as.bearer) : req;
}
function code(response: Response, expected: string) { assert.equal(response.body.error.code, expected); assert.ok(response.body.error.requestId); }
async function fixture() {
  const owner = await actor(), slug = `${prefix}-${randomUUID()}`;
  const store = await db.store.create({ data: { ownerId: owner.id, name: "Variant store", slug,
    shortDescription: "Variant isolated HTTP fixture", status: "ACTIVE", lowStockThreshold: 3 } });
  const category = await db.category.create({ data: { name: "Variant category", slug, path: slug, status: "ACTIVE" } });
  return { owner, store, category };
}
function createBody(f: Fixture, fields: Record<string, unknown> = {}) {
  return { mode: "VARIANTS", categoryId: f.category.id, name: "Phone with variants", slug: `${prefix}-${randomUUID()}`,
    description: "<p>Variant product description</p>", priceMinor: "100000", salePriceMinor: "80000", attributes: [], ...fields };
}
async function draft(f: Fixture, fields: Record<string, unknown> = {}) {
  return (await send("post", "/seller/products", f.owner, createBody(f, fields)).expect(201)).body.data as Detail;
}
async function current(id: string) { return db.product.findUniqueOrThrow({ where: { id } }); }
async function live(f: Fixture, id: string) { return (await get(`/seller/products/${id}`, f.owner).expect(200)).body.data as Detail; }
async function mutate(f: Fixture, id: string, suffix: string, fields: Record<string, unknown> = {}, status = 200, method: "post" | "patch" | "put" = "post") {
  return send(method, `/seller/products/${id}${suffix}`, f.owner, { expectedVersion: (await current(id)).version, ...fields }).expect(status);
}
function customOptions(): OptionsInput["options"] {
  return [{ name: "Color", categoryAttributeId: null, values: [
    { label: "Black", value: "black", categoryAttributeOptionId: null }, { label: "Blue", value: "blue", categoryAttributeOptionId: null }] },
  { name: "Capacity", categoryAttributeId: null, values: [
    { label: "256 GB", value: "256", categoryAttributeOptionId: null }, { label: "512 GB", value: "512", categoryAttributeOptionId: null }] }];
}
function optionsPayload(detail: Detail): OptionsInput["options"] {
  return detail.options.map(option => ({ id: option.id, name: option.name, categoryAttributeId: option.categoryAttributeId,
    values: option.values.map(value => ({ id: value.id, label: value.label, value: value.value, categoryAttributeOptionId: value.categoryAttributeOptionId })) }));
}
async function configured(f: Fixture) {
  const item = await draft(f);
  return (await mutate(f, item.product.id, "/options", { options: customOptions() }, 200, "put")).body.data as Detail;
}
function selection(detail: Detail, color = 0, capacity = 0) { return [detail.options[0]!.values[color]!.id, detail.options[1]!.values[capacity]!.id]; }
async function add(f: Fixture, detail: Detail, indices = [0, 0], fields: Record<string, unknown> = {}, status = 201) {
  return mutate(f, detail.product.id, "/variants", { optionValueIds: selection(detail, indices[0], indices[1]),
    sku: `${prefix}-${randomUUID()}`, priceOverrideMinor: null, salePriceOverrideMinor: null, initialStockQuantity: 0, ...fields }, status);
}
async function attach(f: Fixture, id: string) {
  const file = await db.uploadedFile.create({ data: { ownerUserId: f.owner.id, productId: id, storageKey: `${randomUUID()}.webp`,
    purpose: "PRODUCT", mimeType: "image/webp", sizeBytes: 44, width: 1, height: 1, sha256: "b".repeat(64) } });
  return (await mutate(f, id, "/images", { uploadId: file.id })).body.data as Detail;
}
async function publish(f: Fixture, id: string) { await attach(f, id); return (await mutate(f, id, "/publish")).body.data as Detail; }
async function canonical(f: Fixture, required = true) {
  return db.categoryAttribute.create({ data: { categoryId: f.category.id, name: "Color", slug: `color-${randomUUID()}`,
    type: "SELECT", variantable: true, required, options: { create: [{ label: "Black", value: "black" }, { label: "Blue", value: "blue" }] } }, include: { options: true } });
}

after(async () => {
  if (testDatabase && actorIds.length) {
    await db.authSession.updateMany({ where: { userId: { in: actorIds } }, data: { revokedAt: new Date() } });
    await db.user.updateMany({ where: { id: { in: actorIds } }, data: { status: "BLOCKED", blockedAt: new Date(), blockedReason: "Completed isolated variant fixture" } });
  }
  await db.$disconnect();
});

describe("variant HTTP transactions", { skip: !testDatabase, concurrency: false }, () => {
  before(async () => { admin = await actor("ADMIN"); });

  test("strict create modes preserve legacy simple requests and variant parents have no SKU or stock movement", async () => {
    const f = await fixture(), item = await draft(f);
    assert.equal(item.product.hasVariants, true); assert.equal(item.product.stockQuantity, null); assert.equal(item.product.sku, null);
    assert.equal(item.product.version, 1); assert.equal(item.modeTransition.allowed, true);
    assert.deepEqual(item.variantSummary, { activeVariantCount: 0, inStockVariantCount: 0, minEffectivePriceMinor: null, maxEffectivePriceMinor: null });
    assert.equal(await db.skuRegistry.count({ where: { productId: item.product.id } }), 0);
    assert.equal(await db.inventoryMovement.count({ where: { productId: item.product.id } }), 0);
    for (const fields of [{ sku: "NO" }, { initialStockQuantity: 0 }, { hasVariants: true }, { mode: "SIMPLE" }, { mode: "OTHER" }]) {
      await send("post", "/seller/products", f.owner, createBody(f, fields)).expect(400);
    }
    const body = createBody(f, { sku: "  legacy-sku  ", initialStockQuantity: 0 }); delete (body as Record<string, unknown>).mode;
    const simple = (await send("post", "/seller/products", f.owner, body).expect(201)).body.data as Detail;
    assert.equal(simple.product.hasVariants, false); assert.equal(simple.product.sku, "LEGACY-SKU");
    assert.equal(await db.inventoryMovement.count({ where: { productId: simple.product.id, reason: "INITIAL_STOCK" } }), 1);
    await mutate(f, item.product.id, "", { sku: "PARENT" }, 400, "patch");
    await mutate(f, item.product.id, "", { mode: "SIMPLE" }, 400, "patch");
  });

  test("mode changes preserve the closed zero journal and reject adjusted, referenced, published or configured variant history", async () => {
    const f = await fixture(), item = await draft(f, { mode: "SIMPLE", sku: "MODE-ZERO", initialStockQuantity: 0 }), id = item.product.id;
    const initial = await db.inventoryMovement.findFirstOrThrow({ where: { productId: id } });
    await mutate(f, id, "/mode", { mode: "VARIANTS" });
    assert.equal(await db.skuRegistry.count({ where: { productId: id } }), 0);
    code(await mutate(f, id, "/mode", { mode: "VARIANTS" }, 409), "STATUS_CONFLICT");
    await mutate(f, id, "/options", { options: customOptions() }, 200, "put");
    await mutate(f, id, "/mode", { mode: "SIMPLE", sku: "MODE-RETURN" });
    assert.equal(await db.productOption.count({ where: { productId: id } }), 0);
    assert.equal((await db.inventoryMovement.findFirstOrThrow({ where: { productId: id } })).id, initial.id);
    assert.equal(await db.inventoryMovement.count({ where: { productId: id } }), 1);
    const variantStart = await draft(f);
    await mutate(f, variantStart.product.id, "/mode", { mode: "SIMPLE", sku: "MODE-NEW-INITIAL" });
    assert.equal(await db.inventoryMovement.count({ where: { productId: variantStart.product.id } }), 1);
    const adjusted = await draft(f, { mode: "SIMPLE", sku: "ADJUSTED", initialStockQuantity: 0 });
    for (const quantityDelta of [1, -1]) await send("post", "/seller/inventory/adjustments", f.owner,
      { productId: adjusted.product.id, expectedVersion: (await current(adjusted.product.id)).version, quantityDelta, reason: "Zero after adjustment" }).expect(200);
    code(await mutate(f, adjusted.product.id, "/mode", { mode: "VARIANTS" }, 409), "PRODUCT_MODE_CHANGE_NOT_ALLOWED");
    const referenced = await draft(f, { mode: "SIMPLE", sku: "REFERENCED", initialStockQuantity: 0 });
    const cart = await db.cart.create({ data: { userId: f.owner.id } });
    await db.cartItem.create({ data: { cartId: cart.id, productId: referenced.product.id, itemKey: `product:${referenced.product.id}`, quantity: 1 } });
    code(await mutate(f, referenced.product.id, "/mode", { mode: "VARIANTS" }, 409), "PRODUCT_MODE_CHANGE_NOT_ALLOWED");
    const configuredItem = await configured(f); await add(f, configuredItem);
    code(await mutate(f, configuredItem.product.id, "/mode", { mode: "SIMPLE", sku: "CANNOT-REVERSE" }, 409), "PRODUCT_MODE_CHANGE_NOT_ALLOWED");
    const published = await publish(f, configuredItem.product.id);
    assert.equal(published.modeTransition.allowed, false);
  });

  test("canonical axes require explicit scalar promotion and satisfy only their own required attribute with complete active variants", async () => {
    const f = await fixture(), attribute = await canonical(f);
    const extra = await db.categoryAttribute.create({ data: { categoryId: f.category.id, name: "Material", slug: "material", type: "TEXT", required: true } });
    const item = await draft(f, { attributes: [{ attributeId: attribute.id, value: attribute.options[0]!.id }] }), id = item.product.id;
    const firstUsed = (await db.categoryAttribute.findUniqueOrThrow({ where: { id: attribute.id } })).firstUsedAt;
    const options = [{ name: "Color", categoryAttributeId: attribute.id, values: attribute.options.map(option => ({ label: option.label, value: option.value, categoryAttributeOptionId: option.id })) }];
    code(await mutate(f, id, "/options", { options }, 409, "put"), "ATTRIBUTE_VALUE_OVERLAP");
    const configuredItem = (await mutate(f, id, "/options", { options, replaceAttributeIds: [attribute.id] }, 200, "put")).body.data as Detail;
    assert.equal(configuredItem.attributes.length, 0);
    assert.equal((await db.categoryAttribute.findUniqueOrThrow({ where: { id: attribute.id } })).firstUsedAt?.getTime(), firstUsed?.getTime());
    code(await mutate(f, id, "", { attributes: [{ attributeId: attribute.id, value: attribute.options[1]!.id }] }, 409, "patch"), "ATTRIBUTE_VALUE_OVERLAP");
    await attach(f, id);
    code(await mutate(f, id, "/publish", {}, 409), "VARIANT_OPTIONS_INCOMPLETE");
    await mutate(f, id, "/variants", { optionValueIds: [configuredItem.options[0]!.values[0]!.id], sku: "CANONICAL-ONE",
      priceOverrideMinor: null, salePriceOverrideMinor: null, initialStockQuantity: 0 }, 201);
    code(await mutate(f, id, "/publish", {}, 409), "PRODUCT_INCOMPLETE");
    await mutate(f, id, "", { attributes: [{ attributeId: extra.id, value: "Aluminum" }] }, 200, "patch");
    await mutate(f, id, "/publish");
    await mutate(f, id, "", { attributes: [] }, 400, "patch");
    assert.equal((await get(`/products/${id}`).expect(200)).body.data.attributes.length, 1);
  });

  test("axis configuration validates canonical scope, normalized names, foreign IDs and immutable referenced identities", async () => {
    const f = await fixture(), other = await fixture(), item = await configured(f), otherItem = await configured(other), id = item.product.id;
    await mutate(f, id, "/options", { options: [{ ...customOptions()[0], name: "Color" }, { ...customOptions()[1], name: " color " }] }, 400, "put");
    await mutate(f, id, "/options", { options: optionsPayload(otherItem) }, 404, "put");
    const foreignAttribute = await canonical(other);
    await mutate(f, id, "/options", { options: [{ name: "Foreign", categoryAttributeId: foreignAttribute.id,
      values: [{ label: "Black", value: "black", categoryAttributeOptionId: foreignAttribute.options[0]!.id }] }] }, 400, "put");
    await add(f, item);
    code(await mutate(f, id, "/options", { options: [] }, 409, "put"), "VARIANT_CONFIGURATION_LOCKED");
    const changed = optionsPayload(await live(f, id)); changed[0]!.values[0]!.value = "changed-identity";
    code(await mutate(f, id, "/options", { options: changed }, 409, "put"), "VARIANT_CONFIGURATION_LOCKED");
    const removed = optionsPayload(await live(f, id)); removed[0]!.values.shift();
    code(await mutate(f, id, "/options", { options: removed }, 409, "put"), "VARIANT_CONFIGURATION_LOCKED");
    const metadata = optionsPayload(await live(f, id)); metadata[0]!.name = "Finish"; metadata[0]!.values[0]!.label = "Historical black";
    metadata[0]!.values.push({ label: "Green", value: "green", categoryAttributeOptionId: null });
    const updated = (await mutate(f, id, "/options", { options: metadata.reverse() }, 200, "put")).body.data as Detail;
    assert.equal(updated.options[1]!.id, item.options[0]!.id);
    assert.equal(updated.options[1]!.values[0]!.label, "Historical black");
    assert.equal(updated.variants[0]!.optionValueIds.includes(item.options[0]!.values[0]!.id), true);
  });

  test("internal-looking seller names and technical values remain editable through collision-free temporary slots", async () => {
    const f = await fixture(), item = await configured(f), id = item.product.id;
    const names = optionsPayload(item);
    names[1]!.name = `__option_${item.options[0]!.id}`;
    names[0]!.values.push({ label: "Internal-looking value", value: `__value_${item.options[0]!.values[1]!.id}`, categoryAttributeOptionId: null });
    const configuredItem = (await mutate(f, id, "/options", { options: names }, 200, "put")).body.data as Detail;
    await add(f, configuredItem);
    const before = await live(f, id), variant = before.variants[0]!;
    // Both the existing and requested text deliberately occupy the old fixed temporary slots.
    const unchanged = (await mutate(f, id, "/options", { options: optionsPayload(before) }, 200, "put")).body.data as Detail;
    assert.equal(unchanged.product.version, before.product.version + 1);
    const edited = optionsPayload(unchanged);
    edited[0]!.values[0]!.label = "Updated referenced label";
    edited[0]!.values[1]!.value = `__value_${item.options[0]!.values[1]!.id}_1`;
    edited[0]!.values.reverse();
    const updated = (await mutate(f, id, "/options", { options: edited.reverse() }, 200, "put")).body.data as Detail;
    assert.equal(updated.options[0]!.name, `__option_${item.options[0]!.id}`);
    assert.equal(updated.options[1]!.values.find(value => value.id === item.options[0]!.values[1]!.id)!.value,
      `__value_${item.options[0]!.values[1]!.id}_1`);
    assert.equal(updated.options[1]!.values.find(value => value.id === item.options[0]!.values[0]!.id)!.label, "Updated referenced label");
    assert.deepEqual(updated.variants[0]!.optionValueIds, variant.optionValueIds);
    assert.equal(updated.variants[0]!.combinationKey, variant.combinationKey);
    assert.equal(await db.inventoryMovement.count({ where: { variantId: variant.id } }), 1);
  });

  test("variant creation validates full real combinations, one value per axis, duplicate inactive combinations and store-wide SKU", async () => {
    const f = await fixture(), item = await configured(f), other = await configured(f);
    const first = (await add(f, item, [0, 0], { sku: "  unique-variant  " })).body.data as Detail;
    const variant = first.variants[0]!;
    assert.equal(variant.sku, "UNIQUE-VARIANT"); assert.equal(variant.combinationKey, selection(item).sort().join("|"));
    assert.equal(await db.inventoryMovement.count({ where: { variantId: variant.id, reason: "INITIAL_STOCK", quantityDelta: 0 } }), 1);
    await add(f, item, [0, 1], { optionValueIds: [selection(item)[0]] }, 400);
    await add(f, item, [0, 1], { optionValueIds: [selection(item)[0], selection(item)[0]] }, 400);
    await add(f, item, [0, 1], { optionValueIds: selection(other) }, 400);
    await add(f, item, [0, 1], { isActive: false }, 400);
    await add(f, item, [0, 1], { combinationKey: "client-forged" }, 400);
    code(await add(f, item, [0, 1], { sku: "UNIQUE-VARIANT" }, 409), "SKU_ALREADY_EXISTS");
    await mutate(f, item.product.id, `/variants/${variant.id}/deactivate`);
    code(await add(f, item, [0, 0], {}, 409), "VARIANT_COMBINATION_EXISTS");
    await mutate(f, item.product.id, `/variants/${variant.id}`, { optionValueIds: selection(item, 1, 0) }, 400, "patch");
    await mutate(f, item.product.id, `/variants/${variant.id}`, { stockQuantity: 100 }, 400, "patch");
    await mutate(f, item.product.id, `/variants/${randomUUID()}`, { sku: "FOREIGN" }, 404, "patch");
    await draft(f, { mode: "SIMPLE", sku: "SIMPLE-SHARED", initialStockQuantity: 0 });
    code(await add(f, item, [0, 1], { sku: "simple-shared" }, 409), "SKU_ALREADY_EXISTS");
  });

  test("public selection resolves actual active combinations including zero stock and never invents Blue 512", async () => {
    const f = await fixture(), item = await configured(f), id = item.product.id;
    await add(f, item, [0, 0], { initialStockQuantity: 5 });
    await add(f, item, [0, 1], { priceOverrideMinor: "120000" });
    await add(f, item, [1, 0], { initialStockQuantity: 1 });
    await publish(f, id);
    const data = (await get(`/products/${id}`).expect(200)).body.data;
    assert.equal(data.product.hasVariants, true); assert.equal(data.product.sku, null); assert.equal(data.product.stockQuantity, null);
    assert.deepEqual(data.variantSummary, { activeVariantCount: 3, inStockVariantCount: 2, minEffectivePriceMinor: "80000", maxEffectivePriceMinor: "120000" });
    assert.doesNotMatch(JSON.stringify(data), /combinationKey|ownerStatus|modeTransition|storageKey|blockedReason|version/);
    const selected = (await get(`/products/${id}/variant-selection?optionValueIds=${selection(item, 0, 1).reverse().join(",")}`).expect(200)).body.data.variant;
    assert.equal(selected.effectivePriceMinor, "120000"); assert.equal(selected.discountPercent, null); assert.equal(selected.availability, "OUT_OF_STOCK");
    await get(`/products/${id}/variant-selection?optionValueIds=${selection(item, 1, 1).join(",")}`).expect(404);
    await get(`/products/${id}/variant-selection?optionValueIds=${selection(item)[0]}`).expect(400);
    await get(`/products/${id}/variant-selection?optionValueIds=${randomUUID()},${selection(item)[1]}`).expect(400);
    const blue = (await live(f, id)).variants.find(variant => variant.optionValueIds.includes(item.options[0]!.values[1]!.id))!;
    await mutate(f, id, `/variants/${blue.id}/deactivate`);
    await get(`/products/${id}/variant-selection?optionValueIds=${selection(item, 1, 0).join(",")}`).expect(404);
    const after = (await get(`/products/${id}`).expect(200)).body.data;
    assert.equal(after.options[0].values.length, 1); assert.equal(after.variants.length, 2);
  });

  test("exact prices implement null, explicit zero, bigint precedence and atomic parent validation including inactive variants", async () => {
    const f = await fixture(), item = await configured(f), id = item.product.id;
    let detail = (await add(f, item, [0, 0], { priceOverrideMinor: "120000" })).body.data as Detail;
    const firstId = detail.variants[0]!.id;
    assert.equal(detail.variants[0]!.regularPriceMinor, "120000"); assert.equal(detail.variants[0]!.effectivePriceMinor, "120000");
    detail = (await mutate(f, id, `/variants/${firstId}`, { priceOverrideMinor: null, salePriceOverrideMinor: "0" }, 200, "patch")).body.data as Detail;
    assert.equal(detail.variants[0]!.effectivePriceMinor, "0"); assert.equal(detail.variants[0]!.discountPercent, 100);
    detail = (await mutate(f, id, `/variants/${firstId}`, { priceOverrideMinor: "0", salePriceOverrideMinor: null }, 200, "patch")).body.data as Detail;
    assert.equal(detail.variants[0]!.regularPriceMinor, "0"); assert.equal(detail.variants[0]!.effectivePriceMinor, "0"); assert.equal(detail.variants[0]!.discountPercent, null);
    await mutate(f, id, `/variants/${firstId}`, { priceOverrideMinor: "9223372036854775807", salePriceOverrideMinor: "9223372036854775806" }, 200, "patch");
    detail = (await mutate(f, id, `/variants/${firstId}`, { priceOverrideMinor: null, salePriceOverrideMinor: "70000" }, 200, "patch")).body.data as Detail;
    assert.equal(detail.variants[0]!.discountPercent, 30);
    await mutate(f, id, `/variants/${firstId}/deactivate`);
    const before = await current(id);
    code(await mutate(f, id, "", { priceMinor: "60000", salePriceMinor: null }, 409, "patch"), "VARIANT_PRICE_CONFLICT");
    assert.equal((await current(id)).version, before.version); assert.equal((await current(id)).priceMinor, before.priceMinor);
    await mutate(f, id, `/variants/${firstId}`, { priceOverrideMinor: "9223372036854775808" }, 400, "patch");
    code(await mutate(f, id, `/variants/${firstId}`, { priceOverrideMinor: "0", salePriceOverrideMinor: "0" }, 409, "patch"), "VARIANT_PRICE_CONFLICT");
  });

  test("retired canonical metadata preserves historical labels and reactivation but prevents creation using reused retired values", async () => {
    const f = await fixture(), definition = await canonical(f), initial = await configured(f), id = initial.product.id;
    const options = customOptions(); options[0] = { name: "Seller color", categoryAttributeId: definition.id,
      values: definition.options.map(option => ({ label: `Seller ${option.label}`, value: option.value, categoryAttributeOptionId: option.id })) };
    const item = (await mutate(f, id, "/options", { options }, 200, "put")).body.data as Detail;
    await add(f, item, [0, 0]);
    const selectedId = (await live(f, id)).variants[0]!.id;
    await db.categoryAttributeOption.update({ where: { id: definition.options[0]!.id }, data: { isActive: false } });
    await add(f, item, [0, 1], {}, 400);
    await mutate(f, id, `/variants/${selectedId}/deactivate`);
    await mutate(f, id, `/variants/${selectedId}/activate`);
    await publish(f, id);
    const publicBody = (await get(`/products/${id}`).expect(200)).body.data;
    assert.equal(publicBody.options[0].values[0].label, `Seller ${definition.options[0]!.label}`);
    await get(`/products/${id}/variant-selection?optionValueIds=${selection(item).join(",")}`).expect(200);
    assert.equal((await live(f, id)).options[0]!.values[0]!.canonicalAvailable, false);
    await db.categoryAttribute.update({ where: { id: definition.id }, data: { status: "INACTIVE" } });
    await add(f, item, [1, 0], {}, 400);
    const metadata = optionsPayload(await live(f, id)); metadata[0]!.values[0]!.label = "Preserved retired choice";
    await mutate(f, id, "/options", { options: metadata }, 200, "put");
    await mutate(f, id, "", { name: "Still commercially valid" }, 200, "patch");
    await get(`/products/${id}`).expect(200);
  });

  test("active products retain a complete active variant; archive permits retirement and restore revalidates", async () => {
    const f = await fixture(), item = await configured(f), id = item.product.id;
    const detail = (await add(f, item)).body.data as Detail, variantId = detail.variants[0]!.id;
    await publish(f, id);
    code(await mutate(f, id, `/variants/${variantId}/deactivate`, {}, 409), "VARIANT_OPTIONS_INCOMPLETE");
    await mutate(f, id, "/archive");
    await mutate(f, id, `/variants/${variantId}/deactivate`);
    code(await mutate(f, id, "/restore", {}, 409), "VARIANT_OPTIONS_INCOMPLETE");
    await mutate(f, id, `/variants/${variantId}/activate`);
    await mutate(f, id, "/restore");
    assert.equal((await get(`/products/${id}`).expect(200)).body.data.product.availability, "OUT_OF_STOCK");
  });

  test("variant content, shared images, moderation and owner restrictions retain existing authorization and visibility rules", async () => {
    const f = await fixture(), other = await fixture(), item = await configured(f), id = item.product.id;
    const detail = (await add(f, item)).body.data as Detail, variantId = detail.variants[0]!.id;
    for (const suffix of ["", "/options", "/variants", "/inventory"]) await get(`/seller/products/${id}${suffix}`, other.owner).expect(404);
    await send("patch", `/seller/products/${id}/variants/${variantId}`, other.owner, { expectedVersion: detail.product.version, sku: "FOREIGN" }).expect(404);
    await request(app).post(`/api/v1/seller/products/${id}/variants/${variantId}/deactivate`)
      .set("Authorization", f.owner.bearer).set("Idempotency-Key", randomUUID()).send({ expectedVersion: detail.product.version }).expect(403);
    const attached = await attach(f, id);
    await mutate(f, id, `/images/${attached.images[0]!.id}`, { altText: "Shared variant photo" }, 200, "patch");
    await mutate(f, id, "/publish");
    await get(`/admin/products/${id}`, admin).expect(200);
    await send("post", `/admin/products/${id}/block`, admin, { expectedVersion: (await current(id)).version, reason: "Variant moderation fixture" }).expect(200);
    await get(`/products/${id}`).expect(404);
    await get(`/products/${id}/variant-selection?optionValueIds=${selection(item).join(",")}`).expect(404);
    await mutate(f, id, `/variants/${variantId}`, { sku: "CORRECTED-WHILE-BLOCKED" }, 200, "patch");
    assert.equal((await current(id)).publicationStatus, "BLOCKED");
    await send("post", `/admin/products/${id}/unblock`, admin, { expectedVersion: (await current(id)).version, reason: "Corrected variant content" }).expect(200);
    const publicDetail = (await get(`/products/${id}`).expect(200)).body.data;
    assert.equal(publicDetail.images[0].altText, "Shared variant photo"); assert.equal(publicDetail.variants[0].sku, "CORRECTED-WHILE-BLOCKED");
    await db.user.update({ where: { id: f.owner.id }, data: { status: "BLOCKED", blockedAt: new Date(), blockedReason: "Restricted owner fixture" } });
    for (const suffix of ["", "/options", "/variants", "/inventory"]) await get(`/seller/products/${id}${suffix}`, f.owner).expect(200);
    await get("/seller/inventory", f.owner).expect(200);
    await mutate(f, id, `/variants/${variantId}`, { sku: "FORBIDDEN" }, 403, "patch");
    await get(`/products/${id}`).expect(404);
  });

  test("concurrent variant writes use aggregate versions and identical create keys have one selection, SKU and initial movement", async () => {
    const f = await fixture(), item = await configured(f), id = item.product.id, key = randomUUID();
    const body = { expectedVersion: item.product.version, optionValueIds: selection(item), sku: "CONCURRENT-ONE",
      priceOverrideMinor: null, salePriceOverrideMinor: null, initialStockQuantity: 2 };
    const results = await Promise.all([send("post", `/seller/products/${id}/variants`, f.owner, body, key), send("post", `/seller/products/${id}/variants`, f.owner, body, key)]);
    assert.ok(results.some(result => result.status === 201));
    for (const result of results) if (result.status !== 201) { assert.equal(result.status, 409); code(result, "IDEMPOTENCY_IN_PROGRESS"); }
    const replay = await send("post", `/seller/products/${id}/variants`, f.owner, body, key).expect(201);
    const variantId = replay.body.data.variants[0].id;
    assert.equal(await db.productVariant.count({ where: { productId: id } }), 1);
    assert.equal(await db.productVariantOptionValue.count({ where: { variantId } }), 2);
    assert.equal(await db.inventoryMovement.count({ where: { variantId } }), 1);
    const version = (await current(id)).version;
    const concurrent = await Promise.all([send("patch", `/seller/products/${id}`, f.owner, { expectedVersion: version, name: "Aggregate content race" }),
      send("patch", `/seller/products/${id}/variants/${variantId}`, f.owner, { expectedVersion: version, sku: "AGGREGATE-SKU-RACE" })]);
    assert.deepEqual(concurrent.map(result => result.status).sort(), [200, 409]);
    code(concurrent.find(result => result.status === 409)!, "VERSION_CONFLICT");
    assert.equal((await current(id)).version, version + 1);
    assert.deepEqual((await send("post", `/seller/products/${id}/variants`, f.owner, body, key).expect(201)).body, replay.body);
  });

  test("variant stock corrections allow inactive targets, protect boundaries and replay once without changing parent stock", async () => {
    const f = await fixture(), item = await configured(f), id = item.product.id;
    const detail = (await add(f, item, [0, 0], { initialStockQuantity: 3 })).body.data as Detail, variantId = detail.variants[0]!.id;
    await mutate(f, id, `/variants/${variantId}/deactivate`);
    const key = randomUUID(), body = { variantId, expectedVersion: (await current(id)).version, quantityDelta: -2, reason: "Inactive stock recount" };
    const result = await send("post", "/seller/inventory/adjustments", f.owner, body, key).expect(200);
    assert.equal(result.body.data.product.stockQuantity, null); assert.equal(result.body.data.variants[0].stockQuantity, 1);
    assert.deepEqual((await send("post", "/seller/inventory/adjustments", f.owner, body, key).expect(200)).body, result.body);
    assert.equal(await db.inventoryMovement.count({ where: { variantId } }), 2);
    const next = { ...body, expectedVersion: (await current(id)).version };
    code(await send("post", "/seller/inventory/adjustments", f.owner, { ...next, quantityDelta: -2 }).expect(409), "INSUFFICIENT_STOCK");
    code(await send("post", "/seller/inventory/adjustments", f.owner, { ...next, quantityDelta: 2147483647 }).expect(409), "STOCK_LIMIT_EXCEEDED");
    for (const change of [{ productId: id }, { quantityDelta: 0 }, { stockQuantity: 1 }]) {
      await send("post", "/seller/inventory/adjustments", f.owner, { ...next, ...change }).expect(400);
    }
    await send("post", "/seller/inventory/adjustments", f.owner, { productId: id, expectedVersion: next.expectedVersion, quantityDelta: 1, reason: "Wrong mode target" }).expect(400);
    await send("post", "/seller/inventory/adjustments", f.owner, { ...next, variantId: randomUUID() }).expect(404);
    const other = await fixture(); await send("post", "/seller/inventory/adjustments", other.owner, next).expect(404);
  });

  test("stock journal failure rolls back variant balance and aggregate version; expired claim recovers with original key", async () => {
    const f = await fixture(), item = await configured(f), id = item.product.id;
    const detail = (await add(f, item, [0, 0], { initialStockQuantity: 5 })).body.data as Detail, variantId = detail.variants[0]!.id;
    const key = randomUUID(), body = { variantId, expectedVersion: detail.product.version, quantityDelta: 2, reason: "Rollback and recover" };
    const fault = `variant_stock_fault_${randomUUID().replaceAll("-", "")}`;
    await db.$executeRawUnsafe(`CREATE FUNCTION "${fault}"() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW."variantId" = '${variantId}'::uuid THEN RAISE EXCEPTION 'isolated variant journal failure' USING ERRCODE='23514'; END IF; RETURN NEW; END $$`);
    try {
      await db.$executeRawUnsafe(`CREATE TRIGGER "${fault}" BEFORE INSERT ON "InventoryMovement" FOR EACH ROW EXECUTE FUNCTION "${fault}"()`);
      await send("post", "/seller/inventory/adjustments", f.owner, body, key).expect(500);
      assert.equal((await db.productVariant.findUniqueOrThrow({ where: { id: variantId } })).stockQuantity, 5);
      assert.equal((await current(id)).version, detail.product.version);
      assert.equal(await db.inventoryMovement.count({ where: { variantId } }), 1);
      const claim = await db.idempotencyRecord.findFirstOrThrow({ where: { actorUserId: f.owner.id, key } });
      assert.equal(claim.status, "PROCESSING"); assert.equal(claim.responseStatus, null);
    } finally {
      await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS "${fault}" ON "InventoryMovement"`);
      await db.$executeRawUnsafe(`DROP FUNCTION "${fault}"()`);
    }
    await db.$executeRaw`UPDATE "IdempotencyRecord"
      SET "processingStartedAt" = clock_timestamp() - interval '61 seconds', "lockedUntil" = clock_timestamp() - interval '1 second'
      WHERE "actorUserId" = ${f.owner.id}::uuid AND "key" = ${key} AND "status" = 'PROCESSING'`;
    const recovered = await send("post", "/seller/inventory/adjustments", f.owner, body, key).expect(200);
    assert.equal(recovered.body.data.variants[0].stockQuantity, 7);
    assert.equal(await db.inventoryMovement.count({ where: { variantId } }), 2);
    assert.deepEqual((await send("post", "/seller/inventory/adjustments", f.owner, body, key).expect(200)).body, recovered.body);
  });

  test("inventory filters and pages stock units, scopes SKU search and reports target-specific journal actors and operation keys", async () => {
    const f = await fixture(), item = await configured(f), id = item.product.id;
    await add(f, item, [0, 0], { sku: "STOCK-LOW", initialStockQuantity: 2 });
    await add(f, item, [0, 1], { sku: "STOCK-OUT", initialStockQuantity: 0 });
    await add(f, item, [1, 0], { sku: "STOCK-HIGH", initialStockQuantity: 10 });
    const detail = await live(f, id), inactive = detail.variants.find(variant => variant.sku === "STOCK-HIGH")!;
    await mutate(f, id, `/variants/${inactive.id}/deactivate`);
    const simple = await draft(f, { mode: "SIMPLE", name: "Simple unit", sku: "STOCK-SIMPLE", initialStockQuantity: 1 });
    const other = await fixture(); await draft(other, { mode: "SIMPLE", sku: "STOCK-FOREIGN", initialStockQuantity: 0 });
    const list = (await get("/seller/inventory?pageSize=2", f.owner).expect(200)).body.data;
    assert.equal(list.pagination.total, 3); assert.equal(list.items.length, 2); assert.equal(list.pagination.totalPages, 2);
    assert.equal((await get("/seller/inventory?page=2&pageSize=2", f.owner).expect(200)).body.data.items.length, 1);
    const low = (await get("/seller/inventory?stockState=LOW", f.owner).expect(200)).body.data;
    assert.deepEqual(low.items.map((row: { sku: string }) => row.sku).sort(), ["STOCK-LOW", "STOCK-SIMPLE"]);
    assert.ok(low.items.every((row: { lowStockThreshold: number }) => row.lowStockThreshold === 3));
    const out = (await get("/seller/inventory?stockState=OUT", f.owner).expect(200)).body.data;
    assert.deepEqual(out.items.map((row: { sku: string }) => row.sku), ["STOCK-OUT"]);
    assert.equal((await get("/seller/inventory?search=stock-high&includeInactive=true", f.owner).expect(200)).body.data.items[0].isActive, false);
    assert.equal((await get("/seller/inventory?search=stock-foreign", f.owner).expect(200)).body.data.pagination.total, 0);
    assert.equal((await get(`/seller/products?search=stock-high`, f.owner).expect(200)).body.data.items[0].id, id);
    const mixed = await draft(f, { mode: "SIMPLE", sku: "CLOSED-JOURNAL", initialStockQuantity: 0 });
    await mutate(f, mixed.product.id, "/mode", { mode: "VARIANTS" });
    const mixedConfigured = (await mutate(f, mixed.product.id, "/options", { options: customOptions() }, 200, "put")).body.data as Detail;
    await add(f, mixedConfigured, [0, 0], { sku: "JOURNAL-VARIANT", initialStockQuantity: 4 });
    const history = (await get(`/seller/products/${mixed.product.id}/inventory`, f.owner).expect(200)).body.data;
    assert.deepEqual(history.items.map((row: { targetType: string }) => row.targetType).sort(), ["PRODUCT", "VARIANT"]);
    assert.ok(history.items.every((row: { productId: string; actor: { displayName: string }; operationKey: string; metadata: { reasonText: string; requestId: string } }) =>
      row.productId === mixed.product.id && row.actor.displayName === "Stock operator" && row.operationKey && row.metadata.reasonText && row.metadata.requestId));
    const variantRow = history.items.find((row: { targetType: string }) => row.targetType === "VARIANT");
    const filtered = (await get(`/seller/products/${mixed.product.id}/inventory?variantId=${variantRow.variantId}`, f.owner).expect(200)).body.data;
    assert.equal(filtered.pagination.total, 1); assert.equal(filtered.items[0].quantityAfter, 4);
    await get(`/seller/products/${simple.product.id}/inventory?variantId=${variantRow.variantId}`, f.owner).expect(404);
    await get(`/seller/products/${mixed.product.id}/inventory`, other.owner).expect(404);
    await get("/seller/inventory?includeInactive=1", f.owner).expect(400);
  });

  test("inventory journal preserves SKU snapshots across mode changes and renames while legacy unknown SKU stays null", async () => {
    const f = await fixture();
    const history = async (id: string) => (await get(`/seller/products/${id}/inventory`, f.owner).expect(200)).body.data.items as
      { id: string; targetType: string; reason: string; sku: string | null; metadata: { skuSnapshot?: string } }[];
    const simple = await draft(f, { mode: "SIMPLE", sku: "  original-simple  ", initialStockQuantity: 1 });
    await send("post", "/seller/inventory/adjustments", f.owner, { productId: simple.product.id,
      expectedVersion: simple.product.version, quantityDelta: 1, reason: "Before simple SKU rename" }).expect(200);
    await mutate(f, simple.product.id, "", { sku: "NEXT-SIMPLE" }, 200, "patch");
    await send("post", "/seller/inventory/adjustments", f.owner, { productId: simple.product.id,
      expectedVersion: (await current(simple.product.id)).version, quantityDelta: 1, reason: "After simple SKU rename" }).expect(200);
    await mutate(f, simple.product.id, "", { sku: "CURRENT-SIMPLE" }, 200, "patch");
    const simpleRows = await history(simple.product.id);
    assert.deepEqual(simpleRows.map(row => row.sku).sort(), ["NEXT-SIMPLE", "ORIGINAL-SIMPLE", "ORIGINAL-SIMPLE"]);
    assert.ok(simpleRows.every(row => row.sku === row.metadata.skuSnapshot));

    const closed = await draft(f, { mode: "SIMPLE", sku: "CLOSED-ORIGINAL", initialStockQuantity: 0 });
    const closedInitial = (await history(closed.product.id))[0]!;
    await mutate(f, closed.product.id, "/mode", { mode: "VARIANTS" });
    assert.equal((await history(closed.product.id))[0]!.sku, "CLOSED-ORIGINAL");
    await mutate(f, closed.product.id, "/mode", { mode: "SIMPLE", sku: "RETURNED-SIMPLE" });
    assert.deepEqual(await history(closed.product.id), [closedInitial]);
    const fresh = await draft(f);
    await mutate(f, fresh.product.id, "/mode", { mode: "SIMPLE", sku: "MODE-INITIAL" });
    await mutate(f, fresh.product.id, "", { sku: "MODE-CURRENT" }, 200, "patch");
    assert.equal((await history(fresh.product.id))[0]!.sku, "MODE-INITIAL");

    const item = await configured(f), detail = (await add(f, item, [0, 0], { sku: "  original-variant  ", initialStockQuantity: 1 })).body.data as Detail;
    const variantId = detail.variants[0]!.id;
    await send("post", "/seller/inventory/adjustments", f.owner, { variantId,
      expectedVersion: detail.product.version, quantityDelta: 1, reason: "Before variant SKU rename" }).expect(200);
    await mutate(f, item.product.id, `/variants/${variantId}`, { sku: "NEXT-VARIANT" }, 200, "patch");
    await send("post", "/seller/inventory/adjustments", f.owner, { variantId,
      expectedVersion: (await current(item.product.id)).version, quantityDelta: 1, reason: "After variant SKU rename" }).expect(200);
    await mutate(f, item.product.id, `/variants/${variantId}`, { sku: "CURRENT-VARIANT" }, 200, "patch");
    const variantRows = await history(item.product.id);
    assert.deepEqual(variantRows.map(row => row.sku).sort(), ["NEXT-VARIANT", "ORIGINAL-VARIANT", "ORIGINAL-VARIANT"]);
    assert.ok(variantRows.every(row => row.sku === row.metadata.skuSnapshot));
    await assert.rejects(db.inventoryMovement.update({ where: { id: variantRows[0]!.id }, data: { metadata: { skuSnapshot: "FORGED" } } }));
    assert.deepEqual(await history(item.product.id), variantRows);

    // Independently create a legacy journal without a snapshot; do not rewrite an append-only row to simulate it.
    const legacy = await db.$transaction(async tx => {
      const product = await tx.product.create({ data: { storeId: f.store.id, categoryId: f.category.id,
        name: "Legacy SKU unknown", slug: `${prefix}-${randomUUID()}`, description: "", priceMinor: 100n,
        stockQuantity: 3, hasVariants: false } });
      await tx.skuRegistry.create({ data: { storeId: f.store.id, productId: product.id, sku: "LEGACY-REGISTRY" } });
      await tx.inventoryMovement.create({ data: { storeId: f.store.id, productId: product.id, reason: "INITIAL_STOCK",
        quantityBefore: 0, quantityDelta: 3, quantityAfter: 3, actorUserId: f.owner.id,
        operationKey: `legacy-snapshot:${randomUUID()}`, metadata: { reasonText: "Legacy source without SKU snapshot" } } });
      return product;
    });
    await mutate(f, legacy.id, "", { sku: "LEGACY-RENAMED" }, 200, "patch");
    const legacyRows = await history(legacy.id);
    assert.equal(legacyRows.length, 1); assert.equal(legacyRows[0]!.sku, null);
    assert.equal(legacyRows[0]!.metadata.skuSnapshot, undefined);
    await assert.rejects(db.inventoryMovement.delete({ where: { id: legacyRows[0]!.id } }));
    assert.deepEqual(await history(legacy.id), legacyRows);
  });
});
