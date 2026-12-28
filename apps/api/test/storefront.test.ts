import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import request from "supertest";
import type { StoreDesign } from "@marketplace/shared";

const testDatabase = process.env.DATABASE_TEST_URL;
if (testDatabase) assert.match(new URL(testDatabase).pathname, /(?:^|[_/-])test(?:ing)?(?:$|[_-])/i, "Storefront fixtures require an isolated test database");
process.env.DATABASE_URL = testDatabase ?? "postgresql://test:test@127.0.0.1:1/storefront_test";
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "storefront-integration-only-secret-".repeat(4);
process.env.APP_ORIGIN = "http://localhost:8088";
process.env.LOG_LEVEL = "silent";
const { createApp } = await import("../src/app.js");
const { db } = await import("../src/db.js");
const { signAccess } = await import("../src/auth/crypto.js");
const { createCollectionInput, documentInput, saveInput, sectionsInput } = await import("../src/storefront/validation.js");
const app = createApp({ credentialLimit: 1000, mailer: async () => {} });
const prefix = `storefront-${randomUUID().slice(0, 8)}`;
const baseGlobal = { displayName: "Крамниця", shortDescription: "Товари для дому", logoMediaId: null,
  primaryColor: "#123456", secondaryColor: "#FAFAFA", font: "SYSTEM", buttonStyle: "ROUNDED",
  header: { showSearch: true, menu: [{ label: "Головна", target: { type: "STORE_PAGE", page: "HOME" } }, { label: "Каталог", target: { type: "STORE_PAGE", page: "CATALOG" } }] },
  announcement: { enabled: false, text: "", target: null }, footer: { text: "Наш магазин" } };
const textSection = (position = 0) => ({ id: randomUUID(), type: "TEXT_BLOCK", position, isVisible: true, config: { title: "Про нас", body: "Перший абзац.\n\nДругий абзац.\tТабуляція.", align: "LEFT" } });

describe("Storefront typed document boundaries", () => {
  test("preserves paragraphs, normalizes colors and dense optional positions", () => {
    const section = textSection(); const { position: _, ...withoutPosition } = section;
    const result = documentInput.parse({ configVersion: 1, template: "CLASSIC", globalConfig: { ...baseGlobal, primaryColor: "#abcdef" }, sections: [withoutPosition] });
    assert.equal(result.globalConfig.primaryColor, "#ABCDEF"); assert.equal(result.sections[0]!.position, 0);
    assert.equal(result.sections[0]!.type, "TEXT_BLOCK"); assert.deepEqual(result.sections[0]!.config, section.config);
  });
  test("rejects unknown nested fields, malformed target, unsupported versions and control text", () => {
    const good = { expectedRevision: 1, configVersion: 1, template: "CLASSIC", globalConfig: baseGlobal, sections: [textSection()] };
    for (const changed of [
      { ...good, storeId: randomUUID() }, { ...good, configVersion: 2 }, { ...good, template: "CUSTOM" },
      { ...good, globalConfig: { ...baseGlobal, css: "body{}" } },
      { ...good, globalConfig: { ...baseGlobal, footer: { text: "<iframe>unsafe</iframe>" } } },
      { ...good, globalConfig: { ...baseGlobal, announcement: { enabled: true, text: "Sale", target: { type: "URL", href: "https://example.invalid" } } } },
      { ...good, sections: [{ ...textSection(), config: { title: "", body: "bad\u0000text", align: "LEFT" } }] },
    ]) assert.equal(saveInput.safeParse(changed).success, false);
  });
  test("rejects duplicate sections, sparse order, missing mandatory menu and byte overflow", () => {
    const section = textSection();
    assert.equal(sectionsInput.safeParse([section, { ...section, position: 1 }]).success, false);
    assert.equal(sectionsInput.safeParse([textSection(1)]).success, false);
    assert.equal(documentInput.safeParse({ configVersion: 1, template: "MODERN", globalConfig: { ...baseGlobal, header: { showSearch: true, menu: [] } }, sections: [] }).success, false);
    assert.equal(sectionsInput.safeParse([{ ...section, config: { ...section.config, body: "ї".repeat(5000) } }]).success, false);
    assert.equal(createCollectionInput.safeParse({ name: "Name", slug: "abc", description: null, imageMediaId: null, status: "ACTIVE" }).success, false);
  });
});

