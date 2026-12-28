import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, describe, test } from "node:test";
import request, { type Response } from "supertest";
import type { Prisma } from "../src/generated/prisma/client.js";
import { deactivateFixtureCategories } from "./helpers/fixture-cleanup.js";

// Independent committed DB fixtures exercise the public HTTP boundary. They do
// not import the catalog parser, SQL builder, ranking or pricing implementation.
const testDatabase = process.env.DATABASE_TEST_URL;
if (testDatabase) assert.match(new URL(testDatabase).pathname, /(?:^|[_/-])test(?:ing)?(?:$|[_-])/i,
  "Catalog fixtures require an isolated test database");
process.env.DATABASE_URL = testDatabase ?? "postgresql://test:test@127.0.0.1:1/catalog_adversarial_test";
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "catalog-adversarial-only-secret-".repeat(4);
process.env.APP_ORIGIN = "http://localhost:8088";
process.env.LOG_LEVEL = "silent";
const { createApp } = await import("../src/app.js");
const { db } = await import("../src/db.js");
const app = createApp({ credentialLimit: 1000, mailer: async () => {} });
const prefix = `catalog-adv-${randomUUID().slice(0, 8)}`;
const ownerIds: string[] = [], categoryIds: string[] = [];
type Query = Record<string, string>;
type Fixture = Awaited<ReturnType<typeof fixture>>;
type Seed = Partial<Pick<Prisma.ProductUncheckedCreateInput,
  "id" | "categoryId" | "name" | "description" | "priceMinor" | "salePriceMinor" | "stockQuantity" | "publishedAt" | "publicationStatus">>;
type Axis = { attributeId?: string; labels: string[]; optionIds?: string[] };
type Offer = { choices: number[]; stock: number; regular?: bigint; sale?: bigint; active?: boolean };
type Card = { id: string; name: string; availability: string; matchingVariantCount: number; matchingInStockVariantCount: number;
  rating: null; reviewCount: number; store: { id: string }; price: { minMinor: string | null; maxMinor: string | null;
    isFrom: boolean; representativeVariantId: string | null; representativeRegularMinor: string | null;
    representativeStockQuantity: number | null; discountPercent: number | null } };
type Result = { query: { q: string | null }; items: Card[];
  pagination: { page: number; pageSize: number; total: number; totalPages: number };
  context: { category: { id: string; isLeaf: boolean } | null; breadcrumbs: { id: string }[];
    children: { id: string }[]; store: { id: string } | null; collection: { id: string } | null } };

