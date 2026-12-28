import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import request, { type Response } from "supertest";

const testDatabase = process.env.DATABASE_TEST_URL;
if (testDatabase) assert.match(new URL(testDatabase).pathname, /(?:^|[_/-])test(?:ing)?(?:$|[_-])/i);
process.env.DATABASE_URL = testDatabase ?? "postgresql://test:test@127.0.0.1:1/category_test";
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "category-integration-only-".repeat(4);
process.env.APP_ORIGIN = "http://localhost:8088";
process.env.LOG_LEVEL = "silent";
const { createApp } = await import("../src/app.js");
const { db } = await import("../src/db.js");
const { signAccess } = await import("../src/auth/crypto.js");
const app = createApp({ credentialLimit: 1000, mailer: async () => {} });
const prefix = `cat-${randomUUID().slice(0, 8)}`;
const actors: string[] = [];
type Actor = { id: string; bearer: string };
type Category = { id: string; parentId: string | null; name: string; slug: string; path: string; version: number; status: string; isLeaf: boolean; children?: Category[] };
let admin: Actor, secondAdmin: Actor, user: Actor;
const reason = "Isolated category integration decision";

async function actor(role: "USER" | "ADMIN" = "USER"): Promise<Actor> {
  const item = await db.user.create({ data: { email: `${prefix}-${randomUUID()}@example.invalid`, firstName: "Category", lastName: "Fixture", passwordHash: "not-a-login-password", role, notificationPreference: { create: {} } } });
  actors.push(item.id);
  const session = await db.authSession.create({ data: { userId: item.id, refreshTokenHash: randomUUID().replaceAll("-", "") + randomUUID().replaceAll("-", ""), expiresAt: new Date(Date.now() + 3_600_000) } });
  return { id: item.id, bearer: `Bearer ${await signAccess(item.id, session.id)}` };
}
function send(method: "post" | "patch" | "delete", path: string, body: object, as = admin, key = randomUUID()) {
  return request(app)[method](`/api/v1/admin/categories${path}`).set("Authorization", as.bearer)
    .set("Origin", process.env.APP_ORIGIN!).set("Idempotency-Key", key).send(body);
}
function get(path: string, as?: Actor) {
  const req = request(app).get(`/api/v1${path}`);
  return as ? req.set("Authorization", as.bearer) : req;
}
function expectCode(response: Response, code: string) { assert.equal(response.body.error.code, code); assert.ok(response.body.error.requestId); }
const version = async (id: string) => (await db.category.findUniqueOrThrow({ where: { id } })).version;
async function category(fields: Record<string, unknown> = {}, as = admin) {
  const response = await send("post", "", { reason, name: "Тестова категорія", slug: `${prefix}-${randomUUID().slice(0, 8)}`, ...fields }, as).expect(201);
  return response.body.data.category as Category;
}
async function patchCategory(id: string, fields: Record<string, unknown>, status = 200, as = admin, key = randomUUID()) {
  return send("patch", `/${id}`, { expectedVersion: await version(id), reason, ...fields }, as, key).expect(status);
}
async function statusCategory(id: string, action: "activate" | "deactivate", status = 200, key = randomUUID()) {
  return send("post", `/${id}/${action}`, { expectedVersion: await version(id), reason }, admin, key).expect(status);
}
async function attribute(categoryId: string, fields: Record<string, unknown> = {}) {
  const response = await send("post", `/${categoryId}/attributes`, { expectedVersion: await version(categoryId), reason, name: "Характеристика", slug: `attr-${randomUUID().slice(0, 8)}`, type: "TEXT", ...fields }).expect(201);
  return response.body.data.attribute as { id: string; type: string; firstUsedAt: string | null; [key: string]: unknown };
}
async function option(categoryId: string, attributeId: string, fields: Record<string, unknown> = {}) {
  const response = await send("post", `/${categoryId}/attributes/${attributeId}/options`, { expectedVersion: await version(categoryId), reason, label: "Значення", value: `value-${randomUUID().slice(0, 8)}`, ...fields }).expect(201);
  return response.body.data.option as { id: string; value: string; [key: string]: unknown };
}
async function schemaMutation(method: "post" | "patch" | "delete", categoryId: string, tail: string, fields: Record<string, unknown> = {}, status = 200) {
  return send(method, `/${categoryId}/attributes${tail}`, { expectedVersion: await version(categoryId), reason, ...fields }).expect(status);
}
function findNode(items: Category[], id: string): Category | undefined {
  for (const item of items) { if (item.id === id) return item; const child = findNode(item.children ?? [], id); if (child) return child; }
}
async function product(categoryId: string, publicationStatus: "DRAFT" | "ACTIVE" = "DRAFT") {
  const owner = await actor();
  return db.$transaction(async tx => {
    const store = await tx.store.create({ data: { ownerId: owner.id, name: "Product fixture", slug: `${prefix}-${randomUUID()}`, shortDescription: "Isolated fixture", status: "ACTIVE" } });
    const item = await tx.product.create({ data: { storeId: store.id, categoryId, name: "Fixture", slug: `${prefix}-${randomUUID()}`, description: "Fixture", priceMinor: 100n, stockQuantity: 1, publicationStatus } });
    await tx.skuRegistry.create({ data: { storeId: store.id, productId: item.id, sku: `CAT-${randomUUID().toUpperCase()}` } });
    return item;
  });
}

