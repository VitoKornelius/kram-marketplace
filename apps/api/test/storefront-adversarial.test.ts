import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, describe, test } from "node:test";
import sharp from "sharp";
import request, { type Response } from "supertest";
import type { SellerCollection, StoreDesign, StoreGlobalConfig, StoreSectionDraft, StoreTemplate, Storefront } from "@marketplace/shared";
import type { CatalogCard, CatalogResult } from "../src/catalog/types.js";
import type { Prisma } from "../src/generated/prisma/client.js";
import { deactivateFixtureCategories } from "./helpers/fixture-cleanup.js";

// Independent contract tests. Fixtures and assertions do not use storefront
// parsers, reference collectors, serializers, visibility or pricing helpers.
const testDatabase = process.env.DATABASE_TEST_URL;
if (testDatabase) assert.match(new URL(testDatabase).pathname, /(?:^|[_/-])test(?:ing)?(?:$|[_-])/i,
  "Storefront adversarial fixtures require an explicitly isolated test database");
const uploadDirectory = await mkdtemp(join(tmpdir(), "marketplace-storefront-adversarial-"));
process.env.DATABASE_URL = testDatabase ?? "postgresql://test:test@127.0.0.1:1/storefront_adversarial_test";
process.env.UPLOAD_DIR = uploadDirectory;
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "storefront-adversarial-test-only-secret-".repeat(4);
process.env.APP_ORIGIN = "http://localhost:8088";
process.env.LOG_LEVEL = "silent";
const { createApp } = await import("../src/app.js");
const { db } = await import("../src/db.js");
const { signAccess } = await import("../src/auth/crypto.js");
const app = createApp({ credentialLimit: 1000, mailer: async () => {} });
const origin = process.env.APP_ORIGIN;
const prefix = `sf-adv-${randomUUID().slice(0, 8)}`;
const actorIds: string[] = [], categoryIds: string[] = [];
type Actor = { id: string; bearer: string };
type Fixture = Awaited<ReturnType<typeof fixture>>;
type Document = Pick<StoreDesign, "configVersion" | "template" | "globalConfig" | "sections">;
type ProductSeed = Partial<Pick<Prisma.ProductUncheckedCreateInput,
  "name" | "priceMinor" | "salePriceMinor" | "stockQuantity" | "publishedAt" | "publicationStatus">>;

