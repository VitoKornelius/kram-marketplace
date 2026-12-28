import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, describe, test } from "node:test";
import request from "supertest";
import type { ComparisonDetail } from "@marketplace/shared";
import { deactivateFixtureCategories } from "./helpers/fixture-cleanup.js";

const testDatabase = process.env.DATABASE_TEST_URL;
if (testDatabase) assert.match(new URL(testDatabase).pathname, /(?:^|[_/-])test(?:ing)?(?:$|[_-])/i, "Comparison fixtures require an isolated test database");
process.env.DATABASE_URL = testDatabase ?? "postgresql://test:test@127.0.0.1:1/comparison_test";
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "comparison-integration-only-secret-".repeat(4);
process.env.APP_ORIGIN = "http://localhost:8088";
process.env.LOG_LEVEL = "silent";
const { createApp } = await import("../src/app.js");
const { db } = await import("../src/db.js");
const { signAccess } = await import("../src/auth/crypto.js");
const { addInput, replaceInput, noComparisonQuery, parseComparisonSummaryQuery } = await import("../src/comparison/validation.js");
const app = createApp({ credentialLimit: 1000, mailer: async () => {} });
const prefix = `comparison-${randomUUID().slice(0, 8)}`;
const actors: string[] = [], categories: string[] = [];
async function actor(role: "USER" | "ADMIN" = "USER") {
  const user = await db.user.create({ data: { email: `${prefix}-${randomUUID()}@example.invalid`, firstName: "Comparison",
    lastName: "Fixture", passwordHash: "unused-comparison-fixture-hash", role } });
  actors.push(user.id);
  const session = await db.authSession.create({ data: { userId: user.id, refreshTokenHash: randomUUID() + randomUUID(), expiresAt: new Date(Date.now() + 3600000) } });
  return { id: user.id, sessionId: session.id, bearer: `Bearer ${await signAccess(user.id, session.id)}` };
}
type Actor = Awaited<ReturnType<typeof actor>>;
async function fixture() {
  const owner = await actor(), slug = `${prefix}-${randomUUID()}`;
  const category = await db.category.create({ data: { name: "Comparison category", slug, path: slug, status: "ACTIVE" } });
  categories.push(category.id);
  const store = await db.store.create({ data: { ownerId: owner.id, name: "Крамниця порівняння", slug, shortDescription: "Isolated comparison fixture", status: "ACTIVE" } });
  return { owner, category, store };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
async function product(f: Fixture, hasVariants = false) {
  return db.$transaction(async tx => {
    const row = await tx.product.create({ data: { storeId: f.store.id, categoryId: f.category.id, name: "Товар для порівняння",
      slug: `${prefix}-${randomUUID()}`, description: "<p>Comparison fixture</p>", priceMinor: 9007199254740993n,
      salePriceMinor: 9007199254740000n, stockQuantity: hasVariants ? null : 0, hasVariants, publicationStatus: "ACTIVE", publishedAt: new Date() } });
    if (!hasVariants) await tx.skuRegistry.create({ data: { storeId: f.store.id, productId: row.id, sku: `CMP-${row.id.toUpperCase()}` } });
    return row;
  });
}
async function variants(f: Fixture, productId: string) {
  return db.$transaction(async tx => {
    const option = await tx.productOption.create({ data: { productId, name: "Колір", position: 0 } });
    const result = [];
    for (const [position, label] of ["Синій", "Червоний", "Зелений"].entries()) {
      const value = await tx.productOptionValue.create({ data: { productOptionId: option.id, label, value: label, position } });
      const row = await tx.productVariant.create({ data: { productId, storeId: f.store.id, combinationKey: value.id,
        stockQuantity: position, priceOverrideMinor: position ? 20000n : null,
        optionValues: { create: { productOptionId: option.id, optionValueId: value.id } } } });
      await tx.skuRegistry.create({ data: { storeId: f.store.id, variantId: row.id, sku: `CMP-V-${row.id.toUpperCase()}` } });
      result.push(row);
    }
    return result;
  });
}
function get(as: Actor, path = "") { return request(app).get(`/api/v1/comparisons${path}`).set("Authorization", as.bearer); }
function write(as: Actor, path: string, method: "post" | "patch" | "delete" = "post") {
  return request(app)[method](`/api/v1/comparisons${path}`).set("Authorization", as.bearer).set("Origin", process.env.APP_ORIGIN!);
}
function add(as: Actor, categoryId: string, productId: string, selectedVariantId: string | null = null) {
  return write(as, `/${categoryId}/items`).send({ productId, selectedVariantId });
}
async function detail(as: Actor, categoryId: string): Promise<ComparisonDetail> { return (await get(as, `/${categoryId}`).expect(200)).body.data; }

after(async () => {
  if (testDatabase) {
    await deactivateFixtureCategories(db, categories);
    await db.authSession.updateMany({ where: { userId: { in: actors } }, data: { revokedAt: new Date() } });
    await db.user.updateMany({ where: { id: { in: actors } }, data: { status: "BLOCKED", blockedAt: new Date(), blockedReason: "Completed isolated comparison fixture" } });
  }
  await db.$disconnect();
});

test("strict comparison input preserves null and normalizes UUIDs; original URL grammar rejects ambiguity", () => {
  const id = randomUUID();
  assert.deepEqual(addInput.parse({ productId: id.toUpperCase(), selectedVariantId: null }), { productId: id, selectedVariantId: null });
  assert.deepEqual(parseComparisonSummaryQuery(`/summary?productIds=${id.toUpperCase()},${id}`), [id]);
  assert.deepEqual(parseComparisonSummaryQuery("/summary?productIds="), []);
  assert.deepEqual(parseComparisonSummaryQuery("/summary"), []);
  for (const body of [{ productId: id }, { productId: id, selectedVariantId: null, position: 0 }, { productId: [id], selectedVariantId: null }]) assert.throws(() => addInput.parse(body));
  assert.throws(() => replaceInput.parse({ selectedVariantId: null }));
  for (const query of ["userId=x", "productIds[]=x", "__proto__=x", `productIds=${id}&productIds=${id}`, "productIds=%FF", `productIds=${id},`, `productIds=${Array.from({ length: 101 }, () => randomUUID()).join(",")}`])
    assert.throws(() => parseComparisonSummaryQuery(`/summary?${query}`));
  assert.throws(() => noComparisonQuery("/comparisons?categoryId=x"));
});

describe("private live Comparison HTTP behavior", { skip: !testDatabase, concurrency: false }, () => {
  test("empty reads create nothing; ACTIVE ADMIN owns only its own rows; strict errors remain no-store", async () => {
    const buyer = await actor(), admin = await actor("ADMIN"), f = await fixture(), p = await product(f);
    await request(app).get("/api/v1/comparisons").expect("Cache-Control", "no-store").expect(401);
    assert.equal((await detail(buyer, f.category.id)).count, 0);
    assert.equal(await db.comparisonList.count({ where: { userId: buyer.id } }), 0);
    await add(buyer, f.category.id, p.id).expect(200);
    assert.deepEqual((await get(admin).expect(200)).body.data, { lists: [], count: 0 });
    await write(admin, `/${f.category.id}`, "delete").expect(200);
    assert.equal((await detail(buyer, f.category.id)).count, 1);
    for (const origin of [undefined, "http://localhost:8088/", "https://attacker.invalid"]) {
      const req = request(app).delete(`/api/v1/comparisons/${f.category.id}`).set("Authorization", buyer.bearer);
      if (origin) req.set("Origin", origin);
      await req.expect("Cache-Control", "no-store").expect(403);
    }
    await get(buyer).send({}).expect(400);
    await get(buyer, "/summary?__proto__=x").expect(400);
    await write(buyer, `/${f.category.id}/items`).send({ productId: p.id, selectedVariantId: null, priceMinor: "1" }).expect(400);
    await write(buyer, `/${f.category.id}/items`).set("Content-Type", "application/json").send("{").expect("Cache-Control", "no-store").expect(400);
    await db.user.update({ where: { id: buyer.id }, data: { status: "BLOCKED" } });
    await get(buyer).expect(403); await get(buyer, `/${f.category.id}`).expect(403); await write(buyer, `/${f.category.id}`, "delete").expect(403);
    assert.equal(await db.comparisonItem.count({ where: { comparisonList: { userId: buyer.id } } }), 1);
  });

  test("concurrent distinct additions enforce four slots; duplicates retain time, categories remain independent, deletion reuses the gap", async () => {
    const buyer = await actor(), f = await fixture(), other = await fixture();
    const products = await Promise.all(Array.from({ length: 5 }, () => product(f)));
    const responses = await Promise.all(products.map(p => add(buyer, f.category.id, p.id)));
    assert.deepEqual(responses.map(row => row.status).sort(), [200, 200, 200, 200, 409]);
    assert.equal(responses.find(row => row.status === 409)!.body.error.code, "COMPARISON_LIMIT_REACHED");
    const before = await detail(buyer, f.category.id);
    assert.deepEqual(before.items.map(row => row.position), [0, 1, 2, 3]);
    const first = before.items[0]!;
    const duplicate = await add(buyer, f.category.id, first.productId).expect(200);
    assert.equal(duplicate.body.data.changed, false);
    assert.deepEqual((await detail(buyer, f.category.id)).items[0], first);
    const separate = await product(other); await add(buyer, other.category.id, separate.id).expect(200);
    assert.equal((await get(buyer).expect(200)).body.data.count, 5);
    await add(buyer, f.category.id, separate.id).expect(409);
    await write(buyer, `/${f.category.id}/items/${first.productId}`, "delete").expect(200);
    const rejected = products.find(p => !before.items.some(row => row.productId === p.id))!;
    await add(buyer, f.category.id, rejected.id).expect(200);
    assert.equal((await detail(buyer, f.category.id)).items[0]!.productId, rejected.id);
    await write(buyer, `/${f.category.id}`, "delete").expect(200);
    assert.equal((await get(buyer).expect(200)).body.data.count, 1);
    await write(buyer, `/${randomUUID()}/items/${randomUUID()}`, "delete").expect(200);
    assert.equal(await db.cart.count({ where: { userId: buyer.id } }), 0);
    assert.equal(await db.checkoutOrder.count({ where: { buyerId: buyer.id } }), 0);
    assert.equal(await db.idempotencyRecord.count({ where: { actorUserId: buyer.id } }), 0);
    assert.equal(await db.notification.count({ where: { recipientUserId: buyer.id } }), 0);
    assert.equal(await db.inventoryMovement.count({ where: { productId: { in: products.map(p => p.id) } } }), 0);
  });

  test("explicit variants use exact live selected prices, preserve unavailable selections and protect replacement CAS", async () => {
    const buyer = await actor(), f = await fixture(), p = await product(f, true), choices = await variants(f, p.id);
    assert.equal((await add(buyer, f.category.id, p.id).expect(409)).body.error.code, "COMPARISON_VARIANT_REQUIRED");
    await add(buyer, f.category.id, p.id, choices[0]!.id).expect(200);
    const original = (await detail(buyer, f.category.id)).items[0]!;
    assert.equal(original.product!.effectivePriceMinor, "9007199254740000");
    assert.equal(original.product!.stockQuantity, 0); assert.equal(original.product!.availability, "OUT_OF_STOCK");
    assert.equal((await add(buyer, f.category.id, p.id, choices[1]!.id).expect(409)).body.error.code, "COMPARISON_VARIANT_CONFLICT");
    const patch = (selectedVariantId: string, expectedSelectedVariantId: string) => write(buyer, `/${f.category.id}/items/${p.id}`, "patch").send({ selectedVariantId, expectedSelectedVariantId });
    await patch(choices[1]!.id, choices[0]!.id).expect(200);
    assert.equal((await patch(choices[2]!.id, choices[0]!.id).expect(409)).body.error.code, "COMPARISON_SELECTION_CHANGED");
    assert.equal((await patch(choices[1]!.id, choices[0]!.id).expect(200)).body.data.changed, false);
    await db.productVariant.update({ where: { id: choices[1]!.id }, data: { isActive: false } });
    const unavailable = (await detail(buyer, f.category.id)).items[0]!;
    assert.equal(unavailable.state, "VARIANT_UNAVAILABLE"); assert.equal(unavailable.selectedVariantId, choices[1]!.id);
    for (const field of ["selectedVariant", "sku", "regularPriceMinor", "salePriceMinor", "effectivePriceMinor", "stockQuantity"] as const) assert.equal(unavailable.product![field], null);
    assert.deepEqual(unavailable.product!.variants.map(row => row.id).sort(), [choices[0]!.id, choices[2]!.id].sort());
    await patch(choices[2]!.id, choices[1]!.id).expect(200);
    await db.productVariant.update({ where: { id: choices[2]!.id }, data: { salePriceOverrideMinor: 15000n, stockQuantity: 7 } });
    const updated = (await detail(buyer, f.category.id)).items[0]!;
    assert.equal(updated.product!.effectivePriceMinor, "15000"); assert.equal(updated.product!.stockQuantity, 7);
    assert.equal(updated.position, original.position); assert.equal(updated.addedAt, original.addedAt);
    await db.productVariant.updateMany({ where: { productId: p.id }, data: { isActive: false } });
    const noChoices = (await detail(buyer, f.category.id)).items[0]!;
    assert.equal(noChoices.state, "VARIANT_UNAVAILABLE"); assert.equal(noChoices.product!.name, p.name);
    assert.deepEqual(noChoices.product!.variants, []); assert.equal(noChoices.product!.effectivePriceMinor, null);
    assert.equal(noChoices.product!.selectedVariant, null); assert.equal(noChoices.product!.stockQuantity, null);
  });

  test("comparable rows distinguish missing, false and zero, filter retired choices, and suppress hidden products/categories", async () => {
    const buyer = await actor(), outsider = await actor(), f = await fixture(), one = await product(f), two = await product(f);
    const boolean = await db.categoryAttribute.create({ data: { categoryId: f.category.id, name: "Boolean", slug: "boolean", type: "BOOLEAN", comparable: true, displayOrder: 0 } });
    const number = await db.categoryAttribute.create({ data: { categoryId: f.category.id, name: "Number", slug: "number", type: "NUMBER", comparable: true, unit: "кг", displayOrder: 1 } });
    const multi = await db.categoryAttribute.create({ data: { categoryId: f.category.id, name: "Multi", slug: "multi", type: "MULTISELECT", comparable: true, displayOrder: 2 } });
    const empty = await db.categoryAttribute.create({ data: { categoryId: f.category.id, name: "Empty", slug: "empty", type: "TEXT", comparable: true, displayOrder: 3 } });
    const options = await Promise.all(["B", "A", "Retired"].map(label => db.categoryAttributeOption.create({ data: { attributeId: multi.id, label, value: label } })));
    await db.productAttributeValue.create({ data: { productId: one.id, attributeId: boolean.id, booleanValue: false } });
    await db.productAttributeValue.create({ data: { productId: one.id, attributeId: number.id, numberValue: "0" } });
    for (const p of [one, two]) await db.productAttributeValue.create({ data: { productId: p.id, attributeId: multi.id,
      selections: { create: [...options].reverse().map(option => ({ optionId: option.id })) } } });
    await db.categoryAttributeOption.update({ where: { id: options[2]!.id }, data: { isActive: false } });
    await add(buyer, f.category.id, one.id).expect(200); await add(buyer, f.category.id, two.id).expect(200);
    const visible = await detail(buyer, f.category.id);
    assert.equal(visible.items[0]!.product!.regularPriceMinor, "9007199254740993");
    assert.equal(visible.items[0]!.product!.effectivePriceMinor, "9007199254740000");
    await db.product.update({ where: { id: two.id }, data: { priceMinor: 1500n, salePriceMinor: 1000n, stockQuantity: 6 } });
    const liveSimple = (await detail(buyer, f.category.id)).items.find(row => row.productId === two.id)!.product!;
    assert.equal(liveSimple.regularPriceMinor, "1500"); assert.equal(liveSimple.effectivePriceMinor, "1000");
    assert.equal(liveSimple.stockQuantity, 6); assert.equal(liveSimple.availability, "IN_STOCK");
    const cells = new Map(visible.attributes.map(row => [row.id, row.values]));
    assert.deepEqual(cells.get(boolean.id)![one.id], { value: false, displayValue: "Ні" });
    assert.deepEqual(cells.get(number.id)![one.id], { value: "0", displayValue: "0" });
    assert.deepEqual(cells.get(boolean.id)![two.id], { value: null, displayValue: null });
    assert.deepEqual(cells.get(empty.id)![one.id], { value: null, displayValue: null });
    assert.deepEqual(cells.get(multi.id)![one.id], cells.get(multi.id)![two.id]);
    assert.deepEqual(cells.get(multi.id)![one.id]!.value, options.slice(0, 2).map(row => row.id).sort());
    await db.product.update({ where: { id: one.id }, data: { publicationStatus: "ARCHIVED", name: "HIDDEN-CANARY" } });
    const hidden = await detail(buyer, f.category.id);
    assert.equal(hidden.items[0]!.product, null); assert.equal(hidden.items[0]!.state, "UNAVAILABLE");
    assert.doesNotMatch(JSON.stringify(hidden), /HIDDEN-CANARY/);
    for (const attribute of hidden.attributes) assert.deepEqual(attribute.values[one.id], { value: null, displayValue: null });
    await add(buyer, f.category.id, one.id).expect(200); await add(outsider, f.category.id, one.id).expect(404);
    await db.category.update({ where: { id: f.category.id }, data: { status: "INACTIVE" } });
    const unavailable = await detail(buyer, f.category.id);
    assert.equal(unavailable.category, null); assert.equal(unavailable.unavailable, true); assert.deepEqual(unavailable.attributes, []);
    assert.ok(unavailable.items.every(row => row.product === null));
    await get(outsider, `/${f.category.id}`).expect(404);
    assert.equal((await get(buyer).expect(200)).body.data.count, 2);
    await write(buyer, `/${f.category.id}`, "delete").expect(200);
    assert.equal((await get(buyer).expect(200)).body.data.count, 0);
  });
});