type Actor = { id: string; bearer: string; storeId: string; slug: string };
let owner: Actor, other: Actor, collectionId: string, draft: StoreDesign;
async function actor(suffix: string, identity?: { name: string; shortDescription: string }): Promise<Actor> {
  const user = await db.user.create({ data: { email: `${prefix}-${suffix}@example.invalid`, firstName: "Storefront", lastName: "Fixture", passwordHash: "unused-fixture" } });
  const session = await db.authSession.create({ data: { userId: user.id, refreshTokenHash: randomUUID().replaceAll("-", "") + randomUUID().replaceAll("-", ""), expiresAt: new Date(Date.now() + 3600000) } });
  const store = await db.store.create({ data: { ownerId: user.id, name: identity?.name ?? `Storefront ${suffix}`,
    shortDescription: identity?.shortDescription ?? "Storefront isolated HTTP fixture", slug: `${prefix}-${suffix}`, status: "ACTIVE" } });
  return { id: user.id, bearer: `Bearer ${await signAccess(user.id, session.id)}`, storeId: store.id, slug: store.slug };
}
function read(path: string, who = owner) { return request(app).get(`/api/v1${path}`).set("Authorization", who.bearer); }
function write(method: "post" | "patch" | "put", path: string, body: object, who = owner, key = randomUUID()) {
  return request(app)[method](`/api/v1${path}`).set("Authorization", who.bearer).set("Origin", process.env.APP_ORIGIN!).set("Idempotency-Key", key).send(body);
}
function documentBody(row: StoreDesign) {
  return { expectedRevision: row.revision, configVersion: row.configVersion, template: row.template, globalConfig: row.globalConfig, sections: row.sections };
}

