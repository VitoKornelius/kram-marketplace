import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import request from "supertest";
import type { CatalogResult } from "../src/catalog/types.js";

const testDatabase = process.env.DATABASE_TEST_URL;
if (testDatabase) assert.match(new URL(testDatabase).pathname, /(?:^|[_/-])test(?:ing)?(?:$|[_-])/i, "Catalog fixtures require an isolated test database");
process.env.DATABASE_URL = testDatabase ?? "postgresql://test:test@127.0.0.1:1/catalog_test";
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "catalog-integration-only-secret-".repeat(4);
process.env.APP_ORIGIN = "http://localhost:8088";
process.env.LOG_LEVEL = "silent";
const { parseCatalogQuery } = await import("../src/catalog/validation.js");
const { escapeLikeLiteral } = await import("../src/catalog/query.js");
const { ApiError } = await import("../src/errors.js");
const { createApp } = await import("../src/app.js");
const { db } = await import("../src/db.js");
const { signAccess } = await import("../src/auth/crypto.js");
const app = createApp({ credentialLimit: 1000, mailer: async () => {} });
const prefix = `catalog-${randomUUID().slice(0, 8)}`;
let ownerId: string | undefined;

function url(entries: Record<string, string>): string { return `/api/v1/products?${new URLSearchParams(entries)}`; }
function invalid(raw: string): void {
  assert.throws(() => parseCatalogQuery(`/api/v1/products?${raw}`), error => error instanceof ApiError && error.status === 400 && error.code === "VALIDATION_ERROR");
}

describe("catalog flat URL grammar", () => {
  test("defaults and phrase normalization preserve explicit zero and false", () => {
    assert.deepEqual(parseCatalogQuery("/api/v1/products"), {
      q: null, categoryId: null, storeId: null, collectionId: null, priceFromMinor: null, priceToMinor: null,
      inStock: false, sale: false, productRatingMin: null, storeRatingMin: null, sort: "newest", page: 1, attributes: [],
    });
    const query = parseCatalogQuery(url({ q: "  НоУТБУК\n\t  Lenovo  ", priceFromMinor: "0", priceToMinor: "9223372036854775807", inStock: "false", sale: "false", page: "100000" }));
    assert.equal(query.q, "ноутбук lenovo"); assert.equal(query.sort, "relevance"); assert.equal(query.page, 100000);
    assert.equal(query.priceFromMinor, "0"); assert.equal(query.priceToMinor, "9223372036854775807"); assert.equal(query.inStock, false);
    assert.equal(parseCatalogQuery(url({ q: " \t " })).q, null);
    assert.equal(parseCatalogQuery(url({ q: "x".repeat(200) })).q?.length, 200);
  });

  test("canonical UUIDs and groups normalize independently of Express nested parsing", () => {
    const categoryId = randomUUID(), optionA = randomUUID(), optionB = randomUUID();
    const choice = randomUUID(), number = randomUUID(), flag = randomUUID();
    const parsed = parseCatalogQuery(url({ categoryId: categoryId.toUpperCase(), [`bool[${flag.toUpperCase()}]`]: "false",
      [`max[${number}]`]: "0002.50000", [`min[${number.toUpperCase()}]`]: "-0.5000",
      [`attr[${choice}]`]: `${optionB.toUpperCase()},${optionA}` }));
    assert.equal(parsed.categoryId, categoryId);
    assert.deepEqual(parsed.attributes.map(filter => filter.attributeId), [choice, number, flag].sort());
    assert.deepEqual(parsed.attributes.find(filter => filter.attributeId === choice), { attributeId: choice, kind: "options", optionIds: [optionA, optionB].sort() });
    assert.deepEqual(parsed.attributes.find(filter => filter.attributeId === number), { attributeId: number, kind: "number", min: "-0.5", max: "2.5" });
    assert.deepEqual(parsed.attributes.find(filter => filter.attributeId === flag), { attributeId: flag, kind: "boolean", value: false });
  });

  test("unknown, repeated, nested, malformed and unsupported rating fields fail closed", () => {
    for (const raw of ["page=1&page=1", "q=one&%71=two", "pageSize=24", "rating=4", "sort=rating", "price[from]=1",
      "q[]=x", "q[x]=x", "__proto__[x]=a", "attr[id][0]=x", "foo=bar", "q=%", "q=%FF", "q=x&&page=1", "q", "q=%00"]) invalid(raw);
    const id = randomUUID();
    invalid(`categoryId=${id}&min[${id}]=0&min[${id.toUpperCase()}]=1`);
    invalid(`categoryId=${id}&attr[${id}]=${id}&bool[${id}]=false`);
    invalid(`categoryId=${id}&attr[${id}]=${id},${id.toUpperCase()}`);
  });

  test("money, decimal, page, sort and boolean grammar does not coerce invalid types", () => {
    for (const price of ["-1", "01", "1.0", "1e2", "9223372036854775808", "", "true"]) invalid(`priceFromMinor=${price}`);
    for (const page of ["0", "01", "-1", "1.0", "100001", "999999999999999999", ""]) invalid(`page=${page}`);
    for (const value of ["1", "0", "TRUE", "False", ""]) { invalid(`inStock=${value}`); invalid(`sale=${value}`); }
    invalid("priceFromMinor=2&priceToMinor=1"); invalid("sort=relevance"); invalid("q=+++&sort=relevance"); invalid("sort=unknown");
    const id = randomUUID();
    for (const value of ["1e2", "+2", ".5", "1.", "999999999999999999999", "0.00000000001", "NaN", ""]) {
      invalid(`categoryId=${id}&min[${id}]=${encodeURIComponent(value)}`);
    }
    invalid(`categoryId=${id}&min[${id}]=2&max[${id}]=1`);
    invalid(`attr[${id}]=${randomUUID()}`);
    invalid(`collectionId=${randomUUID()}`);
    invalid("categoryId=no-uuid"); invalid("storeId=");
  });

  test("technical limits reject excess data without applying a partial filter", () => {
    invalid(`q=${"x".repeat(201)}`); invalid(`q=${"+".repeat(16384)}`);
    const id = randomUUID();
    invalid(`categoryId=${id}&attr[${id}]=${Array.from({ length: 51 }, () => randomUUID()).join(",")}`);
    invalid(`categoryId=${id}&${Array.from({ length: 33 }, () => `bool[${randomUUID()}]=true`).join("&")}`);
    assert.equal(parseCatalogQuery(`/api/v1/products?categoryId=${id}&${Array.from({ length: 32 }, () => `bool[${randomUUID()}]=true`).join("&")}`).attributes.length, 32);
  });

  test("SQL literal escaping is separate from parameter binding", () => {
    assert.equal(escapeLikeLiteral("a%_\\b'"), "a\\%\\_\\\\b'");
  });
});

