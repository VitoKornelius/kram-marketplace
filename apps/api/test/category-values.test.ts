import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";

const testDatabase = process.env.DATABASE_TEST_URL;
if (testDatabase) assert.match(new URL(testDatabase).pathname, /(?:^|[_/-])test(?:ing)?(?:$|[_-])/i);
process.env.DATABASE_URL = testDatabase ?? "postgresql://test:test@127.0.0.1:1/category_values_test";
process.env.JWT_SECRET = "category-values-only-test-".repeat(4);
process.env.NODE_ENV = "test"; process.env.LOG_LEVEL = "silent";
const { db } = await import("../src/db.js");
const { ApiError } = await import("../src/errors.js");
const { validateCategoryValues } = await import("../src/categories/values.js");
const prefix = `values-${randomUUID().slice(0, 8)}`;
let categoryId: string, otherCategoryId: string;
const ids: Record<string, string> = {};

function values(overrides: Record<string, unknown> = {}) {
  const fields = { text: "  Полотно  ", number: "9007199254740993.1234567890", boolean: false, select: ids.blue, multi: [ids.small, ids.large], ...overrides };
  return Object.entries(fields).map(([key, value]) => ({ attributeId: ids[key] ?? key, value }));
}
function validate(input: unknown, id = categoryId) {
  return db.$transaction(tx => validateCategoryValues(tx, id, input));
}
async function invalid(input: unknown) {
  await assert.rejects(validate(input), error => error instanceof ApiError && error.status === 400 && error.code === "VALIDATION_ERROR");
}

before(async () => {
  if (!testDatabase) return;
  const category = await db.category.create({ data: { name: "Exact typed fixture", slug: prefix, path: prefix } }); categoryId = category.id;
  const other = await db.category.create({ data: { name: "Other fixture", slug: `${prefix}-other`, path: `${prefix}-other` } }); otherCategoryId = other.id;
  for (const [slug, type] of [["text", "TEXT"], ["number", "NUMBER"], ["boolean", "BOOLEAN"], ["select", "SELECT"], ["multi", "MULTISELECT"]] as const) {
    const item = await db.categoryAttribute.create({ data: { categoryId, slug, name: slug, type, required: true, variantable: type === "SELECT" || type === "MULTISELECT" } }); ids[slug] = item.id;
  }
  for (const [name, attribute] of [["blue", "select"], ["red", "select"], ["small", "multi"], ["large", "multi"]]) {
    const item = await db.categoryAttributeOption.create({ data: { attributeId: ids[attribute], label: name, value: name } }); ids[name] = item.id;
  }
  const foreign = await db.categoryAttribute.create({ data: { categoryId: other.id, name: "Foreign", slug: "foreign", type: "TEXT" } }); ids.foreign = foreign.id;
  const inactive = await db.categoryAttribute.create({ data: { categoryId, name: "Inactive", slug: "inactive", type: "TEXT", status: "INACTIVE" } }); ids.inactive = inactive.id;
  const inactiveOption = await db.categoryAttributeOption.create({ data: { attributeId: ids.select, label: "Hidden", value: "hidden", isActive: false } }); ids.hidden = inactiveOption.id;
});

after(async () => {
  if (testDatabase && categoryId) {
    // This suite never creates a Product or audit. Its unused schema fixtures are
    // safe to remove without bypassing any immutable/history guards.
    await db.categoryAttributeOption.deleteMany({ where: { attribute: { categoryId: { in: [categoryId, otherCategoryId] } } } });
    await db.categoryAttribute.deleteMany({ where: { categoryId: { in: [categoryId, otherCategoryId] } } });
    await db.category.deleteMany({ where: { id: { in: [categoryId, otherCategoryId] } } });
  }
  await db.$disconnect();
});