async function actor(role: "USER" | "ADMIN" = "USER"): Promise<Actor> {
  const row = await db.user.create({ data: { email: `${prefix}-${randomUUID()}@example.invalid`, firstName: "Storefront",
    lastName: "Independent fixture", passwordHash: "unused-test-only-password", role } });
  actorIds.push(row.id);
  const session = await db.authSession.create({ data: { userId: row.id,
    refreshTokenHash: randomUUID().replaceAll("-", "") + randomUUID().replaceAll("-", ""), expiresAt: new Date(Date.now() + 3_600_000) } });
  return { id: row.id, bearer: `Bearer ${await signAccess(row.id, session.id)}` };
}
async function fixture() {
  const owner = await actor();
  const store = await db.store.create({ data: { ownerId: owner.id, name: "Independent storefront", slug: `${prefix}-${randomUUID()}`,
    shortDescription: "Authoritative store identity", status: "ACTIVE" } });
  const slug = `${prefix}-${randomUUID()}`;
  const parent = await db.category.create({ data: { name: "Independent ancestor", slug, path: slug } });
  const category = await db.category.create({ data: { name: "Independent leaf", parentId: parent.id, slug: "leaf", path: `${slug}/leaf` } });
  categoryIds.push(parent.id, category.id);
  return { owner, store, parent, category };
}
async function simple(f: Fixture, seed: ProductSeed = {}) {
  return db.$transaction(async tx => {
    const row = await tx.product.create({ data: { storeId: f.store.id, categoryId: f.category.id, name: "Independent storefront product",
      slug: `${prefix}-${randomUUID()}`, description: "Product fixture", priceMinor: 100000n, stockQuantity: 5,
      publicationStatus: "ACTIVE", publishedAt: new Date("2026-01-01T00:00:00Z"), ...seed } });
    await tx.skuRegistry.create({ data: { storeId: f.store.id, productId: row.id, sku: `SFADV-${row.id.toUpperCase()}` } });
    return row;
  });
}
async function variantProduct(f: Fixture) {
  return db.$transaction(async tx => {
    const product = await tx.product.create({ data: { storeId: f.store.id, categoryId: f.category.id, name: "Candidate variant fixture",
      slug: `${prefix}-${randomUUID()}`, description: "Product fixture", priceMinor: 100000n, salePriceMinor: 80000n,
      hasVariants: true, stockQuantity: null, publicationStatus: "ACTIVE", publishedAt: new Date("2020-01-01T00:00:00Z") } });
    const axis = await tx.productOption.create({ data: { productId: product.id, name: "Size", position: 0,
      values: { create: ["Regular", "Cheap absent", "Sale available"].map((label, position) => ({ label, value: `value-${position}`, position })) } },
      include: { values: { orderBy: { position: "asc" } } } });
    const variants = [];
    const offers = [{ stock: 4, regular: 120000n, sale: null }, { stock: 0, regular: null, sale: 70000n }, { stock: 5, regular: null, sale: 90000n }];
    for (const [index, offer] of offers.entries()) {
      const valueId = axis.values[index]!.id;
      const row = await tx.productVariant.create({ data: { productId: product.id, storeId: f.store.id, combinationKey: valueId,
        stockQuantity: offer.stock, priceOverrideMinor: offer.regular, salePriceOverrideMinor: offer.sale,
        optionValues: { create: { productOptionId: axis.id, optionValueId: valueId } } } });
      await tx.skuRegistry.create({ data: { storeId: f.store.id, variantId: row.id, sku: `SFADV-${row.id.toUpperCase()}` } });
      variants.push(row);
    }
    return { product, variants };
  });
}
function send(method: "post" | "patch" | "put", path: string, as: Actor | null, body: object, key = randomUUID()) {
  const req = request(app)[method](`/api/v1${path}`).set("Origin", origin).set("Idempotency-Key", key);
  if (as) req.set("Authorization", as.bearer);
  return req.send(body);
}
function get(path: string, as?: Actor) {
  const req = request(app).get(`/api/v1${path}`);
  return as ? req.set("Authorization", as.bearer) : req;
}
function code(response: Response, expected: string) {
  assert.equal(response.body.error.code, expected); assert.ok(response.body.error.requestId);
}
function document(design: StoreDesign): Document {
  return structuredClone({ configVersion: design.configVersion, template: design.template, globalConfig: design.globalConfig, sections: design.sections });
}
function textSection(body = "Paragraph one.\n\nParagraph two.\tNormal tab."): StoreSectionDraft {
  return { id: randomUUID(), type: "TEXT_BLOCK", position: 0, isVisible: true, config: { title: "Text", body, align: "LEFT" } };
}
async function draft(f: Fixture, expectedPublishedDesignId: string | null = null): Promise<StoreDesign> {
  return (await send("post", "/seller/store/designs/draft", f.owner, { expectedPublishedDesignId }).expect(201)).body.data;
}
async function save(f: Fixture, design: StoreDesign, content: Document): Promise<StoreDesign> {
  return (await send("patch", `/seller/store/designs/${design.id}`, f.owner,
    { expectedRevision: design.revision, ...content }).expect(200)).body.data;
}
function publish(f: Fixture, design: StoreDesign, expectedPublishedDesignId: string | null = null, key = randomUUID()) {
  return send("post", `/seller/store/designs/${design.id}/publish`, f.owner,
    { expectedRevision: design.revision, expectedPublishedDesignId, configVersion: 1 }, key);
}
async function publicHome(f: Fixture): Promise<Storefront<CatalogCard>> {
  const response = await get(`/stores/${f.store.slug}`).expect(200);
  assert.equal(response.headers["cache-control"], "no-store");
  return response.body.data;
}
async function collection(f: Fixture, productIds: string[] = [], imageMediaId: string | null = null): Promise<SellerCollection> {
  let row: SellerCollection = (await send("post", "/seller/collections", f.owner,
    { name: "Independent collection", slug: `${prefix}-${randomUUID()}`, description: "Live collection", imageMediaId }).expect(201)).body.data;
  assert.equal(row.status, "INACTIVE"); assert.equal(row.version, 1);
  if (productIds.length) row = (await send("put", `/seller/collections/${row.id}/products`, f.owner,
    { expectedVersion: row.version, productIds }).expect(200)).body.data;
  return (await send("post", `/seller/collections/${row.id}/activate`, f.owner, { expectedVersion: row.version }).expect(200)).body.data;
}
async function media(f: Fixture, color = "#285ba7"): Promise<string> {
  const bytes = await sharp({ create: { width: 12, height: 8, channels: 3, background: color } }).png().toBuffer();
  const response = await request(app).post("/api/v1/seller/store/uploads").set("Authorization", f.owner.bearer)
    .set("Origin", origin).set("Idempotency-Key", randomUUID()).set("Content-Type", "image/png").send(bytes).expect(201);
  return response.body.data.upload.id;
}
function allSections(productId: string, collectionId: string, mediaId: string): StoreSectionDraft[] {
  const image = { mediaId, altText: "Independent verified image" };
  const button = { label: "Open item", target: { type: "PRODUCT" as const, id: productId } };
  const rows: StoreSectionDraft[] = [
    { id: randomUUID(), type: "HERO", position: 0, isVisible: true, config: { title: "Hero", subtitle: "Intro", image, button, align: "CENTER", size: "LARGE", overlay: true } },
    { id: randomUUID(), type: "COLLECTION_LIST", position: 1, isVisible: true, config: { title: "Collections", collectionIds: [collectionId], itemsPerRow: 3 } },
    { id: randomUUID(), type: "FEATURED_PRODUCTS", position: 2, isVisible: true, config: { title: "Featured", source: { type: "MANUAL", productIds: [productId] }, limit: 4, itemsPerRow: 2, showAll: true } },
    { id: randomUUID(), type: "NEW_PRODUCTS", position: 3, isVisible: true, config: { title: "New", limit: 4, itemsPerRow: 4, showAll: true } },
    { id: randomUUID(), type: "PROMO_BANNER", position: 4, isVisible: true, config: { title: "Promotion", subtitle: "No invented discount", image, button, align: "RIGHT" } },
    { id: randomUUID(), type: "IMAGE_WITH_TEXT", position: 5, isVisible: true, config: { title: "About", body: "A paragraph.\n\nAnother paragraph.", image, imageSide: "RIGHT", button: null } },
    { id: randomUUID(), type: "STORE_REVIEWS", position: 6, isVisible: true, config: { title: "Reviews", limit: 6, showAll: true } },
    { ...textSection(), position: 7 },
  ];
  return rows;
}
async function invariant(f: Fixture, activeId: string, draftId?: string) {
  assert.equal((await db.store.findUniqueOrThrow({ where: { id: f.store.id } })).activePublishedDesignId, activeId);
  const rows = await db.storeDesignVersion.findMany({ where: { storeId: f.store.id }, select: { id: true, status: true } });
  assert.deepEqual(rows.filter(row => row.status === "PUBLISHED").map(row => row.id), [activeId]);
  assert.deepEqual(rows.filter(row => row.status === "DRAFT").map(row => row.id), draftId ? [draftId] : []);
}
async function waitForClaim(actorId: string, key: string) {
  const deadline = Date.now() + 5000;
  while (!await db.idempotencyRecord.findFirst({ where: { actorUserId: actorId, key } })) {
    assert.ok(Date.now() < deadline, "HTTP request must pass authentication and acquire its claim while the row is locked");
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}
async function noSuccessfulClaim(actorId: string, key: string) {
  assert.equal(await db.idempotencyRecord.count({ where: { actorUserId: actorId, key, status: "SUCCEEDED" } }), 0);
}
async function rejectSql(sql: string, ...parameters: unknown[]) {
  // Require a real PostgreSQL constraint failure, not any JavaScript rejection.
  await assert.rejects(db.$executeRawUnsafe(sql, ...parameters), (error: unknown) => {
    const seen = new Set<object>();
    const containsConstraintCode = (value: unknown): boolean => {
      if (!value || typeof value !== "object" || seen.has(value)) return false;
      seen.add(value);
      const fields = value as Record<string, unknown>;
      if (["code", "originalCode", "sqlState"].some(field => ["23514", "23503", "23505"].includes(String(fields[field])))) return true;
      return Object.getOwnPropertyNames(value).some(field => containsConstraintCode(fields[field]));
    };
    return containsConstraintCode(error);
  });
}

after(async () => {
  try {
    if (testDatabase && actorIds.length) {
      await db.authSession.updateMany({ where: { userId: { in: actorIds } }, data: { revokedAt: new Date() } });
      await db.user.updateMany({ where: { id: { in: actorIds } }, data: { status: "BLOCKED", blockedAt: new Date(), blockedReason: "Completed isolated storefront fixtures" } });
      await deactivateFixtureCategories(db, categoryIds);
    }
  } finally {
    await db.$disconnect();
    assert.equal(dirname(resolve(uploadDirectory)), resolve(tmpdir()));
    assert.match(uploadDirectory, /marketplace-storefront-adversarial-[^/\\]+$/);
    await rm(uploadDirectory, { recursive: true, force: true });
  }
});

describe("independent storefront adversarial contract", { skip: !testDatabase, concurrency: false }, () => {
  test("foreign targets, anonymous calls and blocked actors cannot read or mutate seller documents", async () => {
    const f = await fixture(), foreign = await fixture(), admin = await actor("ADMIN");
    const d = await draft(f), c = await collection(f);
    const mutations: ["post" | "patch" | "put", string, object][] = [
      ["patch", `/seller/collections/${c.id}`, { expectedVersion: c.version, name: "Attempted overwrite" }],
      ["put", `/seller/collections/${c.id}/products`, { expectedVersion: c.version, productIds: [] }],
      ["post", `/seller/collections/${c.id}/activate`, { expectedVersion: c.version }],
      ["post", `/seller/collections/${c.id}/deactivate`, { expectedVersion: c.version }],
      ["patch", `/seller/store/designs/${d.id}`, { expectedRevision: d.revision, ...document(d) }],
      ["put", `/seller/store/designs/${d.id}/sections`, { expectedRevision: d.revision, configVersion: 1, sections: d.sections }],
      ["post", `/seller/store/designs/${d.id}/publish`, { expectedRevision: d.revision, configVersion: 1, expectedPublishedDesignId: null }],
    ];
    const reads = [`/seller/collections/${c.id}`, `/seller/store/designs/${d.id}`, `/seller/store/designs/${d.id}/preview`];
    for (const path of reads) {
      await get(path).expect(401); await get(path, foreign.owner).expect(404); await get(path, admin).expect(404);
    }
    for (const [method, path, body] of mutations) {
      await send(method, path, null, body).expect(401); await send(method, path, foreign.owner, body).expect(404);
      await send(method, path, admin, body).expect(404);
    }
    await db.user.update({ where: { id: f.owner.id }, data: { status: "BLOCKED", blockedAt: new Date(), blockedReason: "Access fixture" } });
    for (const path of [...reads, "/seller/collections", "/seller/store/designs"]) await get(path, f.owner).expect(403);
    for (const [method, path, body] of mutations) await send(method, path, f.owner, body).expect(403);
    await send("post", "/seller/store/designs/draft", f.owner, { expectedPublishedDesignId: null }).expect(403);
    await send("post", "/seller/collections", f.owner, { name: "Denied", slug: "denied", description: null, imageMediaId: null }).expect(403);
    assert.equal((await db.storeDesignVersion.findUniqueOrThrow({ where: { id: d.id } })).revision, d.revision);
    assert.equal((await db.collection.findUniqueOrThrow({ where: { id: c.id } })).version, c.version);
  });

  test("hidden sections and a disabled announcement still reject every foreign JSON reference atomically", async () => {
    const f = await fixture(), foreign = await fixture();
    const d = await draft(f), foreignDraft = await draft(foreign), product = await simple(foreign);
    const c = await collection(foreign, [product.id]), asset = await media(foreign);
    const base = document(d);
    const cases: Document[] = [];
    const hidden = (section: StoreSectionDraft) => ({ ...base, sections: [{ ...section, isVisible: false, position: 0 }] });
    cases.push(hidden({ id: randomUUID(), type: "FEATURED_PRODUCTS", position: 0, isVisible: false,
      config: { title: "Hidden products", source: { type: "MANUAL", productIds: [product.id] }, limit: 1, itemsPerRow: 2, showAll: false } }));
    cases.push(hidden({ id: randomUUID(), type: "FEATURED_PRODUCTS", position: 0, isVisible: false,
      config: { title: "Hidden source", source: { type: "COLLECTION", collectionId: c.id }, limit: 1, itemsPerRow: 2, showAll: false } }));
    cases.push(hidden({ id: randomUUID(), type: "COLLECTION_LIST", position: 0, isVisible: false,
      config: { title: "Hidden collection", collectionIds: [c.id], itemsPerRow: 3 } }));
    for (const target of [{ type: "PRODUCT" as const, id: product.id }, { type: "COLLECTION" as const, id: c.id }]) {
      cases.push(hidden({ id: randomUUID(), type: "HERO", position: 0, isVisible: false,
        config: { title: "Hidden CTA", subtitle: "", image: null, button: { label: "Foreign", target }, align: "LEFT", size: "SMALL", overlay: false } }));
      cases.push({ ...base, globalConfig: { ...base.globalConfig, announcement: { enabled: false, text: "Disabled", target } } });
      cases.push({ ...base, globalConfig: { ...base.globalConfig,
        header: { ...base.globalConfig.header, menu: [...base.globalConfig.header.menu, { label: "Foreign", target }] } } });
    }
    cases.push(hidden({ id: randomUUID(), type: "IMAGE_WITH_TEXT", position: 0, isVisible: false,
      config: { title: "Hidden media", body: "Valid body", image: { mediaId: asset, altText: "Foreign asset" }, imageSide: "LEFT", button: null } }));
    cases.push({ ...base, globalConfig: { ...base.globalConfig, logoMediaId: asset } });
    cases.push({ ...base, sections: [{ ...textSection(), id: foreignDraft.sections[0]!.id }] });
    for (const content of cases) {
      await send("patch", `/seller/store/designs/${d.id}`, f.owner, { expectedRevision: d.revision, ...content }).expect(404);
      assert.deepEqual((await get(`/seller/store/designs/${d.id}`, f.owner).expect(200)).body.data, d);
      assert.equal(await db.storeDesignMedia.count({ where: { designVersionId: d.id } }), 0);
    }
  });

  for (const template of ["CLASSIC", "MODERN"] as StoreTemplate[]) {
    test(`${template} publishes all eight typed sections, redacts references, and isolates later draft edits`, async () => {
      const f = await fixture(), product = await simple(f), asset = await media(f);
      const c = await collection(f, [product.id]); let d = await draft(f);
      await get(`/stores/${f.store.slug}`).expect(404);
      await get(`/stores/${f.store.slug}/products`).expect(200);
      const hidden = { ...textSection("Hidden sentinel private content"), position: 8, isVisible: false };
      const globalConfig: StoreGlobalConfig = { ...d.globalConfig, displayName: "Presentation override", logoMediaId: asset,
        announcement: { enabled: true, text: "Collection announcement", target: { type: "COLLECTION", id: c.id } } };
      d = await save(f, d, { ...document(d), template, globalConfig, sections: [...allSections(product.id, c.id, asset), hidden] });
      await get(`/stores/${f.store.slug}`).expect(404);
      const preview = (await get(`/seller/store/designs/${d.id}/preview`, f.owner).expect(200)).body.data;
      assert.equal(preview.design.globalConfig.logo.url, `/api/v1/store-media/${asset}/private`);
      assert.ok(Array.isArray(preview.warnings));
      await publish(f, d).expect(200);
      const published = await publicHome(f);
      assert.equal(published.store.id, f.store.id); assert.equal(published.store.slug, f.store.slug);
      assert.equal(published.store.name, f.store.name); assert.equal(published.design.globalConfig.displayName, "Presentation override");
      assert.equal(published.design.template, template); assert.equal(published.sections.length, 8);
      assert.deepEqual(published.sections.map(section => section.type), allSections(product.id, c.id, asset).map(section => section.type));
      assert.deepEqual(published.sections.map(section => section.position), [0, 1, 2, 3, 4, 5, 6, 7]);
      assert.equal(published.design.globalConfig.logo?.url, `/api/v1/store-media/${asset}`);
      assert.equal(published.design.globalConfig.announcement.href, `/store/${f.store.slug}/collections/${c.slug}`);
      assert.equal(published.store.rating, null); assert.equal(published.store.reviewCount, 0);
      assert.deepEqual(published.sections.find(section => section.type === "STORE_REVIEWS")!.reviews, { rating: null, reviewCount: 0, items: [] });
      for (const section of published.sections) {
        assert.ok(Array.isArray(section.products)); assert.ok(Array.isArray(section.collections));
        assert.deepEqual(section.reviews, { rating: null, reviewCount: 0, items: [] });
      }
      assert.doesNotMatch(JSON.stringify(published), /logoMediaId|mediaId|collectionIds|productIds|"source"|"target"|Hidden sentinel|storageKey|ownerUserId/);
      const clone = await draft(f, d.id);
      assert.ok(clone.sections.every(section => !d.sections.some(old => old.id === section.id)), "clones must allocate new section IDs");
      const edited = await save(f, clone, { ...document(clone), template: template === "CLASSIC" ? "MODERN" : "CLASSIC",
        globalConfig: { ...clone.globalConfig, displayName: "Draft-only identity" },
        sections: [...clone.sections].reverse().map((section, position) => ({ ...section, position })) });
      assert.deepEqual(await publicHome(f), published);
      assert.equal(edited.sections.length, 9); assert.equal(edited.sections[0]!.isVisible, false);
      assert.equal(edited.globalConfig.logoMediaId, asset);
      // Historical section IDs cannot be adopted into the clone, even in a hidden row.
      const bad = document(edited); bad.sections[0]!.id = d.sections[0]!.id;
      await send("patch", `/seller/store/designs/${edited.id}`, f.owner, { expectedRevision: edited.revision, ...bad }).expect(404);
      await publish(f, edited, d.id).expect(200);
      const replacement = await publicHome(f);
      assert.equal(replacement.design.id, edited.id); assert.equal(replacement.design.globalConfig.displayName, "Draft-only identity");
      assert.deepEqual(replacement.sections.map(section => section.type), published.sections.map(section => section.type).reverse());
      await invariant(f, edited.id);
    });
  }

  test("manual featured IDs beyond the first 24 retain order, availability groups and exact variant cards", async () => {
    const f = await fixture();
    for (let i = 0; i < 25; i++) await simple(f, { name: `Newer filler ${i}`, publishedAt: new Date(`2026-02-${String(i + 1).padStart(2, "0")}T00:00:00Z`) });
    const variant = await variantProduct(f), zero = await simple(f, { name: "Honest zero stock", stockQuantity: 0, salePriceMinor: 0n, publishedAt: new Date("2019-01-01T00:00:00Z") });
    const older = await simple(f, { name: "Manual old product", publishedAt: new Date("2018-01-01T00:00:00Z") });
    const first = (await get(`/stores/${f.store.slug}/products`).expect(200)).body.data as CatalogResult;
    assert.equal(first.items.length, 24); assert.ok(!first.items.some(item => item.id === variant.product.id));
    let d = await draft(f);
    d = await save(f, d, { ...document(d), sections: [{ id: randomUUID(), type: "FEATURED_PRODUCTS", position: 0, isVisible: true,
      config: { title: "Manual list", source: { type: "MANUAL", productIds: [zero.id, older.id, variant.product.id] }, limit: 3, itemsPerRow: 3, showAll: true } }] });
    await publish(f, d).expect(200);
    const section = (await publicHome(f)).sections[0]!;
    assert.deepEqual(section.products.map(item => item.id), [older.id, variant.product.id, zero.id]);
    const card = section.products.find(item => item.id === variant.product.id)!;
    assert.equal(card.matchingVariantCount, 3); assert.equal(card.matchingInStockVariantCount, 2); assert.equal(card.availability, "IN_STOCK");
    assert.deepEqual(card.price, { minMinor: "70000", maxMinor: "120000", isFrom: true, representativeVariantId: variant.variants[1]!.id,
      representativeRegularMinor: "100000", representativeStockQuantity: 0, discountPercent: 30 });
    const zeroCard = section.products[2]!;
    assert.equal(zeroCard.availability, "OUT_OF_STOCK"); assert.equal(zeroCard.price.minMinor, "0");
    assert.equal(zeroCard.price.representativeStockQuantity, 0); assert.equal(zeroCard.rating, null); assert.equal(zeroCard.reviewCount, 0);
    assert.equal(section.showAllHref, `/store/${f.store.slug}/catalog`);
    const impossible = await get(`/stores/${f.store.slug}/products?sale=true&inStock=true&priceToMinor=85000`).expect(200);
    assert.deepEqual(impossible.body.data.items, []);
    const narrowed = (await get(`/stores/${f.store.slug}/products?sale=true&inStock=true`).expect(200)).body.data.items as CatalogCard[];
    assert.deepEqual(narrowed.map(item => item.id), [variant.product.id]);
    assert.equal(narrowed[0]!.price.representativeVariantId, variant.variants[2]!.id);
    assert.equal(narrowed[0]!.price.minMinor, "90000"); assert.equal(narrowed[0]!.matchingVariantCount, 1);
  });

  test("empty collection scopes return 404 everywhere while filters on a nonempty collection may return zero", async () => {
    const f = await fixture(), foreign = await fixture();
    const item = await simple(f, { stockQuantity: 0 }), c = await collection(f, [item.id]), empty = await collection(f);
    const legacy = (id: string, filter = "") => get(`/products?storeId=${f.store.id}&collectionId=${id}${filter}`);
    const scoped = (slug: string, filter = "") => get(`/stores/${f.store.slug}/collections/${slug}${filter}`);
    await legacy(empty.id).expect(404); await scoped(empty.slug).expect(404);
    const filteredLegacy = await legacy(c.id, "&inStock=true").expect(200);
    const filteredScoped = await scoped(c.slug, "?inStock=true").expect(200);
    assert.deepEqual(filteredLegacy.body.data.items, []); assert.equal(filteredLegacy.body.data.pagination.total, 0);
    assert.deepEqual(filteredScoped.body.data.catalog.items, []); assert.equal(filteredScoped.body.data.collection.visibleProductCount, 1);
    const listing = await get(`/stores/${f.store.slug}/collections`).expect(200);
    assert.deepEqual(listing.body.data.items.map((row: { id: string }) => row.id), [c.id]);
    assert.equal(listing.body.data.items[0].suggestedCategoryId, f.category.id);
    await get(`/stores/${f.store.slug}/products?storeId=${foreign.store.id}`).expect(400);
    await get(`/stores/${f.store.slug}/products?collectionId=${c.id}`).expect(400);
    await scoped(c.slug, `?storeId=${foreign.store.id}`).expect(400);
    await scoped(c.slug, `?collectionId=${empty.id}`).expect(400);
    await get(`/stores/${foreign.store.slug}/collections/${c.slug}`).expect(404);
    await db.category.update({ where: { id: f.parent.id }, data: { status: "INACTIVE" } });
    await legacy(c.id).expect(404); await scoped(c.slug).expect(404);
    assert.deepEqual((await get(`/stores/${f.store.slug}/collections`).expect(200)).body.data.items, []);
    assert.equal((await get(`/seller/collections/${c.id}`, f.owner).expect(200)).body.data.productIds[0], item.id);
  });

  test("a collection larger than 24 paginates without losing scope and keeps zero stock in visible counts", async () => {
    const f = await fixture(), outsider = await fixture(), ids: string[] = [];
    for (let i = 0; i < 26; i++) ids.push((await simple(f, { stockQuantity: i === 0 ? 0 : 1 })).id);
    const foreignProduct = await simple(outsider), c = await collection(f, ids);
    await send("put", `/seller/collections/${c.id}/products`, f.owner, { expectedVersion: c.version, productIds: [...ids, foreignProduct.id] }).expect(404);
    const first = (await get(`/stores/${f.store.slug}/collections/${c.slug}`).expect(200)).body.data;
    const second = (await get(`/stores/${f.store.slug}/collections/${c.slug}?page=2`).expect(200)).body.data;
    assert.equal(first.collection.visibleProductCount, 26); assert.equal(first.catalog.pagination.total, 26);
    assert.equal(first.catalog.items.length, 24); assert.equal(second.catalog.items.length, 2);
    assert.deepEqual(new Set([...first.catalog.items, ...second.catalog.items].map((item: CatalogCard) => item.id)), new Set(ids));
    assert.equal(second.catalog.items[1].id, ids[0]); assert.equal(second.catalog.items[1].availability, "OUT_OF_STOCK");
    assert.equal(second.catalog.context.store.id, f.store.id); assert.equal(second.catalog.context.collection.id, c.id);
    assert.equal((await get(`/seller/collections/${c.id}`, f.owner).expect(200)).body.data.version, c.version);
  });

  test("concurrent draft creation and saves commit once, replay old results, and bind a key to payload and target", async () => {
    const f = await fixture();
    const creations = await Promise.all([1, 2].map(() => send("post", "/seller/store/designs/draft", f.owner, { expectedPublishedDesignId: null })));
    assert.deepEqual(creations.map(response => response.status).sort(), [201, 409]);
    code(creations.find(response => response.status === 409)!, "DRAFT_EXISTS");
    let d = creations.find(response => response.status === 201)!.body.data as StoreDesign;
    assert.equal(await db.storeDesignVersion.count({ where: { storeId: f.store.id, status: "DRAFT" } }), 1);
    const key = randomUUID(), content = { ...document(d), sections: [textSection("First committed content")] };
    const body = { expectedRevision: d.revision, ...content };
    const same = await Promise.all([1, 2].map(() => send("patch", `/seller/store/designs/${d.id}`, f.owner, body, key)));
    assert.ok(same.some(response => response.status === 200));
    for (const response of same) { if (response.status !== 200) { assert.equal(response.status, 409); code(response, "IDEMPOTENCY_IN_PROGRESS"); } }
    const successful = same.find(response => response.status === 200)!;
    d = successful.body.data;
    assert.equal(d.revision, body.expectedRevision + 1);
    assert.deepEqual((await send("patch", `/seller/store/designs/${d.id}`, f.owner, body, key).expect(200)).body, successful.body);
    code(await send("patch", `/seller/store/designs/${d.id}`, f.owner,
      { ...body, globalConfig: { ...body.globalConfig, displayName: "Changed payload" } }, key).expect(409), "IDEMPOTENCY_CONFLICT");
    code(await send("patch", `/seller/store/designs/${randomUUID()}`, f.owner, body, key).expect(409), "IDEMPOTENCY_CONFLICT");
    const saves = await Promise.all(["A", "B"].map(value => send("patch", `/seller/store/designs/${d.id}`, f.owner,
      { expectedRevision: d.revision, ...document(d), sections: [textSection(`Competing ${value}`)] })));
    assert.deepEqual(saves.map(response => response.status).sort(), [200, 409]);
    code(saves.find(response => response.status === 409)!, "VERSION_CONFLICT");
    assert.equal((await db.storeDesignVersion.findUniqueOrThrow({ where: { id: d.id } })).revision, d.revision + 1);
    // Successful replay is evaluated before the now-stale revision, without restoring old content.
    assert.deepEqual((await send("patch", `/seller/store/designs/${d.id}`, f.owner, body, key).expect(200)).body, successful.body);
    assert.equal((await db.storeDesignVersion.findUniqueOrThrow({ where: { id: d.id } })).revision, d.revision + 1);
  });

  test("save versus publish and double publish never mix document revisions or create a second published design", async () => {
    const f = await fixture(); let d = await draft(f);
    d = await save(f, d, { ...document(d), sections: [textSection("Before competing save")] });
    const attempted = { expectedRevision: d.revision, ...document(d), sections: [textSection("After competing save")] };
    const results = await Promise.all([send("patch", `/seller/store/designs/${d.id}`, f.owner, attempted), publish(f, d)]);
    assert.deepEqual(results.map(response => response.status).sort(), [200, 409]);
    const loser = results.find(response => response.status === 409)!;
    assert.ok(["VERSION_CONFLICT", "STATUS_CONFLICT"].includes(loser.body.error.code));
    const row = await db.storeDesignVersion.findUniqueOrThrow({ where: { id: d.id }, include: { sections: true } });
    if (results[1]!.status === 200) {
      await invariant(f, d.id); assert.equal(row.revision, d.revision);
      assert.equal((row.sections[0]!.config as { body: string }).body, "Before competing save");
    } else {
      assert.equal(row.status, "DRAFT"); assert.equal(row.revision, d.revision + 1);
      d = (await get(`/seller/store/designs/${d.id}`, f.owner).expect(200)).body.data;
      await publish(f, d).expect(200);
    }
    const next = await draft(f, d.id), keys = [randomUUID(), randomUUID()];
    const publications = await Promise.all(keys.map(key => publish(f, next, d.id, key)));
    assert.deepEqual(publications.map(response => response.status).sort(), [200, 409]);
    const winner = publications.findIndex(response => response.status === 200);
    assert.ok(["VERSION_CONFLICT", "STATUS_CONFLICT"].includes(publications[1 - winner]!.body.error.code));
    assert.deepEqual((await publish(f, next, d.id, keys[winner]!).expect(200)).body, publications[winner]!.body);
    code(await send("post", `/seller/store/designs/${next.id}/publish`, f.owner,
      { expectedRevision: next.revision + 1, configVersion: 1, expectedPublishedDesignId: d.id }, keys[winner]!).expect(409), "IDEMPOTENCY_CONFLICT");
    await invariant(f, next.id);
  });

  test("simultaneous same-key create and publish replay one committed result across state transitions", async () => {
    const f = await fixture(), createKey = randomUUID(), publishKey = randomUUID();
    const createBody = { expectedPublishedDesignId: null };
    const attempts = await Promise.all([1, 2].map(() => send("post", "/seller/store/designs/draft", f.owner, createBody, createKey)));
    const first = attempts.find(response => response.status === 201); assert.ok(first);
    for (const response of attempts) {
      if (response.status !== 201) { assert.equal(response.status, 409); code(response, "IDEMPOTENCY_IN_PROGRESS"); }
      else assert.deepEqual(response.body, first.body);
    }
    const d = first.body.data as StoreDesign;
    const publications = await Promise.all([1, 2].map(() => publish(f, d, null, publishKey)));
    const published = publications.find(response => response.status === 200); assert.ok(published);
    for (const response of publications) {
      if (response.status !== 200) { assert.equal(response.status, 409); code(response, "IDEMPOTENCY_IN_PROGRESS"); }
      else assert.deepEqual(response.body, published.body);
    }
    assert.deepEqual((await publish(f, d, null, publishKey).expect(200)).body, published.body);
    // Create replay still returns its original DRAFT response after publication;
    // it must neither clone a new draft nor rewrite the now-published document.
    assert.deepEqual((await send("post", "/seller/store/designs/draft", f.owner, createBody, createKey).expect(201)).body, first.body);
    code(await send("post", "/seller/store/designs/draft", f.owner,
      { expectedPublishedDesignId: d.id }, createKey).expect(409), "IDEMPOTENCY_CONFLICT");
    assert.equal(await db.storeDesignVersion.count({ where: { storeId: f.store.id } }), 1);
    await invariant(f, d.id);
  });

  for (const point of ["after_archive", "before_pointer"] as const) {
    test(`publication failure ${point} rolls back history, candidate, pointer and terminal result`, async () => {
      const f = await fixture(), old = await draft(f); await publish(f, old).expect(200);
      const next = await draft(f, old.id), key = randomUUID();
      const before = await db.storeDesignVersion.findMany({ where: { storeId: f.store.id }, orderBy: { versionNumber: "asc" }, include: { sections: true, media: true } });
      const publicBefore = await publicHome(f), fault = `sf_fault_${randomUUID().replaceAll("-", "")}`;
      const table = point === "after_archive" ? "StoreDesignVersion" : "Store";
      const condition = point === "after_archive"
        ? `NEW."id" = '${next.id}'::uuid AND NEW."status" = 'PUBLISHED'`
        : `NEW."id" = '${f.store.id}'::uuid AND NEW."activePublishedDesignId" = '${next.id}'::uuid`;
      // This fault only fires if the old design really was archived earlier in
      // the same transaction; an incorrect publication order is not excused.
      await db.$executeRawUnsafe(`CREATE FUNCTION "${fault}"() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
        IF ${condition} AND EXISTS (SELECT 1 FROM "StoreDesignVersion" WHERE "id" = '${old.id}'::uuid AND "status" = 'ARCHIVED')
        THEN RAISE EXCEPTION 'isolated storefront publication failure' USING ERRCODE='23514'; END IF; RETURN NEW; END $$`);
      try {
        await db.$executeRawUnsafe(`CREATE TRIGGER "${fault}" BEFORE UPDATE ON "${table}" FOR EACH ROW EXECUTE FUNCTION "${fault}"()`);
        await publish(f, next, old.id, key).expect(500);
        assert.deepEqual(await db.storeDesignVersion.findMany({ where: { storeId: f.store.id }, orderBy: { versionNumber: "asc" }, include: { sections: true, media: true } }), before);
        await invariant(f, old.id, next.id); assert.deepEqual(await publicHome(f), publicBefore);
        const claim = await db.idempotencyRecord.findFirstOrThrow({ where: { actorUserId: f.owner.id, key } });
        assert.equal(claim.status, "PROCESSING"); assert.equal(claim.responseStatus, null); assert.equal(claim.completedAt, null);
      } finally {
        await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS "${fault}" ON "${table}"`);
        await db.$executeRawUnsafe(`DROP FUNCTION "${fault}"()`);
      }
      await db.idempotencyRecord.updateMany({ where: { actorUserId: f.owner.id, key },
        data: { processingStartedAt: new Date(Date.now() - 120000), lockedUntil: new Date(Date.now() - 60000) } });
      const recovered = await publish(f, next, old.id, key).expect(200);
      assert.deepEqual((await publish(f, next, old.id, key).expect(200)).body, recovered.body);
      await invariant(f, next.id);
    });
  }

  for (const blockedEntity of ["owner", "store"] as const) {
    test(`publication rechecks the ${blockedEntity} after waiting on its row lock`, async () => {
      const f = await fixture(), old = await draft(f); await publish(f, old).expect(200);
      const next = await draft(f, old.id), key = randomUUID(); let pending: Promise<Response> | undefined;
      await db.$transaction(async tx => {
        if (blockedEntity === "owner") await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${f.owner.id}::uuid FOR NO KEY UPDATE`;
        else await tx.$queryRaw`SELECT "id" FROM "Store" WHERE "id" = ${f.store.id}::uuid FOR UPDATE`;
        pending = publish(f, next, old.id, key).then(response => response);
        await waitForClaim(f.owner.id, key);
        if (blockedEntity === "owner") await tx.user.update({ where: { id: f.owner.id }, data: { status: "BLOCKED", blockedAt: new Date(), blockedReason: "Concurrent owner block" } });
        else await tx.store.update({ where: { id: f.store.id }, data: { status: "BLOCKED", blockedAt: new Date(), moderationReason: "Concurrent store block" } });
      }, { timeout: 10000 });
      const denied = await pending!; assert.equal(denied.status, 403);
      code(denied, blockedEntity === "owner" ? "ACCOUNT_BLOCKED" : "STORE_NOT_ACTIVE");
      await invariant(f, old.id, next.id); await noSuccessfulClaim(f.owner.id, key);
      await get(`/stores/${f.store.slug}`).expect(404);
      await get(`/seller/store/designs/${next.id}`, f.owner).expect(403);
    });
  }

  test("raw SQL cannot mutate published or archived document content, sections or media-reference identities", async () => {
    const f = await fixture(), foreign = await fixture(), asset = await media(f), second = await media(f, "#a75b28"), foreignAsset = await media(foreign);
    let first = await draft(f);
    first = await save(f, first, { ...document(first), globalConfig: { ...first.globalConfig, logoMediaId: asset }, sections: [textSection()] });
    await publish(f, first).expect(200);
    let next = await draft(f, first.id);
    next = await save(f, next, { ...document(next), globalConfig: { ...next.globalConfig, logoMediaId: second } });
    await publish(f, next, first.id).expect(200);
    for (const d of [first, next]) {
      for (const assignment of ["\"revision\" = \"revision\" + 1", "\"configVersion\" = 2", "\"template\" = 'MODERN'", "\"globalConfig\" = '{}'::jsonb", "\"createdAt\" = \"createdAt\" + interval '1 second'"]) {
        await rejectSql(`UPDATE "StoreDesignVersion" SET ${assignment} WHERE "id" = $1::uuid`, d.id);
      }
      await rejectSql('DELETE FROM "StoreDesignVersion" WHERE "id" = $1::uuid', d.id);
      const section = d.sections[0]!;
      await rejectSql('UPDATE "StoreSection" SET "config" = \'{"body":"rewritten"}\'::jsonb WHERE "id" = $1::uuid', section.id);
      await rejectSql('UPDATE "StoreSection" SET "isVisible" = false WHERE "id" = $1::uuid', section.id);
      await rejectSql('DELETE FROM "StoreSection" WHERE "id" = $1::uuid', section.id);
      await rejectSql('INSERT INTO "StoreSection" ("id","designVersionId","type","position","config","updatedAt") VALUES ($1::uuid,$2::uuid,\'TEXT_BLOCK\',99,\'{}\',now())', randomUUID(), d.id);
      await rejectSql('UPDATE "StoreDesignMedia" SET "isPublic" = false WHERE "designVersionId" = $1::uuid', d.id);
      await rejectSql('DELETE FROM "StoreDesignMedia" WHERE "designVersionId" = $1::uuid', d.id);
      await rejectSql('INSERT INTO "StoreDesignMedia" ("designVersionId","mediaId","isPublic") VALUES ($1::uuid,$2::uuid,true)', d.id, d.id === first.id ? second : asset);
      assert.equal((await db.storeDesignVersion.findUniqueOrThrow({ where: { id: d.id } })).revision, d.revision);
    }
    const editable = await draft(f, next.id);
    await rejectSql('UPDATE "StoreDesignMedia" SET "mediaId" = $2::uuid WHERE "designVersionId" = $1::uuid', editable.id, asset);
    await rejectSql('INSERT INTO "StoreDesignMedia" ("designVersionId","mediaId","isPublic") VALUES ($1::uuid,$2::uuid,true)', editable.id, foreignAsset);
    const c = await collection(f);
    await rejectSql('UPDATE "Collection" SET "imageMediaId" = $2::uuid WHERE "id" = $1::uuid', c.id, foreignAsset);
    await rejectSql('UPDATE "Store" SET "activePublishedDesignId" = $2::uuid WHERE "id" = $1::uuid', foreign.store.id, next.id);
    await invariant(f, next.id, editable.id);
  });

  test("verified media metadata is frozen even before publication, and tombstones cannot be reversed or moved", async () => {
    const f = await fixture(), other = await fixture(), id = await media(f);
    const before = await db.storefrontMedia.findUniqueOrThrow({ where: { id } });
    const updates: [string, unknown][] = [["id", randomUUID()], ["storeId", other.store.id], ["ownerUserId", other.owner.id], ["storageKey", `${randomUUID()}.webp`],
      ["mimeType", "image/png"], ["sizeBytes", before.sizeBytes + 1], ["width", before.width + 1], ["height", before.height + 1],
      ["sha256", `${before.sha256[0] === "f" ? "e" : "f"}${before.sha256.slice(1)}`], ["createdAt", new Date(before.createdAt.getTime() + 1000)]];
    for (const [field, value] of updates) await rejectSql(`UPDATE "StorefrontMedia" SET "${field}" = $2 WHERE "id" = $1::uuid`, id, value);
    await rejectSql('DELETE FROM "StorefrontMedia" WHERE "id" = $1::uuid', id);
    assert.deepEqual(await db.storefrontMedia.findUniqueOrThrow({ where: { id } }), before);
    await db.$executeRaw`UPDATE "StorefrontMedia" SET "deletedAt" = clock_timestamp() WHERE "id" = ${id}::uuid`;
    await rejectSql('UPDATE "StorefrontMedia" SET "deletedAt" = NULL WHERE "id" = $1::uuid', id);
    await rejectSql('UPDATE "StorefrontMedia" SET "deletedAt" = "deletedAt" + interval \'1 second\' WHERE "id" = $1::uuid', id);
    await rejectSql('DELETE FROM "StorefrontMedia" WHERE "id" = $1::uuid', id);
    await get(`/store-media/${id}`).expect(404); await get(`/store-media/${id}/private`, f.owner).expect(404);
  });

  test("published hidden-only, later draft-only and archived-only media never gain or retain public access", async () => {
    const f = await fixture(), hiddenAsset = await media(f), publicAsset = await media(f, "#a7285b"), draftAsset = await media(f, "#28a75b");
    let d = await draft(f);
    const hidden: StoreSectionDraft = { id: randomUUID(), type: "HERO", position: 1, isVisible: false,
      config: { title: "Secret hero", subtitle: "Private sentinel", image: { mediaId: hiddenAsset, altText: "Hidden asset" }, button: null, align: "LEFT", size: "SMALL", overlay: false } };
    d = await save(f, d, { ...document(d), globalConfig: { ...d.globalConfig, logoMediaId: publicAsset }, sections: [textSection(), hidden] });
    for (const id of [hiddenAsset, publicAsset]) await get(`/store-media/${id}`).expect(404);
    await publish(f, d).expect(200);
    await get(`/store-media/${publicAsset}`).expect(200); await get(`/store-media/${hiddenAsset}`).expect(404);
    await get(`/store-media/${hiddenAsset}/private`, f.owner).expect(200);
    assert.deepEqual(await db.storeDesignMedia.findMany({ where: { designVersionId: d.id }, select: { mediaId: true, isPublic: true }, orderBy: { mediaId: "asc" } }),
      [{ mediaId: hiddenAsset, isPublic: false }, { mediaId: publicAsset, isPublic: true }].sort((a, b) => a.mediaId.localeCompare(b.mediaId)));
    assert.doesNotMatch(JSON.stringify(await publicHome(f)), new RegExp(`${hiddenAsset}|Private sentinel|Secret hero`));
    let next = await draft(f, d.id);
    next = await save(f, next, { ...document(next), globalConfig: { ...next.globalConfig, logoMediaId: draftAsset }, sections: [textSection("Next publication")] });
    await get(`/store-media/${draftAsset}`).expect(404); await get(`/store-media/${publicAsset}`).expect(200);
    const preview = (await get(`/seller/store/designs/${next.id}/preview`, f.owner).expect(200)).body.data;
    assert.equal(preview.design.globalConfig.logo.url, `/api/v1/store-media/${draftAsset}/private`);
    await publish(f, next, d.id).expect(200);
    await get(`/store-media/${publicAsset}`).expect(404); await get(`/store-media/${hiddenAsset}`).expect(404);
    const current = await get(`/store-media/${draftAsset}`).expect(200);
    assert.equal(current.headers["cache-control"], "no-store"); assert.equal(current.headers["x-content-type-options"], "nosniff");
    await db.user.update({ where: { id: f.owner.id }, data: { status: "BLOCKED", blockedAt: new Date(), blockedReason: "Published media owner blocked" } });
    await get(`/store-media/${draftAsset}`).expect(404); await get(`/stores/${f.store.slug}`).expect(404);
  });

  test("an empty collection revokes its image and all public links immediately while own membership remains editable", async () => {
    const f = await fixture(), item = await simple(f, { stockQuantity: 0 }), asset = await media(f);
    const c = await collection(f, [item.id], asset); let d = await draft(f);
    const globalConfig: StoreGlobalConfig = { ...d.globalConfig,
      header: { ...d.globalConfig.header, menu: [...d.globalConfig.header.menu, { label: "Live collection", target: { type: "COLLECTION", id: c.id } }] },
      announcement: { enabled: true, text: "Live collection", target: { type: "COLLECTION", id: c.id } } };
    d = await save(f, d, { ...document(d), globalConfig, sections: [
      { id: randomUUID(), type: "COLLECTION_LIST", position: 0, isVisible: true, config: { title: "Live", collectionIds: [c.id], itemsPerRow: 3 } },
      { id: randomUUID(), type: "PROMO_BANNER", position: 1, isVisible: true, config: { title: "Still visible promotion", subtitle: "", image: null,
        button: { label: "Open collection", target: { type: "COLLECTION", id: c.id } }, align: "LEFT" } },
      { id: randomUUID(), type: "FEATURED_PRODUCTS", position: 2, isVisible: true, config: { title: "Live member", source: { type: "COLLECTION", collectionId: c.id }, limit: 5, itemsPerRow: 3, showAll: true } },
    ] });
    await publish(f, d).expect(200); await get(`/store-media/${asset}`).expect(200);
    const initial = await publicHome(f);
    assert.equal(initial.sections[0]!.collections[0]!.visibleProductCount, 1);
    assert.equal(initial.sections[2]!.products[0]!.availability, "OUT_OF_STOCK");
    await db.product.update({ where: { id: item.id }, data: { publicationStatus: "ARCHIVED" } });
    const empty = await publicHome(f);
    assert.deepEqual(empty.sections.map(section => section.type), ["PROMO_BANNER"]);
    assert.equal((empty.sections[0]!.config as { button: unknown }).button, null);
    assert.equal(empty.design.globalConfig.announcement.href, null);
    assert.ok(empty.design.globalConfig.header.menu.every(link => !link.href.endsWith(`/collections/${c.slug}`)));
    assert.doesNotMatch(JSON.stringify(empty), new RegExp(`${c.id}|${c.slug}|${item.id}|${asset}`));
    await get(`/store-media/${asset}`).expect(404); await get(`/store-media/${asset}/private`, f.owner).expect(200);
    await get(`/products?storeId=${f.store.id}&collectionId=${c.id}`).expect(404);
    await get(`/stores/${f.store.slug}/collections/${c.slug}`).expect(404);
    const own = (await get(`/seller/collections/${c.id}`, f.owner).expect(200)).body.data as SellerCollection;
    assert.deepEqual(own.productIds, [item.id]); assert.equal(own.visibleProductCount, 0); assert.equal(own.version, c.version);
    assert.ok(own.warnings.some(warning => warning.productId === item.id));
    await invariant(f, d.id);
  });
});