type Definition = Awaited<ReturnType<typeof db.categoryAttribute.create>>;
let bearer: string, storeId: string, parentId: string, categoryId: string;
let brand: Definition, ram: Definition, weight: Definition, backlight: Definition, model: Definition;
let lenovo: string, asus: string, ram8: string, ram16: string, ram32: string;
let laptopA: string, laptopB: string, laptopC: string, laptopMissing: string;

function write(path: string, data: object) {
  return request(app).post(`/api/v1${path}`).set("Authorization", bearer).set("Origin", process.env.APP_ORIGIN!)
    .set("Idempotency-Key", randomUUID()).send(data);
}
async function product(name: string, priceMinor: string, stock: number, attributes: { attributeId: string; value: unknown }[]): Promise<string> {
  const created = await write("/seller/products", { categoryId, name, slug: `${prefix}-${randomUUID()}`, description: "<p>Компактний <strong>ноутбук</strong> для роботи &amp; навчання.</p>",
    priceMinor, salePriceMinor: null, sku: `CAT-${randomUUID()}`, initialStockQuantity: stock, attributes }).expect(201);
  const id = created.body.data.product.id as string;
  const upload = await db.uploadedFile.create({ data: { ownerUserId: ownerId!, productId: id, storageKey: `${randomUUID()}.webp`,
    purpose: "PRODUCT", mimeType: "image/webp", sizeBytes: 44, width: 1, height: 1, sha256: "c".repeat(64) } });
  const attached = await write(`/seller/products/${id}/images`, { uploadId: upload.id, altText: "Ноутбук", expectedVersion: created.body.data.product.version }).expect(200);
  await write(`/seller/products/${id}/publish`, { expectedVersion: attached.body.data.product.version }).expect(200);
  return id;
}
async function catalog(extra: Record<string, string> = {}, expected = 200) {
  const response = await request(app).get(url({ storeId, categoryId, ...extra })).expect(expected);
  assert.equal(response.headers["cache-control"], "no-store");
  if (expected === 200) return response.body.data as CatalogResult;
  assert.equal(response.body.error.code, expected === 404 ? "RESOURCE_NOT_FOUND" : "VALIDATION_ERROR");
  assert.ok(response.body.error.requestId);
  return undefined;
}