after(async () => {
  if (testDatabase && actors.length) {
    await db.authSession.updateMany({ where: { userId: { in: actors } }, data: { revokedAt: new Date() } });
    await db.user.updateMany({ where: { id: { in: actors } }, data: { status: "BLOCKED", blockedAt: new Date(), blockedReason: "Completed isolated category fixture" } });
  }
  await db.$disconnect();
});

describe("global category and attribute HTTP boundaries", { skip: !testDatabase, concurrency: false }, () => {
  before(async () => { admin = await actor("ADMIN"); secondAdmin = await actor("ADMIN"); user = await actor(); });

  test("anonymous public reads work while category administration requires current active ADMIN", async () => {
    await get("/categories/tree").expect(200);
    await get("/admin/categories/tree").expect(401);
    await get("/admin/categories/tree", user).expect(403);
    await send("post", "", { reason, name: "Denied", slug: `${prefix}-denied` }, user).expect(403);
    const restricted = await actor("ADMIN");
    await db.user.update({ where: { id: restricted.id }, data: { status: "BLOCKED", blockedAt: new Date(), blockedReason: "Fixture restriction" } });
    await get("/admin/categories/tree", restricted).expect(403);
    assert.equal(await db.category.count({ where: { slug: `${prefix}-denied` } }), 0);
  });

  test("three-level tree has server paths, stable ordering and leaf-only local schemas", async () => {
    const root = await category({ name: "Електроніка", slug: `${prefix}-electronics` });
    const middle = await category({ name: "Комп’ютерна техніка", slug: "computers", parentId: root.id });
    const leaf = await category({ name: "Ноутбуки", slug: "laptops", parentId: middle.id });
    const other = await category({ name: "Монітори", slug: "monitors", parentId: middle.id, sortOrder: 5 });
    assert.equal(leaf.path, `${root.slug}/computers/laptops`);
    const tree = await get("/categories/tree").expect(200);
    assert.deepEqual(findNode(tree.body.data.items, middle.id)!.children!.map(item => item.id), [leaf.id, other.id]);
    assert.equal(findNode(tree.body.data.items, root.id)!.isLeaf, false);
    assert.equal(findNode(tree.body.data.items, leaf.id)!.isLeaf, true);
    expectCode(await get(`/categories/${middle.id}/schema`).expect(409), "CATEGORY_NOT_LEAF");
    const local = await attribute(leaf.id, { name: "RAM", slug: "ram", type: "SELECT", required: true, filterable: true, comparable: true, variantable: true, unit: "GB" });
    const ram = await option(leaf.id, local.id, { label: "16 GB", value: "16" });
    const schema = await get(`/categories/${leaf.id}/schema`).expect(200);
    assert.equal(schema.body.data.attributes.length, 1); assert.equal(schema.body.data.attributes[0].options[0].id, ram.id);
    assert.equal(schema.body.data.attributes[0].unit, "GB"); assert.equal(schema.body.data.attributes[0].required, true);
    assert.equal(schema.body.data.attributes[0].variantable, true);
    assert.ok(!("firstUsedAt" in schema.body.data.attributes[0]));
    assert.deepEqual((await get(`/categories/${other.id}/schema`).expect(200)).body.data.attributes, []);
    assert.equal(await version(root.id), 2); assert.equal(await version(middle.id), 3);
  });

  test("normalized sibling and root slug races allow one winner, but different parents can reuse a slug", async () => {
    const slug = `${prefix}-race`;
    const race = await Promise.all([send("post", "", { reason, name: "A", slug }), send("post", "", { reason, name: "B", slug: ` ${slug.toUpperCase()} ` }, secondAdmin)]);
    assert.deepEqual(race.map(item => item.status).sort(), [201, 409]);
    expectCode(race.find(item => item.status === 409)!, "CATEGORY_SLUG_EXISTS");
    const p1 = await category(), p2 = await category();
    const first = await category({ parentId: p1.id, slug: "shared" });
    const second = await category({ parentId: p2.id, slug: "shared" });
    assert.notEqual(first.path, second.path);
    await send("post", "", { reason, name: "Duplicate", slug: "shared", parentId: p1.id }).expect(409);
  });

  test("rename and move rewrite descendants atomically; collision leaves all paths and versions unchanged", async () => {
    const a = await category(), b = await category();
    const branch = await category({ parentId: a.id, slug: "branch" });
    const leaf = await category({ parentId: branch.id, slug: "leaf" });
    await patchCategory(branch.id, { parentId: b.id, slug: "renamed" });
    assert.equal((await db.category.findUniqueOrThrow({ where: { id: leaf.id } })).path, `${b.slug}/renamed/leaf`);
    assert.equal((await db.category.findUniqueOrThrow({ where: { id: branch.id } })).path, `${b.slug}/renamed`);
    const occupied = await category({ parentId: b.id, slug: "taken" });
    const before = await db.category.findMany({ where: { id: { in: [branch.id, leaf.id] } }, orderBy: { id: "asc" } });
    expectCode(await patchCategory(branch.id, { slug: occupied.slug }, 409), "CATEGORY_SLUG_EXISTS");
    assert.deepEqual(await db.category.findMany({ where: { id: { in: [branch.id, leaf.id] } }, orderBy: { id: "asc" } }), before);
  });

  test("self, ancestor and simultaneous reciprocal moves cannot create a category cycle", async () => {
    const root = await category(); const child = await category({ parentId: root.id });
    expectCode(await patchCategory(root.id, { parentId: root.id }, 409), "CATEGORY_CYCLE");
    expectCode(await patchCategory(root.id, { parentId: child.id }, 409), "CATEGORY_CYCLE");
    const a = await category(), b = await category();
    const replies = await Promise.all([
      send("patch", `/${a.id}`, { expectedVersion: a.version, reason, parentId: b.id }),
      send("patch", `/${b.id}`, { expectedVersion: b.version, reason, parentId: a.id }, secondAdmin),
    ]);
    assert.deepEqual(replies.map(reply => reply.status).sort(), [200, 409]);
    assert.ok(["CATEGORY_CYCLE", "VERSION_CONFLICT"].includes(replies.find(reply => reply.status === 409)!.body.error.code));
    const rows = await db.category.findMany({ where: { id: { in: [a.id, b.id] } } });
    assert.equal(rows.filter(row => row.parentId !== null).length, 1);
  });

  test("inactive children still make a parent non-leaf and schema/product leaves cannot gain children", async () => {
    const root = await category(); const child = await category({ parentId: root.id });
    await statusCategory(child.id, "deactivate");
    const publicRoot = findNode((await get("/categories/tree").expect(200)).body.data.items, root.id)!;
    assert.equal(publicRoot.isLeaf, false); assert.deepEqual(publicRoot.children, []);
    const schemaLeaf = await category(); await attribute(schemaLeaf.id);
    expectCode(await send("post", "", { reason, name: "Invalid child", slug: "child", parentId: schemaLeaf.id }).expect(409), "CATEGORY_HAS_SCHEMA");
    const productLeaf = await category(); await product(productLeaf.id);
    expectCode(await send("post", "", { reason, name: "Invalid child", slug: "child", parentId: productLeaf.id }).expect(409), "CATEGORY_HAS_SCHEMA");
  });

  test("deactivation hides a subtree without deleting it and activation restores only a node with active ancestors", async () => {
    const root = await category(); const child = await category({ parentId: root.id }); const leaf = await category({ parentId: child.id });
    const item = await product(leaf.id);
    await statusCategory(root.id, "deactivate");
    assert.equal(findNode((await get("/categories/tree").expect(200)).body.data.items, root.id), undefined);
    await get(`/categories/${leaf.id}/schema`).expect(404);
    assert.equal((await db.product.findUniqueOrThrow({ where: { id: item.id } })).categoryId, leaf.id);
    expectCode(await statusCategory(leaf.id, "activate", 409), "CATEGORY_PARENT_INACTIVE");
    await statusCategory(root.id, "activate");
    assert.equal((await db.category.findUniqueOrThrow({ where: { id: child.id } })).status, "INACTIVE");
    await statusCategory(child.id, "activate"); await statusCategory(leaf.id, "activate");
    await get(`/categories/${leaf.id}/schema`).expect(200);
  });

  test("category deletes reject all live references and do not silently remove descendants or attributes", async () => {
    const root = await category(); await category({ parentId: root.id });
    const schemaLeaf = await category(); await attribute(schemaLeaf.id);
    const productLeaf = await category(); await product(productLeaf.id);
    const storeLeaf = await category(); const owner = await actor();
    await db.store.create({ data: { ownerId: owner.id, name: "Direction fixture", slug: `${prefix}-${randomUUID()}`, shortDescription: "Fixture", primaryCategoryId: storeLeaf.id } });
    const comparisonLeaf = await category(); await db.comparisonList.create({ data: { userId: owner.id, categoryId: comparisonLeaf.id } });
    for (const c of [root, schemaLeaf, productLeaf, storeLeaf, comparisonLeaf]) {
      expectCode(await send("delete", `/${c.id}`, { expectedVersion: await version(c.id), reason }).expect(409), "CATEGORY_IN_USE");
      assert.ok(await db.category.findUnique({ where: { id: c.id } }));
    }
    const empty = await category(); const body = { expectedVersion: empty.version, reason }, key = randomUUID();
    await send("delete", `/${empty.id}`, body, admin, key).expect(204);
    await send("delete", `/${empty.id}`, body, admin, key).expect(204);
    assert.equal(await db.adminAuditLog.count({ where: { entityId: empty.id, action: "CATEGORY_DELETE" } }), 1);
  });

  test("nested attribute and option identifiers cannot target resources outside the URL category", async () => {
    const a = await category(), b = await category(); const attr = await attribute(b.id, { type: "SELECT" }); const opt = await option(b.id, attr.id);
    await schemaMutation("patch", a.id, `/${attr.id}`, { name: "Wrong category" }, 404);
    await schemaMutation("patch", a.id, `/${attr.id}/options/${opt.id}`, { label: "Wrong category" }, 404);
    const otherAttr = await attribute(b.id, { type: "SELECT" });
    await schemaMutation("patch", b.id, `/${otherAttr.id}/options/${opt.id}`, { label: "Wrong attribute" }, 404);
    assert.equal((await db.categoryAttributeOption.findUniqueOrThrow({ where: { id: opt.id } })).label, "Значення");
  });

  test("strict fields, explicit reason, Origin, version and idempotency are enforced before mutations", async () => {
    for (const extra of [{ status: "INACTIVE" }, { path: "forged/path" }, { version: 99 }, { ownerId: user.id }]) {
      await send("post", "", { name: "Strict", slug: `${prefix}-strict`, reason, ...extra }).expect(400);
    }
    await send("post", "", { name: "Strict", slug: `${prefix}-strict` }).expect(400);
    await request(app).post("/api/v1/admin/categories").set("Authorization", admin.bearer).set("Origin", process.env.APP_ORIGIN!).send({ name: "No key", slug: `${prefix}-strict`, reason }).expect(400);
    await request(app).post("/api/v1/admin/categories").set("Authorization", admin.bearer).set("Origin", "https://evil.invalid").set("Idempotency-Key", randomUUID()).send({ name: "Wrong origin", slug: `${prefix}-strict`, reason }).expect(403);
    const c = await category();
    await send("patch", `/${c.id}`, { reason, name: "Missing version" }).expect(400);
    const attr = await attribute(c.id);
    await schemaMutation("patch", c.id, `/${attr.id}`, { firstUsedAt: new Date().toISOString() }, 400);
    await schemaMutation("patch", c.id, `/${attr.id}`, { slug: "changed" }, 400);
    assert.equal(await db.category.count({ where: { slug: `${prefix}-strict` } }), 0);
  });

  test("attribute flags, scalar types and options are validated before changing a schema", async () => {
    const c = await category();
    for (const fields of [{ type: "NUMBER", variantable: true }, { type: "BOOLEAN", variantable: true }]) {
      await send("post", `/${c.id}/attributes`, { reason, expectedVersion: await version(c.id), name: "Invalid", slug: `bad-${randomUUID().slice(0, 8)}`, ...fields }).expect(400);
    }
    const scalar = await attribute(c.id, { type: "NUMBER", unit: "kg", filterable: true });
    expectCode(await schemaMutation("post", c.id, `/${scalar.id}/options`, { label: "Not allowed", value: "x" }, 409), "ATTRIBUTE_NOT_SELECTABLE");
    await schemaMutation("patch", c.id, `/${scalar.id}`, { type: "TEXT", filterable: false });
    const choice = await attribute(c.id, { type: "SELECT" }); const opt = await option(c.id, choice.id);
    expectCode(await schemaMutation("patch", c.id, `/${choice.id}`, { type: "TEXT" }, 409), "ATTRIBUTE_OPTIONS_EXIST");
    await schemaMutation("patch", c.id, `/${choice.id}/options/${opt.id}`, { value: "changed" }, 400);
    await schemaMutation("patch", c.id, `/${choice.id}/options/${opt.id}`, { label: "Нова назва", sortOrder: 4 });
    assert.equal((await db.categoryAttributeOption.findUniqueOrThrow({ where: { id: opt.id } })).value, opt.value);
  });

  test("first use permanently locks type even after its last Product value is removed", async () => {
    const c = await category(); const a = await attribute(c.id, { type: "NUMBER" }); const p = await product(c.id);
    const value = await db.productAttributeValue.create({ data: { productId: p.id, attributeId: a.id, numberValue: "123.45" } });
    const used = await db.categoryAttribute.findUniqueOrThrow({ where: { id: a.id } }); assert.ok(used.firstUsedAt);
    await db.productAttributeValue.delete({ where: { id: value.id } });
    expectCode(await schemaMutation("patch", c.id, `/${a.id}`, { type: "TEXT" }, 409), "ATTRIBUTE_TYPE_LOCKED");
    await assert.rejects(db.categoryAttribute.update({ where: { id: a.id }, data: { type: "TEXT" } }));
    await assert.rejects(db.categoryAttribute.update({ where: { id: a.id }, data: { firstUsedAt: null } }));
    await schemaMutation("patch", c.id, `/${a.id}`, { name: "Маса", unit: "kg", displayOrder: 2 });
    expectCode(await schemaMutation("delete", c.id, `/${a.id}`, {}, 409), "ATTRIBUTE_IN_USE");
  });

  test("deactivated used options and attributes preserve values while disappearing from new public choices", async () => {
    const c = await category(); const a = await attribute(c.id, { type: "SELECT" }); const opt = await option(c.id, a.id); const p = await product(c.id);
    const stored = await db.$transaction(async tx => {
      const value = await tx.productAttributeValue.create({ data: { productId: p.id, attributeId: a.id } });
      await tx.productAttributeOptionSelection.create({ data: { productAttributeValueId: value.id, optionId: opt.id } });
      return value;
    });
    expectCode(await schemaMutation("delete", c.id, `/${a.id}/options/${opt.id}`, {}, 409), "OPTION_IN_USE");
    await schemaMutation("post", c.id, `/${a.id}/options/${opt.id}/deactivate`);
    assert.deepEqual((await get(`/categories/${c.id}/schema`).expect(200)).body.data.attributes[0].options, []);
    assert.ok(await db.productAttributeOptionSelection.findUnique({ where: { productAttributeValueId_optionId: { productAttributeValueId: stored.id, optionId: opt.id } } }));
    await schemaMutation("post", c.id, `/${a.id}/deactivate`);
    assert.deepEqual((await get(`/categories/${c.id}/schema`).expect(200)).body.data.attributes, []);
    const details = await get(`/admin/categories/${c.id}/attributes`, admin).expect(200);
    assert.equal(details.body.data.attributes[0].status, "INACTIVE");
    assert.equal(details.body.data.attributes[0].options[0].isActive, false);
  });

  test("new required fields cannot invalidate already active Products", async () => {
    const c = await category(); const a = await attribute(c.id); await product(c.id, "ACTIVE");
    expectCode(await send("post", `/${c.id}/attributes`, { expectedVersion: await version(c.id), reason, name: "Required", slug: "required", type: "TEXT", required: true }).expect(409), "SCHEMA_REQUIRES_MIGRATION");
    expectCode(await schemaMutation("patch", c.id, `/${a.id}`, { required: true }, 409), "SCHEMA_REQUIRES_MIGRATION");
    assert.equal((await db.categoryAttribute.findUniqueOrThrow({ where: { id: a.id } })).required, false);
  });

  test("category versions also protect edits to its attributes and options", async () => {
    const c = await category(); const a = await attribute(c.id, { type: "SELECT" });
    const stale = await version(c.id); await option(c.id, a.id);
    expectCode(await send("patch", `/${c.id}/attributes/${a.id}`, { expectedVersion: stale, reason, name: "Stale edit" }).expect(409), "VERSION_CONFLICT");
    expectCode(await patchCategory(c.id, { expectedVersion: stale, name: "Stale category" }, 409), "VERSION_CONFLICT");
    assert.equal((await db.categoryAttribute.findUniqueOrThrow({ where: { id: a.id } })).name, "Характеристика");
  });

  test("status replay retains its original response and cannot overwrite a later active state", async () => {
    const c = await category(); const key = randomUUID(); const body = { expectedVersion: c.version, reason };
    const first = await send("post", `/${c.id}/deactivate`, body, admin, key).expect(200);
    await statusCategory(c.id, "activate");
    assert.deepEqual((await send("post", `/${c.id}/deactivate`, body, admin, key).expect(200)).body, first.body);
    assert.equal((await db.category.findUniqueOrThrow({ where: { id: c.id } })).status, "ACTIVE");
    assert.equal(await db.adminAuditLog.count({ where: { entityId: c.id, action: "CATEGORY_DEACTIVATE" } }), 1);
    expectCode(await send("post", `/${c.id}/deactivate`, { ...body, reason: "Different" }, admin, key).expect(409), "IDEMPOTENCY_CONFLICT");
  });

  test("a real audit insert failure rolls back a subtree change and its idempotency result", async () => {
    const c = await category(); const child = await category({ parentId: c.id }); const currentVersion = await version(c.id), key = randomUUID();
    const fault = `category_fault_${randomUUID().replaceAll("-", "")}`;
    await db.$executeRawUnsafe(`CREATE FUNCTION "${fault}"() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW."entityId" = '${c.id}'::uuid THEN RAISE EXCEPTION 'isolated audit failure' USING ERRCODE='23514'; END IF; RETURN NEW; END $$`);
    try {
      await db.$executeRawUnsafe(`CREATE TRIGGER "${fault}" BEFORE INSERT ON "AdminAuditLog" FOR EACH ROW EXECUTE FUNCTION "${fault}"()`);
      await send("post", `/${c.id}/deactivate`, { expectedVersion: currentVersion, reason }, admin, key).expect(500);
      assert.equal(await version(c.id), currentVersion);
      assert.equal((await db.category.findUniqueOrThrow({ where: { id: child.id } })).status, "ACTIVE");
      assert.equal(await db.adminAuditLog.count({ where: { entityId: c.id, action: "CATEGORY_DEACTIVATE" } }), 0);
      const claim = await db.idempotencyRecord.findFirstOrThrow({ where: { actorUserId: admin.id, key } });
      assert.equal(claim.status, "PROCESSING"); assert.equal(claim.responseStatus, null);
    } finally {
      await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS "${fault}" ON "AdminAuditLog"`);
      await db.$executeRawUnsafe(`DROP FUNCTION "${fault}"()`);
    }
  });

  test("depth limits include descendants when moving a branch", async () => {
    const top = await category(); let deepest = top;
    for (let depth = 2; depth <= 16; depth++) deepest = await category({ parentId: deepest.id, slug: `level-${depth}` });
    expectCode(await send("post", "", { reason, name: "Too deep", slug: "level-17", parentId: deepest.id }).expect(409), "CATEGORY_DEPTH_EXCEEDED");
    const branch = await category(); const child = await category({ parentId: branch.id });
    const parentOfDeepest = (await db.category.findUniqueOrThrow({ where: { id: deepest.id } })).parentId!;
    expectCode(await patchCategory(branch.id, { parentId: parentOfDeepest }, 409), "CATEGORY_DEPTH_EXCEEDED");
    assert.equal((await db.category.findUniqueOrThrow({ where: { id: child.id } })).path, child.path);
  });

  test("concurrent first uses serialize without losing the permanent type marker", async () => {
    const c = await category(); const a = await attribute(c.id, { type: "NUMBER" });
    const first = await product(c.id), second = await product(c.id);
    const rows = await Promise.all([
      db.productAttributeValue.create({ data: { productId: first.id, attributeId: a.id, numberValue: "12" } }),
      db.productAttributeValue.create({ data: { productId: second.id, attributeId: a.id, numberValue: "24" } }),
    ]);
    assert.equal(rows.length, 2);
    const firstUsedAt = (await db.categoryAttribute.findUniqueOrThrow({ where: { id: a.id } })).firstUsedAt;
    assert.ok(firstUsedAt);
    await db.productAttributeValue.update({ where: { id: rows[0].id }, data: { numberValue: "30" } });
    assert.deepEqual((await db.categoryAttribute.findUniqueOrThrow({ where: { id: a.id } })).firstUsedAt, firstUsedAt);
  });

  test("a simultaneous type rewrite and first value cannot both commit incompatible data", async () => {
    const c = await category(); const a = await attribute(c.id, { type: "NUMBER" }); const p = await product(c.id);
    const race = await Promise.allSettled([
      db.categoryAttribute.update({ where: { id: a.id }, data: { type: "TEXT" } }),
      db.productAttributeValue.create({ data: { productId: p.id, attributeId: a.id, numberValue: "10" } }),
    ]);
    assert.equal(race.filter(item => item.status === "fulfilled").length, 1);
    const definition = await db.categoryAttribute.findUniqueOrThrow({ where: { id: a.id } });
    const value = await db.productAttributeValue.findUnique({ where: { productId_attributeId: { productId: p.id, attributeId: a.id } } });
    if (value) { assert.equal(definition.type, "NUMBER"); assert.ok(definition.firstUsedAt); }
    else { assert.equal(definition.type, "TEXT"); assert.equal(definition.firstUsedAt, null); }
  });

  test("write transaction rechecks admin privileges changed after HTTP middleware", async () => {
    const c = await category(); const temporary = await actor("ADMIN"), key = randomUUID();
    let inFlight: Promise<Response> | undefined;
    await db.$transaction(async tx => {
      await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${temporary.id}::uuid FOR NO KEY UPDATE`;
      inFlight = send("patch", `/${c.id}`, { expectedVersion: c.version, reason, name: "Forbidden later" }, temporary, key).then(response => response);
      const deadline = Date.now() + 3000;
      while (!await db.idempotencyRecord.findFirst({ where: { actorUserId: temporary.id, key } })) {
        assert.ok(Date.now() < deadline, "category write must acquire a claim after middleware");
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      await tx.user.update({ where: { id: temporary.id }, data: { role: "USER" } });
    }, { timeout: 5000 });
    const response = await inFlight!; assert.equal(response.status, 403); expectCode(response, "FORBIDDEN");
    assert.equal((await db.category.findUniqueOrThrow({ where: { id: c.id } })).name, c.name);
  });
});