describe("Storefront ordinary collection and builder HTTP lifecycle", { skip: !testDatabase, concurrency: false }, () => {
  before(async () => { owner = await actor("owner"); other = await actor("other"); });
  test("approved legacy store text produces safe private defaults without changing store identity", async () => {
    const cases = [
      { suffix: "legacy-markup", name: "<b>Shop</b>\u0007", shortDescription: "<p>Корисні \u000bтовари</p>", expectedName: "Shop", expectedDescription: "Корисні товари" },
      { suffix: "legacy-empty", name: "<script>ignored()</script>\u0007", shortDescription: "<b>\u000b</b>", expectedName: "Мій магазин", expectedDescription: "Вітаємо у нашому магазині." },
    ];
    for (const item of cases) {
      const legacy = await actor(item.suffix, { name: item.name, shortDescription: item.shortDescription });
      const identityBefore = await db.store.findUniqueOrThrow({ where: { id: legacy.storeId }, select: { name: true, slug: true, shortDescription: true, status: true, version: true, updatedAt: true } });
      const response = await write("post", "/seller/store/designs/draft", { expectedPublishedDesignId: null }, legacy).expect(201);
      const created = response.body.data as StoreDesign;
      assert.equal(created.status, "DRAFT"); assert.equal(created.globalConfig.displayName, item.expectedName);
      assert.equal(created.globalConfig.shortDescription, item.expectedDescription); assert.equal(created.globalConfig.footer.text, item.expectedName);
      const hero = created.sections.find(section => section.type === "HERO");
      assert.equal(hero?.config.title, item.expectedName); assert.equal(hero?.config.subtitle, item.expectedDescription);
      assert.ok(documentInput.safeParse({ configVersion: created.configVersion, template: created.template, globalConfig: created.globalConfig, sections: created.sections }).success);
      assert.deepEqual(await db.store.findUniqueOrThrow({ where: { id: legacy.storeId }, select: { name: true, slug: true, shortDescription: true, status: true, version: true, updatedAt: true } }), identityBefore);
      await request(app).get(`/api/v1/stores/${legacy.slug}`).expect(404);
    }
  });
  test("active catalog exists before custom home publication; no draft fallback", async () => {
    await request(app).get(`/api/v1/stores/${owner.slug}`).expect(404);
    const catalog = await request(app).get(`/api/v1/stores/${owner.slug}/products`).expect(200);
    assert.equal(catalog.body.data.context.store.id, owner.storeId); assert.equal(catalog.headers["cache-control"], "no-store");
    await request(app).get(`/api/v1/stores/${owner.slug}/products?storeId=${other.storeId}`).expect(400);
  });
  test("collection creation is private, versioned, normalized and idempotent", async () => {
    const key = randomUUID(), body = { name: "Перша добірка", slug: "  FIRST-COLLECTION  ", description: null, imageMediaId: null };
    const created = await write("post", "/seller/collections", body, owner, key).expect(201);
    collectionId = created.body.data.id;
    assert.equal(created.body.data.slug, "first-collection"); assert.equal(created.body.data.status, "INACTIVE"); assert.equal(created.body.data.version, 1);
    assert.deepEqual(created.body.data.productIds, []); assert.deepEqual(created.body.data.warnings, []);
    assert.deepEqual((await write("post", "/seller/collections", body, owner, key).expect(201)).body, created.body);
    await write("post", "/seller/collections", { ...body, name: "Different" }, owner, key).expect(409);
    assert.equal((await write("post", "/seller/collections", body).expect(409)).body.error.code, "COLLECTION_SLUG_EXISTS");
    await write("post", "/seller/collections", body, other).expect(201);
  });
  test("collection metadata/member/status changes increment exactly once and reject stale state", async () => {
    const patched = await write("patch", `/seller/collections/${collectionId}`, { expectedVersion: 1, description: "Перший рядок.\nДругий рядок." }).expect(200);
    assert.equal(patched.body.data.version, 2);
    await write("patch", `/seller/collections/${collectionId}`, { expectedVersion: 1, name: "Stale" }).expect(409);
    const ordered = await write("put", `/seller/collections/${collectionId}/products`, { expectedVersion: 2, productIds: [] }).expect(200);
    assert.equal(ordered.body.data.version, 3);
    const active = await write("post", `/seller/collections/${collectionId}/activate`, { expectedVersion: 3 }).expect(200);
    assert.equal(active.body.data.version, 4); assert.equal(active.body.data.visibleProductCount, 0);
    await write("post", `/seller/collections/${collectionId}/activate`, { expectedVersion: 4 }).expect(409);
    const listed = await read("/seller/collections?q=Перша&page=1&pageSize=1").expect(200);
    assert.equal(listed.body.data.pagination.total, 1); assert.equal("productIds" in listed.body.data.items[0], false);
    const publicList = await request(app).get(`/api/v1/stores/${owner.slug}/collections`).expect(200);
    assert.equal(publicList.body.data.pagination.total, 0);
    await write("post", `/seller/collections/${collectionId}/deactivate`, { expectedVersion: 4 }).expect(200);
  });
  test("collection reads and writes require owner identity and active store", async () => {
    await request(app).get("/api/v1/seller/collections").expect(401);
    await read(`/seller/collections/${collectionId}`, other).expect(404);
    await write("patch", `/seller/collections/${collectionId}`, { expectedVersion: 5, name: "foreign" }, other).expect(404);
    await db.store.update({ where: { id: other.storeId }, data: { status: "BLOCKED" } });
    await read("/seller/collections", other).expect(403);
    await db.store.update({ where: { id: other.storeId }, data: { status: "ACTIVE" } });
  });
  test("draft create, atomic save, section reorder and preview return exact document shapes", async () => {
    draft = (await write("post", "/seller/store/designs/draft", { expectedPublishedDesignId: null }).expect(201)).body.data;
    assert.equal(draft.revision, 1); assert.equal(draft.configVersion, 1); assert.equal(draft.status, "DRAFT");
    await request(app).get(`/api/v1/stores/${owner.slug}`).expect(404);
    await write("post", "/seller/store/designs/draft", { expectedPublishedDesignId: null }).expect(409);
    const sections = [...draft.sections, { ...textSection(2), type: "TEXT_BLOCK" as const, config: { title: "Про нас", body: "Перший рядок.\n\nДругий рядок.", align: "LEFT" as const } }];
    draft = (await write("patch", `/seller/store/designs/${draft.id}`, { ...documentBody(draft), sections }).expect(200)).body.data;
    assert.equal(draft.revision, 2);
    const moved = [...draft.sections].reverse().map((section, position) => ({ ...section, position }));
    draft = (await write("put", `/seller/store/designs/${draft.id}/sections`, { expectedRevision: 2, configVersion: 1, sections: moved }).expect(200)).body.data;
    assert.equal(draft.revision, 3); assert.equal(draft.sections[0]!.type, "TEXT_BLOCK");
    const preview = await read(`/seller/store/designs/${draft.id}/preview`).expect(200);
    assert.ok(Array.isArray(preview.body.data.warnings)); assert.equal(preview.body.data.design.id, draft.id);
    assert.equal(preview.body.data.sections.some((section: { type: string }) => section.type === "NEW_PRODUCTS"), false);
    assert.equal("logoMediaId" in preview.body.data.design.globalConfig, false);
    assert.equal((await read(`/seller/store/designs/${draft.id}`).expect(200)).body.data.sections[0].config.body, "Перший рядок.\n\nДругий рядок.");
  });
  test("malformed last section rolls back the whole save and stale revision keeps saved data", async () => {
    await write("patch", `/seller/store/designs/${draft.id}`, { ...documentBody(draft), sections: [...draft.sections, { ...textSection(3), type: "UNKNOWN" }] }).expect(400);
    const actual = (await read(`/seller/store/designs/${draft.id}`).expect(200)).body.data;
    assert.equal(actual.revision, draft.revision); assert.deepEqual(actual.sections, draft.sections);
    await write("patch", `/seller/store/designs/${draft.id}`, { ...documentBody(draft), expectedRevision: 1 }).expect(409);
    await read(`/seller/store/designs/${draft.id}`, other).expect(404);
    await read(`/seller/store/designs/${draft.id}/preview`, other).expect(404);
  });
  test("publish and explicit clone preserve immutable history while allocating new section IDs", async () => {
    const published = await write("post", `/seller/store/designs/${draft.id}/publish`, { expectedRevision: draft.revision, configVersion: 1, expectedPublishedDesignId: null }).expect(200);
    assert.equal(published.body.data.published.id, draft.id);
    const home = await request(app).get(`/api/v1/stores/${owner.slug}`).expect(200);
    assert.equal(home.body.data.design.id, draft.id); assert.equal("warnings" in home.body.data, false);
    assert.equal(home.body.data.store.rating, null); assert.equal(home.body.data.store.reviewCount, 0);
    await read(`/seller/store/designs/${draft.id}/preview`).expect(409);
    const clone = (await write("post", "/seller/store/designs/draft", { expectedPublishedDesignId: draft.id }).expect(201)).body.data as StoreDesign;
    assert.equal(clone.versionNumber, draft.versionNumber + 1); assert.equal(clone.revision, 1);
    assert.deepEqual(clone.sections.map(section => section.config), draft.sections.map(section => section.config));
    assert.ok(clone.sections.every(section => !draft.sections.some(original => original.id === section.id)));
    const listing = (await read("/seller/store/designs").expect(200)).body.data;
    assert.equal(listing.draft.id, clone.id); assert.equal(listing.activePublished.id, draft.id); assert.equal(listing.history.length, 1);
    const changed = { ...documentBody(clone), template: "MODERN" };
    await write("patch", `/seller/store/designs/${clone.id}`, changed).expect(200);
    assert.equal((await request(app).get(`/api/v1/stores/${owner.slug}`).expect(200)).body.data.design.template, "CLASSIC");
  });
});
after(async () => { await db.$disconnect(); });