async function category(parent?: { id: string; path: string }, name = "Independent catalog category", slug = `${prefix}-${randomUUID()}`) {
  const row = await db.category.create({ data: { name, slug, path: parent ? `${parent.path}/${slug}` : slug, parentId: parent?.id } });
  categoryIds.push(row.id);
  return row;
}
async function fixture(existingCategory?: { id: string }, storeName = "Independent catalog store") {
  const owner = await db.user.create({ data: { email: `${prefix}-${randomUUID()}@example.invalid`,
    firstName: "Catalog", lastName: "Adversarial fixture", passwordHash: "unused-test-only-password" } });
  ownerIds.push(owner.id);
  const store = await db.store.create({ data: { ownerId: owner.id, name: storeName, slug: `${prefix}-${randomUUID()}`,
    shortDescription: "Isolated public catalog fixture", status: "ACTIVE" } });
  return { owner, store, category: existingCategory ?? await category() };
}
async function attribute(categoryId: string, type: "SELECT" | "MULTISELECT" | "NUMBER" | "BOOLEAN" | "TEXT",
  labels: string[] = [], slug = `attribute-${randomUUID()}`) {
  return db.categoryAttribute.create({ data: { categoryId, name: slug, slug, type, filterable: type !== "TEXT",
    variantable: type === "SELECT", options: { create: labels.map((label, index) => ({ label, value: `option-${index}`, sortOrder: index })) } },
  include: { options: { orderBy: { sortOrder: "asc" } } } });
}
async function simple(f: Fixture, seed: Seed = {}) {
  return db.$transaction(async tx => {
    const product = await tx.product.create({ data: { storeId: f.store.id, categoryId: f.category.id,
      name: "Independent catalog product", slug: `${prefix}-${randomUUID()}`, description: "Catalog fixture body",
      priceMinor: 100000n, stockQuantity: 5, publicationStatus: "ACTIVE", publishedAt: new Date("2026-01-01T00:00:00Z"), ...seed } });
    await tx.skuRegistry.create({ data: { storeId: f.store.id, productId: product.id, sku: `ADV-${product.id.toUpperCase()}` } });
    return product;
  });
}
async function variants(f: Fixture, axes: Axis[], offers: Offer[], seed: Seed = {}) {
  return db.$transaction(async tx => {
    const product = await tx.product.create({ data: { storeId: f.store.id, categoryId: f.category.id,
      name: "Independent variant product", slug: `${prefix}-${randomUUID()}`, description: "Catalog fixture body",
      priceMinor: 100000n, publicationStatus: "ACTIVE", publishedAt: new Date("2026-01-01T00:00:00Z"), ...seed,
      hasVariants: true, stockQuantity: null } });
    const createdAxes = [];
    for (const [position, axis] of axes.entries()) {
      createdAxes.push(await tx.productOption.create({ data: { productId: product.id, name: `Seller axis ${position}`,
        position, categoryAttributeId: axis.attributeId ?? null,
        values: { create: axis.labels.map((label, index) => ({ label, value: `seller-${index}`, position: index,
          categoryAttributeOptionId: axis.optionIds?.[index] ?? null })) } }, include: { values: { orderBy: { position: "asc" } } } }));
    }
    const rows = [];
    for (const offer of offers) {
      const selected = createdAxes.map((axis, index) => ({ productOptionId: axis.id, optionValueId: axis.values[offer.choices[index]!]!.id }));
      const variant = await tx.productVariant.create({ data: { productId: product.id, storeId: f.store.id,
        combinationKey: selected.map(value => value.optionValueId).sort().join("|"), stockQuantity: offer.stock,
        priceOverrideMinor: offer.regular ?? null, salePriceOverrideMinor: offer.sale ?? null, isActive: offer.active ?? true,
        optionValues: { create: selected } } });
      await tx.skuRegistry.create({ data: { storeId: f.store.id, variantId: variant.id, sku: `ADV-${variant.id.toUpperCase()}` } });
      rows.push(variant);
    }
    return { product, variants: rows, axes: createdAxes };
  });
}
async function value(productId: string, attributeId: string, data: { options?: string[]; text?: string; number?: string; boolean?: boolean }) {
  return db.productAttributeValue.create({ data: { productId, attributeId, textValue: data.text, numberValue: data.number,
    booleanValue: data.boolean, selections: { create: (data.options ?? []).map(optionId => ({ optionId })) } } });
}
function http(query: Query) { return request(app).get(`/api/v1/products?${new URLSearchParams(query)}`); }
async function catalog(query: Query): Promise<Result> {
  const response = await http(query).expect(200);
  assert.equal(response.headers["cache-control"], "no-store");
  return response.body.data as Result;
}
function ids(result: Result) { return result.items.map(item => item.id); }
function only(result: Result, id: string) { assert.deepEqual(ids(result), [id]); assert.equal(result.pagination.total, 1); return result.items[0]!; }
function empty(result: Result) { assert.deepEqual(result.items, []); assert.equal(result.pagination.total, 0); assert.equal(result.pagination.totalPages, 0); }
function error(response: Response, code: string) { assert.equal(response.body.error.code, code); assert.ok(response.body.error.requestId); }

after(async () => {
  try {
    if (testDatabase) {
      // Follow existing HTTP fixture retention: preserve rows for failed-test
      // inspection while removing all fixture offers from later public reads.
      if (ownerIds.length) await db.user.updateMany({ where: { id: { in: ownerIds } },
        data: { status: "BLOCKED", blockedAt: new Date(), blockedReason: "Completed independent catalog fixtures" } });
      await deactivateFixtureCategories(db, categoryIds);
    }
  } finally { await db.$disconnect(); }
});