describe("category value validation against current database schema", { skip: !testDatabase, concurrency: false }, () => {
  test("all five types produce exact persistence fields and preserve false and large decimal precision", async () => {
    const result = await validate(values());
    const byId = new Map(result.map(item => [item.attributeId, item]));
    assert.deepEqual(byId.get(ids.text), { attributeId: ids.text, textValue: "Полотно", numberValue: null, booleanValue: null, optionIds: [] });
    assert.equal(byId.get(ids.number)!.numberValue, "9007199254740993.123456789");
    assert.equal(byId.get(ids.boolean)!.booleanValue, false);
    assert.deepEqual(byId.get(ids.select)!.optionIds, [ids.blue]);
    assert.deepEqual(new Set(byId.get(ids.multi)!.optionIds), new Set([ids.small, ids.large]));
  });

  test("decimal strings enforce storage precision, disallow exponent/NaN and never accept JS floats", async () => {
    const exact = await validate(values({ number: "99999999999999999999.9999999999" }));
    assert.equal(exact.find(item => item.attributeId === ids.number)!.numberValue, "99999999999999999999.9999999999");
    for (const number of [1.25, "1e3", "NaN", "Infinity", "100000000000000000000", "0.12345678901", "", " 12 "]) await invalid(values({ number }));
    const negative = await validate(values({ number: "-0.25" }));
    assert.equal(negative.find(item => item.attributeId === ids.number)!.numberValue, "-0.25");
  });

  test("typed fields reject coercion, empty text and wrong cardinality", async () => {
    for (const change of [{ text: 123 }, { text: "   " }, { text: "x".repeat(5001) }, { boolean: "false" }, { boolean: 0 }, { select: [ids.blue, ids.red] }, { multi: ids.small }, { multi: [] }]) await invalid(values(change));
  });

  test("missing required and duplicate attributes are rejected instead of silently overwritten", async () => {
    await invalid(values().filter(item => item.attributeId !== ids.boolean));
    await invalid([...values(), { attributeId: ids.text, value: "Duplicate" }]);
    await invalid([]);
  });

  test("foreign or inactive attributes and options cannot be selected", async () => {
    await invalid([...values(), { attributeId: ids.foreign, value: "Wrong category" }]);
    await invalid([...values(), { attributeId: ids.inactive, value: "Inactive" }]);
    await invalid([...values(), { attributeId: randomUUID(), value: "Missing" }]);
    await invalid(values({ select: ids.small }));
    await invalid(values({ select: ids.hidden }));
    await invalid(values({ multi: [ids.small, ids.small] }));
    await invalid(values({ multi: [ids.small, ids.red] }));
  });

  test("strict payload shape rejects unknown scalar columns, bad UUIDs and oversized attribute lists", async () => {
    await invalid(values().map((item, i) => i === 0 ? { ...item, textValue: "Injected" } : item));
    await invalid([{ attributeId: "not-uuid", value: "Invalid" }]);
    await invalid({ attributes: values() });
    await invalid(Array.from({ length: 257 }, () => ({ attributeId: randomUUID(), value: "x" })));
  });

  test("unavailable or non-leaf category is refused even when supplied values are well shaped", async () => {
    const root = await db.category.create({ data: { name: "Tree parent", slug: `${prefix}-parent`, path: `${prefix}-parent` } });
    const child = await db.category.create({ data: { name: "Tree child", slug: "child", path: `${prefix}-parent/child`, parentId: root.id, status: "INACTIVE" } });
    try {
      await assert.rejects(validate([], root.id), error => error instanceof ApiError && error.code === "CATEGORY_NOT_LEAF");
      await assert.rejects(validate([], child.id), error => error instanceof ApiError && error.status === 404);
      await assert.rejects(validate([], randomUUID()), error => error instanceof ApiError && error.status === 404);
    } finally { await db.category.delete({ where: { id: child.id } }); await db.category.delete({ where: { id: root.id } }); }
  });

  test("schema changes are observed on the next validation and inactive required attributes no longer demand values", async () => {
    await db.categoryAttribute.update({ where: { id: ids.text }, data: { status: "INACTIVE" } });
    try {
      const filtered = values().filter(item => item.attributeId !== ids.text);
      assert.equal((await validate(filtered)).length, 4);
      await invalid(values());
    } finally { await db.categoryAttribute.update({ where: { id: ids.text }, data: { status: "ACTIVE" } }); }
  });
});