describe("catalog schema and basic HTTP projection", { skip: !testDatabase, concurrency: false }, () => {
  before(async () => {
    const owner = await db.user.create({ data: { email: `${prefix}@example.invalid`, firstName: "Catalog", lastName: "Fixture", passwordHash: "catalog-fixture-unused" } });
    ownerId = owner.id;
    const session = await db.authSession.create({ data: { userId: owner.id, refreshTokenHash: randomUUID().replaceAll("-", "") + randomUUID().replaceAll("-", ""), expiresAt: new Date(Date.now() + 3600000) } });
    bearer = `Bearer ${await signAccess(owner.id, session.id)}`;
    const store = await db.store.create({ data: { ownerId, name: "Catalog laptop fixture", slug: prefix, shortDescription: "Catalog isolated HTTP fixture", status: "ACTIVE" } });
    storeId = store.id;
    const parent = await db.category.create({ data: { name: "Комп’ютери", slug: prefix, path: prefix } }); parentId = parent.id;
    const leaf = await db.category.create({ data: { name: "Ноутбуки", slug: "laptops", parentId, path: `${prefix}/laptops` } }); categoryId = leaf.id;
    brand = await db.categoryAttribute.create({ data: { categoryId, name: "Бренд", slug: "brand", type: "SELECT", filterable: true } });
    ram = await db.categoryAttribute.create({ data: { categoryId, name: "RAM", slug: "ram", type: "MULTISELECT", filterable: true } });
    weight = await db.categoryAttribute.create({ data: { categoryId, name: "Вага", slug: "weight", type: "NUMBER", filterable: true, unit: "кг" } });
    backlight = await db.categoryAttribute.create({ data: { categoryId, name: "Підсвічування", slug: "backlight", type: "BOOLEAN", filterable: true } });
    model = await db.categoryAttribute.create({ data: { categoryId, name: "Модель", slug: "model", type: "TEXT" } });
    lenovo = (await db.categoryAttributeOption.create({ data: { attributeId: brand.id, label: "Lenovo", value: "lenovo" } })).id;
    asus = (await db.categoryAttributeOption.create({ data: { attributeId: brand.id, label: "ASUS", value: "asus" } })).id;
    ram8 = (await db.categoryAttributeOption.create({ data: { attributeId: ram.id, label: "8", value: "8" } })).id;
    ram16 = (await db.categoryAttributeOption.create({ data: { attributeId: ram.id, label: "16", value: "16" } })).id;
    ram32 = (await db.categoryAttributeOption.create({ data: { attributeId: ram.id, label: "32", value: "32" } })).id;
    laptopA = await product("Laptop A", "3000000", 4, [{ attributeId: brand.id, value: lenovo }, { attributeId: ram.id, value: [ram16] },
      { attributeId: weight.id, value: "1.5000000000" }, { attributeId: backlight.id, value: false }, { attributeId: model.id, value: "ThinkBook" }]);
    laptopB = await product("Laptop B", "2000000", 0, [{ attributeId: brand.id, value: lenovo }, { attributeId: ram.id, value: [ram8] },
      { attributeId: weight.id, value: "1.5" }, { attributeId: backlight.id, value: true }]);
    laptopC = await product("Laptop C", "5000000", 3, [{ attributeId: brand.id, value: asus }, { attributeId: ram.id, value: [ram16, ram32] },
      { attributeId: weight.id, value: "2" }, { attributeId: backlight.id, value: true }]);
    laptopMissing = await product("Laptop without optional values", "3500000", 0, [{ attributeId: brand.id, value: lenovo }, { attributeId: ram.id, value: [ram16] }]);
  });

  test("public cards have scoped totals, ancestor context, exact money and no private detail fields", async () => {
    const result = (await catalog())!;
    assert.equal(result.pagination.total, 4); assert.equal(result.pagination.pageSize, 24); assert.equal(result.pagination.totalPages, 1);
    assert.deepEqual(result.context.breadcrumbs.map(row => row.id), [parentId, categoryId]);
    assert.equal(result.context.category?.isLeaf, true); assert.deepEqual(result.context.children, []);
    const card = result.items.find(item => item.id === laptopA)!;
    assert.equal(card.rating, null); assert.equal(card.reviewCount, 0); assert.equal(card.store.rating, null);
    assert.equal(card.price.minMinor, "3000000"); assert.equal(card.price.maxMinor, "3000000"); assert.equal(card.price.isFrom, false);
    assert.equal(card.price.representativeVariantId, null); assert.equal(card.price.representativeStockQuantity, 4);
    assert.equal(card.matchingVariantCount, 0); assert.equal(card.matchingInStockVariantCount, 0);
    assert.match(card.image!.url, /^\/api\/v1\/media\/[a-f0-9-]+$/); assert.equal(card.image!.altText, "Ноутбук");
    for (const privateField of ["sku", "ownerId", "description", "statusHistory", "inventoryMovements", "options", "variants", "version"]) assert.equal(privateField in card, false);
    const parent = (await catalog({ categoryId: parentId }))!;
    assert.equal(parent.pagination.total, 4); assert.equal(parent.context.category?.isLeaf, false);
    assert.deepEqual(parent.context.children.map(row => row.id), [categoryId]);
  });

  test("Lenovo + RAM16 + price cap + stock combine on the selected laptop leaf", async () => {
    const result = (await catalog({ [`attr[${brand.id}]`]: lenovo, [`attr[${ram.id}]`]: ram16, priceToMinor: "4000000", inStock: "true" }))!;
    assert.deepEqual(result.items.map(item => item.id), [laptopA]);
    assert.equal(result.items[0]!.availability, "IN_STOCK");
    assert.equal(result.query.priceToMinor, "4000000");
  });

  test("option OR and group AND use overlap without duplicated products", async () => {
    const result = (await catalog({ [`attr[${brand.id}]`]: `${asus},${lenovo}`, [`attr[${ram.id}]`]: `${ram16},${ram32}` }))!;
    assert.equal(result.pagination.total, 3);
    assert.deepEqual(result.items.map(item => item.id).sort(), [laptopA, laptopC, laptopMissing].sort());
  });

  test("inclusive decimal boundaries and BOOLEAN false exclude missing values", async () => {
    const result = (await catalog({ [`min[${weight.id}]`]: "1.5000", [`max[${weight.id}]`]: "1.5", [`bool[${backlight.id}]`]: "false" }))!;
    assert.deepEqual(result.items.map(item => item.id), [laptopA]);
    const noStockFilter = (await catalog({ inStock: "false", sale: "false" }))!;
    assert.equal(noStockFilter.items.find(item => item.id === laptopB)!.availability, "OUT_OF_STOCK");
  });

  test("search includes canonical brand/model, exact number/boolean and plain rich-description text", async () => {
    for (const q of [" thinkBOOK ", "false", "ні"]) assert.deepEqual((await catalog({ q }))!.items.map(item => item.id), [laptopA]);
    assert.equal((await catalog({ q: "LENOVO" }))!.pagination.total, 3);
    assert.equal((await catalog({ q: "1.5" }))!.pagination.total, 2);
    assert.equal((await catalog({ q: "для  роботи & навчання" }))!.pagination.total, 4);
    assert.equal((await catalog({ q: "strong" }))!.pagination.total, 0);
    assert.equal((await catalog({ q: "amp;" }))!.pagination.total, 0);
  });

  test("schema rejects foreign, inactive, mismatched and TEXT facets and accepts only visible leaves", async () => {
    await catalog({ categoryId: parentId, [`attr[${brand.id}]`]: lenovo }, 400);
    await catalog({ [`bool[${weight.id}]`]: "true" }, 400);
    await catalog({ [`min[${brand.id}]`]: "0" }, 400);
    await catalog({ [`attr[${brand.id}]`]: ram16 }, 400);
    await catalog({ [`bool[${model.id}]`]: "false" }, 400);
    await catalog({ [`attr[${randomUUID()}]`]: lenovo }, 400);
    const hidden = await db.categoryAttributeOption.create({ data: { attributeId: brand.id, label: "Retired", value: "retired", isActive: false } });
    await catalog({ [`attr[${brand.id}]`]: hidden.id }, 400);
    const retired = await db.categoryAttribute.create({ data: { categoryId, name: "Retired", slug: "retired", type: "BOOLEAN", filterable: true, status: "INACTIVE" } });
    await catalog({ [`bool[${retired.id}]`]: "false" }, 400);
    await catalog({ storeId: randomUUID() }, 404);
    await catalog({ categoryId: randomUUID() }, 404);
    await catalog({ collectionId: randomUUID() }, 404);
  });

  test("page beyond the last retains total while an empty query has zero pages", async () => {
    const beyond = (await catalog({ page: "100000" }))!;
    assert.deepEqual(beyond.items, []); assert.equal(beyond.pagination.total, 4); assert.equal(beyond.pagination.totalPages, 1);
    const empty = (await catalog({ q: `no-match-${randomUUID()}` }))!;
    assert.deepEqual(empty.items, []); assert.equal(empty.pagination.total, 0); assert.equal(empty.pagination.totalPages, 0);
  });
});

after(async () => {
  if (testDatabase && ownerId) {
    await db.authSession.updateMany({ where: { userId: ownerId }, data: { revokedAt: new Date() } });
    await db.user.update({ where: { id: ownerId }, data: { status: "BLOCKED", blockedAt: new Date(), blockedReason: "Completed isolated catalog fixture" } });
  }
  await db.$disconnect();
});