describe("independent public catalog adversarial fixtures", { skip: !testDatabase, concurrency: false }, () => {
  test("one real active variant must satisfy canonical color, capacity, price and stock together", async () => {
    const f = await fixture();
    const color = await attribute(f.category.id, "SELECT", ["Black", "Blue"]);
    const capacity = await attribute(f.category.id, "SELECT", ["256", "512"]);
    const item = await variants(f, [
      // Deliberately reversed seller labels prove canonical IDs, not labels, bind.
      { attributeId: color.id, labels: ["Blue", "Black"], optionIds: color.options.map(option => option.id) },
      { attributeId: capacity.id, labels: ["512", "256"], optionIds: capacity.options.map(option => option.id) },
    ], [
      { choices: [0, 0], stock: 5, regular: 3500000n, sale: 3000000n }, { choices: [0, 1], stock: 4, regular: 4200000n },
      { choices: [1, 0], stock: 0, regular: 3500000n }, { choices: [1, 1], stock: 9, regular: 2000000n, sale: 1000000n, active: false },
    ]);
    const custom = await variants(f, [{ labels: ["Blue"] }, { labels: ["512"] }], [{ choices: [0, 0], stock: 8, regular: 1000000n }]);
    const scope = { categoryId: f.category.id, storeId: f.store.id };
    const blue = { ...scope, [`attr[${color.id}]`]: color.options[1]!.id };
    const all = (await catalog(scope)).items.find(card => card.id === item.product.id)!;
    assert.equal(all.matchingVariantCount, 3); assert.equal(all.matchingInStockVariantCount, 2);
    assert.equal(all.price.minMinor, "3000000"); assert.equal(all.price.maxMinor, "4200000");
    assert.equal(all.price.representativeVariantId, item.variants[0]!.id);
    empty(await catalog({ ...blue, [`attr[${capacity.id}]`]: capacity.options[1]!.id }));
    empty(await catalog({ ...blue, priceToMinor: "3000000" }));
    empty(await catalog({ ...blue, inStock: "true" }));
    empty(await catalog({ ...blue, sale: "true" }));
    const blueCard = only(await catalog({ ...blue, [`attr[${capacity.id}]`]: capacity.options[0]!.id }), item.product.id);
    assert.equal(blueCard.availability, "OUT_OF_STOCK"); assert.equal(blueCard.matchingVariantCount, 1);
    assert.equal(blueCard.matchingInStockVariantCount, 0); assert.equal(blueCard.price.isFrom, false);
    assert.equal(blueCard.price.minMinor, "3500000"); assert.equal(blueCard.price.maxMinor, "3500000");
    assert.equal(blueCard.price.representativeVariantId, item.variants[2]!.id);
    assert.equal(blueCard.price.representativeStockQuantity, 0);
    const both = only(await catalog({ ...scope, [`attr[${color.id}]`]: color.options.map(option => option.id).join(","),
      [`attr[${capacity.id}]`]: capacity.options[0]!.id, priceToMinor: "3000000", inStock: "true", sale: "true" }), item.product.id);
    assert.equal(both.matchingVariantCount, 1); assert.equal(both.price.representativeVariantId, item.variants[0]!.id);
    assert.ok(!ids(await catalog(blue)).includes(custom.product.id));
  });

  test("price, discount and stock narrow one candidate set before aggregation and representative choice", async () => {
    const f = await fixture();
    const item = await variants(f, [{ labels: ["Regular", "Discounted absent", "Discounted available"] }], [
      { choices: [0], stock: 4, regular: 120000n }, { choices: [1], stock: 0, sale: 70000n },
      { choices: [2], stock: 5, sale: 90000n },
    ], { priceMinor: 100000n, salePriceMinor: 80000n });
    const scope = { storeId: f.store.id };
    const all = only(await catalog(scope), item.product.id);
    assert.deepEqual(all.price, { minMinor: "70000", maxMinor: "120000", isFrom: true,
      representativeVariantId: item.variants[1]!.id, representativeRegularMinor: "100000", representativeStockQuantity: 0, discountPercent: 30 });
    assert.equal(all.availability, "IN_STOCK"); assert.equal(all.matchingVariantCount, 3); assert.equal(all.matchingInStockVariantCount, 2);
    empty(await catalog({ ...scope, sale: "true", inStock: "true", priceToMinor: "85000" }));
    const narrowed = only(await catalog({ ...scope, sale: "true", inStock: "true" }), item.product.id);
    assert.deepEqual(narrowed.price, { minMinor: "90000", maxMinor: "90000", isFrom: false,
      representativeVariantId: item.variants[2]!.id, representativeRegularMinor: "100000", representativeStockQuantity: 5, discountPercent: 10 });
    assert.equal(narrowed.matchingVariantCount, 1); assert.equal(narrowed.matchingInStockVariantCount, 1);
    const override = only(await catalog({ ...scope, priceFromMinor: "120000" }), item.product.id);
    assert.equal(override.price.minMinor, "120000"); assert.equal(override.price.discountPercent, null);
    empty(await catalog({ ...scope, sale: "true", priceFromMinor: "120000" }));
    const absent = only(await catalog({ ...scope, sale: "true", priceToMinor: "85000" }), item.product.id);
    assert.equal(absent.availability, "OUT_OF_STOCK"); assert.equal(absent.price.minMinor, "70000");

    const badgeFixture = await fixture();
    const badge = await variants(badgeFixture, [{ labels: ["Regular cheapest", "Sale dearer"] }], [
      { choices: [0], stock: 1, regular: 60000n }, { choices: [1], stock: 1, sale: 70000n },
    ]);
    assert.equal(only(await catalog({ storeId: badgeFixture.store.id }), badge.product.id).price.discountPercent, null);
    const tieFixture = await fixture();
    const tied = await variants(tieFixture, [{ labels: ["Absent", "Available one", "Available two"] }], [
      { choices: [0], stock: 0 }, { choices: [1], stock: 2 }, { choices: [2], stock: 3 },
    ]);
    const expected = tied.variants.slice(1).map(row => row.id).sort()[0];
    assert.equal(only(await catalog({ storeId: tieFixture.store.id }), tied.product.id).price.representativeVariantId, expected);
  });

  test("money remains exact at zero, beyond JS integer precision, and signed bigint maximum", async () => {
    const f = await fixture();
    const free = await simple(f, { priceMinor: 100n, salePriceMinor: 0n, stockQuantity: 0 });
    const beyondSafe = await simple(f, { priceMinor: 9007199254740993n });
    const maximum = await simple(f, { priceMinor: 9223372036854775807n });
    const tiny = await simple(f, { priceMinor: 100000n, salePriceMinor: 99999n });
    const scope = { storeId: f.store.id };
    const zero = only(await catalog({ ...scope, priceFromMinor: "0", priceToMinor: "0", sale: "true" }), free.id);
    assert.equal(zero.price.minMinor, "0"); assert.equal(zero.price.discountPercent, 100);
    assert.equal(zero.price.representativeVariantId, null); assert.equal(zero.price.representativeStockQuantity, 0);
    assert.equal(zero.matchingVariantCount, 0); assert.equal(zero.matchingInStockVariantCount, 0);
    empty(await catalog({ ...scope, priceToMinor: "0", inStock: "true" }));
    assert.equal(only(await catalog({ ...scope, priceFromMinor: "9007199254740993", priceToMinor: "9007199254740993" }), beyondSafe.id).price.minMinor, "9007199254740993");
    assert.equal(only(await catalog({ ...scope, priceFromMinor: "9223372036854775807" }), maximum.id).price.maxMinor, "9223372036854775807");
    assert.equal(only(await catalog({ ...scope, priceFromMinor: "99999", priceToMinor: "99999", sale: "true" }), tiny.id).price.discountPercent, 0);
    error(await http({ ...scope, priceToMinor: "9223372036854775808" }).expect(400), "VALIDATION_ERROR");
    const zeroFixture = await fixture();
    const zeroVariants = await variants(zeroFixture, [{ labels: ["Free regular", "Free sale"] }], [
      { choices: [0], stock: 1, regular: 0n }, { choices: [1], stock: 1, sale: 0n },
    ], { priceMinor: 100n, salePriceMinor: 80n });
    const zeroRange = only(await catalog({ storeId: zeroFixture.store.id, priceFromMinor: "0", priceToMinor: "0" }), zeroVariants.product.id);
    assert.equal(zeroRange.matchingVariantCount, 2); assert.equal(zeroRange.price.minMinor, "0"); assert.equal(zeroRange.price.maxMinor, "0");
    const zeroSale = only(await catalog({ storeId: zeroFixture.store.id, sale: "true" }), zeroVariants.product.id);
    assert.equal(zeroSale.matchingVariantCount, 1); assert.equal(zeroSale.price.representativeVariantId, zeroVariants.variants[1]!.id);
    assert.equal(zeroSale.price.discountPercent, 100);
  });

  test("legacy variant parents with no active offers stay unavailable unless an offer predicate is requested", async () => {
    const f = await fixture();
    const axis = await attribute(f.category.id, "SELECT", ["Only canonical value"]);
    const flag = await attribute(f.category.id, "BOOLEAN");
    const dormant = await variants(f, [{ attributeId: axis.id, labels: ["Seller label"], optionIds: [axis.options[0]!.id] }],
      [{ choices: [0], stock: 9, regular: 100n, active: false }]);
    const neverConfigured = await variants(f, [], []);
    await value(dormant.product.id, flag.id, { boolean: false });
    const scope = { storeId: f.store.id, categoryId: f.category.id };
    const result = await catalog(scope);
    assert.deepEqual(new Set(ids(result)), new Set([dormant.product.id, neverConfigured.product.id]));
    for (const card of result.items) {
      assert.equal(card.availability, "OUT_OF_STOCK"); assert.equal(card.matchingVariantCount, 0);
      assert.equal(card.matchingInStockVariantCount, 0);
      assert.deepEqual(card.price, { minMinor: null, maxMinor: null, isFrom: false,
        representativeVariantId: null, representativeRegularMinor: null, representativeStockQuantity: null, discountPercent: null });
    }
    assert.equal((await catalog({ ...scope, inStock: "false", sale: "false" })).pagination.total, 2);
    const offerFilters: Query[] = [{ inStock: "true" }, { sale: "true" }, { priceFromMinor: "0" },
      { [`attr[${axis.id}]`]: axis.options[0]!.id }];
    for (const filter of offerFilters) empty(await catalog({ ...scope, ...filter }));
    // Product-level predicates can still match without inventing an offer.
    only(await catalog({ ...scope, [`bool[${flag.id}]`]: "false" }), dormant.product.id);
  });

  test("base canonical facets use AND groups, MULTISELECT overlap, inclusive decimals, and real false values", async () => {
    const f = await fixture();
    const brand = await attribute(f.category.id, "SELECT", ["Lenovo", "ASUS"], "brand");
    const ram = await attribute(f.category.id, "MULTISELECT", ["8", "16", "32"], "ram");
    const weight = await attribute(f.category.id, "NUMBER", [], "weight");
    const backlight = await attribute(f.category.id, "BOOLEAN", [], "backlight");
    const target = await simple(f, { priceMinor: 4000000n });
    const missing = await simple(f, { priceMinor: 3000000n });
    const wrong = await simple(f, { priceMinor: 3000000n });
    for (const item of [target, missing, wrong]) {
      await value(item.id, brand.id, { options: [brand.options[0]!.id] });
      await value(item.id, ram.id, { options: item.id === target.id ? [ram.options[0]!.id, ram.options[1]!.id] : [ram.options[1]!.id] });
      await value(item.id, weight.id, { number: item.id === wrong.id ? "1.2500000001" : "1.25" });
    }
    await value(target.id, backlight.id, { boolean: false });
    await value(wrong.id, backlight.id, { boolean: true });
    const query = { storeId: f.store.id, categoryId: f.category.id, [`attr[${brand.id}]`]: brand.options[0]!.id,
      [`attr[${ram.id}]`]: [ram.options[1]!.id, ram.options[2]!.id].join(","), [`min[${weight.id}]`]: "1.2500000000",
      [`max[${weight.id}]`]: "1.25", [`bool[${backlight.id}]`]: "false", priceToMinor: "4000000", inStock: "true" };
    only(await catalog(query), target.id);
    empty(await catalog({ ...query, [`attr[${brand.id}]`]: brand.options[1]!.id }));
    empty(await catalog({ ...query, [`bool[${backlight.id}]`]: "true" }));
    // Matching two stored selections still yields one card/count.
    const overlap = await catalog({ storeId: f.store.id, categoryId: f.category.id,
      [`attr[${ram.id}]`]: [ram.options[0]!.id, ram.options[1]!.id].join(",") });
    assert.equal(overlap.pagination.total, 3); assert.equal(new Set(ids(overlap)).size, 3);
  });

  test("deactivated canonical metadata preserves active offers but cannot filter or contribute search text", async () => {
    const f = await fixture(), needle = `canonicalneedle${randomUUID().replaceAll("-", "")}`;
    const canonical = await attribute(f.category.id, "SELECT", [needle, "Other"], "brand");
    const item = await variants(f, [{ attributeId: canonical.id, labels: ["Unrelated seller label", "Other"],
      optionIds: canonical.options.map(option => option.id) }], [{ choices: [0], stock: 3 }, { choices: [1], stock: 1, active: false }]);
    const scope = { storeId: f.store.id, categoryId: f.category.id };
    only(await catalog({ ...scope, q: needle }), item.product.id);
    empty(await catalog({ ...scope, q: "Unrelated seller label" }));
    empty(await catalog({ ...scope, q: "Other" }));
    await db.categoryAttributeOption.update({ where: { id: canonical.options[0]!.id }, data: { isActive: false } });
    const historical = only(await catalog(scope), item.product.id);
    assert.equal(historical.matchingVariantCount, 1); assert.equal(historical.availability, "IN_STOCK");
    empty(await catalog({ ...scope, q: needle }));
    error(await http({ ...scope, [`attr[${canonical.id}]`]: canonical.options[0]!.id }).expect(400), "VALIDATION_ERROR");
    await db.categoryAttributeOption.update({ where: { id: canonical.options[0]!.id }, data: { isActive: true } });
    await db.categoryAttribute.update({ where: { id: canonical.id }, data: { status: "INACTIVE" } });
    only(await catalog(scope), item.product.id);
    empty(await catalog({ ...scope, q: needle }));
    error(await http({ ...scope, [`attr[${canonical.id}]`]: canonical.options[0]!.id }).expect(400), "VALIDATION_ERROR");
  });

  test("visibility follows current owner, Store, Product and every ancestor, with actual leaf ancestry", async () => {
    const root = await category(), middle = await category(root), leaf = await category(middle);
    const samePrefix = await category(undefined, "Sibling root", `${root.slug}-sibling`);
    const f = await fixture(leaf), target = await simple(f), sibling = await simple(f, { categoryId: samePrefix.id });
    const illegalParent = await simple(f, { categoryId: root.id });
    const scope = { categoryId: root.id, storeId: f.store.id };
    const result = await catalog(scope);
    only(result, target.id); assert.equal(result.context.category!.isLeaf, false);
    assert.deepEqual(result.context.breadcrumbs.map(row => row.id), [root.id]);
    assert.ok(result.context.children.some(row => row.id === middle.id));
    assert.ok(!ids(result).includes(sibling.id)); assert.ok(!ids(result).includes(illegalParent.id));
    assert.deepEqual((await catalog({ storeId: f.store.id, categoryId: leaf.id })).context.breadcrumbs.map(row => row.id), [root.id, middle.id, leaf.id]);
    await db.user.update({ where: { id: f.owner.id }, data: { status: "BLOCKED", blockedAt: new Date(), blockedReason: "Visibility test" } });
    empty(await catalog({ categoryId: root.id }));
    error(await http(scope).expect(404), "RESOURCE_NOT_FOUND");
    await db.user.update({ where: { id: f.owner.id }, data: { status: "ACTIVE", blockedAt: null, blockedReason: null } });
    await db.store.update({ where: { id: f.store.id }, data: { status: "DRAFT" } });
    empty(await catalog({ categoryId: root.id }));
    error(await http(scope).expect(404), "RESOURCE_NOT_FOUND");
    await db.store.update({ where: { id: f.store.id }, data: { status: "ACTIVE" } });
    await db.product.update({ where: { id: target.id }, data: { publicationStatus: "ARCHIVED" } });
    empty(await catalog(scope));
    await db.product.update({ where: { id: target.id }, data: { publicationStatus: "ACTIVE" } });
    await db.category.update({ where: { id: middle.id }, data: { status: "INACTIVE" } });
    empty(await catalog(scope));
    error(await http({ ...scope, categoryId: leaf.id }).expect(404), "RESOURCE_NOT_FOUND");
    await db.category.update({ where: { id: middle.id }, data: { status: "ACTIVE" } });
    only(await catalog(scope), target.id);
    const inactiveChild = await category(leaf);
    await db.category.update({ where: { id: inactiveChild.id }, data: { status: "INACTIVE" } });
    empty(await catalog(scope));
  });

  test("all sorts span three stable pages with availability first, UUID ties, and unduplicated counts", async () => {
    const f = await fixture(), name = `${prefix} pagination tie`;
    const tags = await attribute(f.category.id, "MULTISELECT", ["First", "Second"]);
    const expected: { id: string; stock: number }[] = [];
    for (let index = 0; index < 55; index++) {
      const stock = index % 11 === 0 ? 0 : 1;
      const item = await simple(f, { name, priceMinor: 1000n, stockQuantity: stock });
      await value(item.id, tags.id, { options: tags.options.map(option => option.id) });
      expected.push({ id: item.id, stock });
    }
    const multipleOffers = await variants(f, [{ labels: ["One", "Two", "Three"] }], [
      { choices: [0], stock: 1, regular: 1000n }, { choices: [1], stock: 1, regular: 1000n }, { choices: [2], stock: 1, regular: 1000n },
    ], { name });
    await value(multipleOffers.product.id, tags.id, { options: tags.options.map(option => option.id) });
    expected.push({ id: multipleOffers.product.id, stock: 1 });
    expected.sort((a, b) => b.stock - a.stock || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const scope = { storeId: f.store.id, categoryId: f.category.id, q: name,
      [`attr[${tags.id}]`]: tags.options.map(option => option.id).join(",") };
    for (const sort of ["relevance", "newest", "price_asc", "price_desc"]) {
      const found: string[] = [];
      for (const page of [1, 2, 3]) {
        const result = await catalog({ ...scope, sort, page: String(page) });
        assert.deepEqual(result.pagination, { page, pageSize: 24, total: 56, totalPages: 3 });
        assert.deepEqual(ids(result), expected.slice((page - 1) * 24, page * 24).map(item => item.id));
        found.push(...ids(result));
      }
      assert.equal(new Set(found).size, 56);
      const beyond = await catalog({ ...scope, sort, page: "4" });
      assert.deepEqual(beyond.items, []); assert.equal(beyond.pagination.total, 56); assert.equal(beyond.pagination.totalPages, 3);
    }
    empty(await catalog({ ...scope, q: `${name} absent` }));
  });

  test("search ranks whole phrases across canonical fields, descriptions, categories and Stores", async () => {
    const root = await category(), leaf = await category(root), categoryMatch = await category(root, "Мідний   Промінь");
    const f = await fixture(leaf), storeMatch = await fixture(leaf, "МІДНИЙ   ПРОМІНЬ");
    const phrase = "мідний промінь";
    const exact = await simple(f, { name: "МІДНИЙ   ПРОМІНЬ" });
    const contains = await simple(f, { name: "Комплект Мідний Промінь для дому" });
    const brandItem = await simple(f), modelItem = await simple(f), textItem = await simple(f);
    const brand = await attribute(leaf.id, "SELECT", ["Мідний Промінь"], "brand");
    const model = await attribute(leaf.id, "TEXT", [], "model"), text = await attribute(leaf.id, "TEXT", [], "material");
    await value(brandItem.id, brand.id, { options: [brand.options[0]!.id] });
    await value(modelItem.id, model.id, { text: "Мідний\tПромінь" });
    await value(textItem.id, text.id, { text: "Мідний\nПрОмІнЬ" });
    const categoryItem = await simple(f, { categoryId: categoryMatch.id });
    const description = await simple(f, { description: "<p>Мідний</p><p>Промінь</p>" });
    const storeItem = await simple(storeMatch);
    const result = await catalog({ categoryId: root.id, q: "  МіДнИй \t ПрОмІнЬ  " });
    assert.equal(result.query.q, phrase);
    assert.deepEqual(ids(result), [exact.id, contains.id, ...[brandItem.id, modelItem.id].sort(),
      ...[textItem.id, categoryItem.id].sort(), description.id, storeItem.id]);
    // An active ancestor's name is searchable for a descendant leaf product.
    await db.category.update({ where: { id: root.id }, data: { name: "Родовий маяк" } });
    assert.equal((await catalog({ categoryId: root.id, q: "родовий маяк" })).pagination.total, 8);
    const number = await attribute(leaf.id, "NUMBER"), boolean = await attribute(leaf.id, "BOOLEAN");
    await value(exact.id, number.id, { number: "12.375" }); await value(exact.id, boolean.id, { boolean: false });
    only(await catalog({ storeId: f.store.id, q: "12.375" }), exact.id);
    only(await catalog({ storeId: f.store.id, q: "false" }), exact.id);
    await db.categoryAttribute.update({ where: { id: text.id }, data: { status: "INACTIVE" } });
    assert.ok(!ids(await catalog({ categoryId: root.id, q: phrase })).includes(textItem.id));
  });

  test("search treats apostrophes, percent, underscore and backslash literally and never searches SKU", async () => {
    const f = await fixture(), literal = await simple(f, { name: "O'Reilly literal %_\\ finish" });
    await simple(f, { name: "OReilly literal anything finish" });
    only(await catalog({ storeId: f.store.id, q: "%_\\" }), literal.id);
    only(await catalog({ storeId: f.store.id, q: "o'reilly" }), literal.id);
    empty(await catalog({ storeId: f.store.id, q: "%' OR true --" }));
    empty(await catalog({ storeId: f.store.id, q: `ADV-${literal.id.toUpperCase()}` }));
    // A phrase is contiguous; separated words must not silently become token OR.
    empty(await catalog({ storeId: f.store.id, q: "literal finish" }));
  });

  test("same-name Products remain separate and Store/Collection scopes never leak or silently widen", async () => {
    const leaf = await category(), a = await fixture(leaf), b = await fixture(leaf);
    const first = await simple(a, { name: "Shared exact name" }), second = await simple(b, { name: "Shared exact name" });
    await simple(a, { name: "Outside collection" });
    const collection = await db.collection.create({ data: { storeId: a.store.id, name: "Collection", slug: `${prefix}-${randomUUID()}`,
      products: { create: { productId: first.id, position: 0 } } } });
    const all = await catalog({ categoryId: leaf.id, q: "Shared exact name" });
    assert.equal(all.pagination.total, 2); assert.deepEqual(new Set(ids(all)), new Set([first.id, second.id]));
    only(await catalog({ storeId: b.store.id }), second.id);
    const scoped = await catalog({ storeId: a.store.id, collectionId: collection.id });
    only(scoped, first.id); assert.equal(scoped.context.store!.id, a.store.id); assert.equal(scoped.context.collection!.id, collection.id);
    error(await http({ storeId: b.store.id, collectionId: collection.id }).expect(404), "RESOURCE_NOT_FOUND");
    error(await http({ storeId: a.store.id, collectionId: randomUUID() }).expect(404), "RESOURCE_NOT_FOUND");
    await db.collection.update({ where: { id: collection.id }, data: { status: "INACTIVE" } });
    error(await http({ storeId: a.store.id, collectionId: collection.id }).expect(404), "RESOURCE_NOT_FOUND");
  });
});
