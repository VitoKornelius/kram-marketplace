import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, describe, test } from "node:test";
import request from "supertest";
import sharp from "sharp";
import type { BuyerOverviewDTO, PublicStoreCardDTO, PublicStoreDirectoryDTO, StoreDesign } from "@marketplace/shared";
import { reviewsFixtures } from "./helpers/reviews-fixtures.js";
import type { ResolutionActor } from "./helpers/resolution-fixtures.js";
import { deactivateFixtureCategories } from "./helpers/fixture-cleanup.js";

const testDatabase = process.env.DATABASE_TEST_URL;
if (testDatabase) assert.match(new URL(testDatabase).pathname, /(?:^|[_/-])test(?:ing)?(?:$|[_-])/i,
  "Discovery tests require an explicitly isolated test database");
process.env.DATABASE_URL = testDatabase ?? "postgresql://test:test@127.0.0.1:1/discovery_test";
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "discovery-integration-test-only-secret-".repeat(4);
process.env.APP_ORIGIN = "http://localhost:8088";
process.env.LOG_LEVEL = "silent";
const uploadDirectory = testDatabase ? await mkdtemp(join(tmpdir(), "marketplace-discovery-media-")) : undefined;
if (uploadDirectory) process.env.UPLOAD_DIR = uploadDirectory;
const { createApp } = await import("../src/app.js");
const { db } = await import("../src/db.js");
const { signAccess } = await import("../src/auth/crypto.js");
const { parseStoreDirectoryQuery, noDiscoveryQuery } = await import("../src/discovery/validation.js");
const { getBuyerOverview } = await import("../src/discovery/reads.js");
const app = createApp({ credentialLimit: 1000, mailer: async () => {} });
const f = reviewsFixtures(db, app, signAccess, testDatabase ?? process.env.DATABASE_URL);
const extraCategories: string[] = [];
after(async () => {
  if (uploadDirectory) {
    assert.equal(dirname(resolve(uploadDirectory)), resolve(tmpdir()));
    assert.match(uploadDirectory, /marketplace-discovery-media-[^/\\]+$/);
    await rm(uploadDirectory, { recursive: true, force: true });
  }
});

async function overview(actor: ResolutionActor): Promise<BuyerOverviewDTO> {
  return (await f.get("/account/overview", actor).expect("Cache-Control", "no-store").expect(200)).body.data;
}
async function directory(page = 1, pageSize = 48): Promise<PublicStoreDirectoryDTO> {
  return (await request(app).get(`/api/v1/stores?page=${page}&pageSize=${pageSize}`).expect("Cache-Control", "no-store").expect(200)).body.data;
}
async function directoryCard(id: string): Promise<PublicStoreCardDTO | null> {
  // Global lists may contain other isolated suites' fixtures. Do not assume their cardinality or sort names.
  let page = 1;
  do {
    const result = await directory(page);
    const found = result.items.find(item => item.id === id);
    if (found) return found;
    if (page * result.pageSize >= result.total) return null;
    page++;
  } while (page < 10000);
  throw new Error("Unexpectedly large isolated discovery fixture set");
}
async function block(actor: ResolutionActor) {
  await db.user.update({ where: { id: actor.id }, data: { status: "BLOCKED", blockedAt: new Date(), blockedReason: "Isolated discovery test" } });
}
async function uploadLogo(actor: ResolutionActor) {
  const bytes = await sharp({ create: { width: 12, height: 10, channels: 3, background: "#456789" } }).png().toBuffer();
  return request(app).post("/api/v1/seller/store/uploads").set("Authorization", actor.bearer).set("Origin", process.env.APP_ORIGIN!)
    .set("Idempotency-Key", randomUUID()).set("Content-Type", "image/png").send(bytes);
}

describe("discovery URL boundaries", () => {
  test("directory has bounded strict pagination and overview has no caller-selectable owner or query", () => {
    assert.deepEqual(parseStoreDirectoryQuery("/api/v1/stores"), { page: 1, pageSize: 24 });
    assert.deepEqual(parseStoreDirectoryQuery("/api/v1/stores?page=2&pageSize=48"), { page: 2, pageSize: 48 });
    for (const query of ["page=0", "page=-1", "page=01", "page=1.0", "page=1e2", "page=", "page=2147483648", "page=2147483647&pageSize=48",
      "pageSize=49", "pageSize=0", "pageSize=1.5", "page=1&page=1", "page[]=1", "__proto__=x", "ownerId=x", "status=BLOCKED",
      "page=%FF", "page=1&&pageSize=2", "page", "pageSize=1&"]) assert.throws(() => parseStoreDirectoryQuery(`/stores?${query}`), query);
    assert.doesNotThrow(() => noDiscoveryQuery("/account/overview"));
    for (const query of ["buyerId=x", "page=1", "__proto__=x", "x", "x=%FF"]) assert.throws(() => noDiscoveryQuery(`/account/overview?${query}`));
  });
});

describe("public directory and private buyer overview", { skip: !testDatabase, concurrency: false }, () => {
  before(() => f.setup());
  after(async () => { await deactivateFixtureCategories(db, extraCategories); await f.retire(); await db.$disconnect(); });

  test("guest directory is public while buyer overview requires a current identity and does not accept query/body smuggling", async () => {
    await request(app).get("/api/v1/stores").expect(200);
    await request(app).get("/api/v1/account/overview").expect("Cache-Control", "no-store").expect(401);
    const actor = await f.actor();
    for (const path of ["/stores?page=1&page=2", "/stores?ownerId=x", "/stores?__proto__=x", "/account/overview?buyerId=x"])
      await f.get(path, actor).expect(400);
    for (const path of ["/stores", "/account/overview"]) {
      await f.get(path, actor).send({ ownerId: actor.id }).expect(400);
      await f.get(path, actor).set("Content-Type", "text/plain").send("body").expect(400);
    }
    const data = await overview(actor);
    for (const bucket of [data.activeOrders, data.recentOrders, data.shippedOrders, data.activeReturns, data.openDisputes, data.eligibleReviews])
      assert.deepEqual(bucket, { total: 0, items: [] });
    assert.equal(data.accountStatus, "ACTIVE"); assert.equal(data.sampleLimit, 6); assert.ok(Number.isFinite(Date.parse(data.asOf)));
    await db.authSession.update({ where: { id: actor.sessionId }, data: { revokedAt: new Date() } });
    await f.get("/account/overview", actor).expect(401);
    await assert.rejects(getBuyerOverview({ actorId: actor.id, sessionId: actor.sessionId }), (error: unknown) =>
      error instanceof Error && "code" in error && error.code === "SESSION_EXPIRED");
  });

  test("directory excludes blocked owners and non-active stores and projects no private fields", async () => {
    const active = await f.shop(), blocked = await f.shop(), draft = await f.shop(), pending = await f.shop();
    await block(blocked.owner);
    await db.store.update({ where: { id: draft.store.id }, data: { status: "DRAFT" } });
    await db.store.update({ where: { id: pending.store.id }, data: { status: "PENDING_REVIEW" } });
    const card = await directoryCard(active.store.id); assert.ok(card);
    assert.deepEqual(Object.keys(card).sort(), ["id", "name", "slug", "href", "shortDescription", "logo", "primaryCategory", "rating", "reviewCount", "completedOrderCount", "productCount"].sort());
    assert.equal(card.href, `/store/${active.store.slug}`); assert.equal(card.rating, null);
    assert.equal(card.reviewCount, 0); assert.equal(card.completedOrderCount, 0); assert.equal(card.productCount, 0);
    assert.equal(JSON.stringify(card).includes(active.owner.id), false);
    for (const store of [blocked, draft, pending]) assert.equal(await directoryCard(store.store.id), null);
    await db.store.update({ where: { id: active.store.id }, data: { status: "BLOCKED", blockedAt: new Date(), moderationReason: "Private moderation reason" } });
    assert.equal(await directoryCard(active.store.id), null);
  });

  test("public product counts include zero stock and variants but exclude unpublished, inactive-ancestor and nonleaf products", async () => {
    const shop = await f.shop();
    await db.store.update({ where: { id: shop.store.id }, data: { primaryCategoryId: shop.category.id } });
    const visible = await f.product(shop), zero = await f.product(shop), variant = await f.product(shop, true);
    await db.product.update({ where: { id: zero.id }, data: { stockQuantity: 0 } });
    for (const publicationStatus of ["DRAFT", "ARCHIVED", "BLOCKED"] as const) {
      const hidden = await f.product(shop);
      await db.product.update({ where: { id: hidden.id }, data: { publicationStatus } });
    }
    const hiddenRoot = await db.category.create({ data: { name: "Private inactive category", slug: randomUUID(), path: randomUUID(), status: "INACTIVE" } });
    const hiddenChild = await db.category.create({ data: { name: "Private descendant", parentId: hiddenRoot.id, slug: randomUUID(), path: randomUUID() } });
    extraCategories.push(hiddenRoot.id, hiddenChild.id);
    const hiddenProduct = await f.product(shop);
    await db.product.update({ where: { id: hiddenProduct.id }, data: { categoryId: hiddenChild.id } });
    let card = await directoryCard(shop.store.id); assert.ok(card);
    assert.equal(card.productCount, 3); assert.equal(card.primaryCategory?.id, shop.category.id);
    // Category has become nonleaf even if the child is inactive: all three products must disappear from the count.
    const child = await db.category.create({ data: { name: "Inactive child", parentId: shop.category.id, slug: randomUUID(), path: randomUUID(), status: "INACTIVE" } });
    extraCategories.push(child.id);
    card = await directoryCard(shop.store.id); assert.equal(card?.productCount, 0);
    await db.store.update({ where: { id: shop.store.id }, data: { primaryCategoryId: hiddenChild.id } });
    card = await directoryCard(shop.store.id); assert.equal(card?.primaryCategory, null);
    assert.equal(JSON.stringify(card).includes("Private descendant"), false);
    assert.ok(visible.id && variant.id);
  });

  test("canonical current logo precedes the published design fallback; legacy URLs, draft media and deleted assets stay private", async () => {
    const shop = await f.shop();
    await db.store.update({ where: { id: shop.store.id }, data: { logoUrl: "https://private.invalid/not-a-public-logo" } });
    const mediaId = randomUUID();
    const media = await db.storefrontMedia.create({ data: { id: mediaId, storeId: shop.store.id, ownerUserId: shop.owner.id,
      storageKey: `${mediaId}.webp`, mimeType: "image/webp", sizeBytes: 100, width: 10, height: 10, sha256: "f".repeat(64) } });
    let draft = (await f.post("/seller/store/designs/draft", shop.owner, { expectedPublishedDesignId: null }).expect(201)).body.data as StoreDesign;
    draft = (await f.mutate("patch", `/seller/store/designs/${draft.id}`, shop.owner, { expectedRevision: draft.revision, configVersion: 1,
      template: draft.template, globalConfig: { ...draft.globalConfig, logoMediaId: media.id }, sections: draft.sections }).expect(200)).body.data as StoreDesign;
    assert.equal((await directoryCard(shop.store.id))?.logo, null);
    await f.post(`/seller/store/designs/${draft.id}/publish`, shop.owner,
      { expectedRevision: draft.revision, configVersion: 1, expectedPublishedDesignId: null }).expect(200);
    assert.deepEqual((await directoryCard(shop.store.id))?.logo, { url: `/api/v1/store-media/${media.id}`, altText: shop.store.name });
    const second = (await f.post("/seller/store/designs/draft", shop.owner, { expectedPublishedDesignId: draft.id }).expect(201)).body.data as StoreDesign;
    await f.mutate("patch", `/seller/store/designs/${second.id}`, shop.owner, { expectedRevision: second.revision, configVersion: 1,
      template: second.template, globalConfig: { ...second.globalConfig, logoMediaId: null }, sections: second.sections }).expect(200);
    assert.equal((await directoryCard(shop.store.id))?.logo?.url, `/api/v1/store-media/${media.id}`);
    const currentId = randomUUID();
    await db.storefrontMedia.create({ data: { id: currentId, storeId: shop.store.id, ownerUserId: shop.owner.id,
      storageKey: `${currentId}.webp`, mimeType: "image/webp", sizeBytes: 100, width: 10, height: 10, sha256: "e".repeat(64) } });
    await db.store.update({ where: { id: shop.store.id }, data: { logoUrl: `/api/v1/store-media/${currentId}` } });
    assert.equal((await directoryCard(shop.store.id))?.logo?.url, `/api/v1/store-media/${currentId}`);
    await db.storefrontMedia.update({ where: { id: currentId }, data: { deletedAt: new Date() } });
    assert.equal((await directoryCard(shop.store.id))?.logo?.url, `/api/v1/store-media/${media.id}`);
    await db.storefrontMedia.update({ where: { id: media.id }, data: { deletedAt: new Date() } });
    assert.equal((await directoryCard(shop.store.id))?.logo, null);
  });

  test("current logo public bytes follow ownership, replacement, moderation and deletion without exposing staged images", async () => {
    const shop = await f.shop(), foreign = await f.shop();
    const initial = await uploadLogo(shop.owner), replacement = await uploadLogo(shop.owner);
    assert.equal(initial.status, 201); assert.equal(replacement.status, 201);
    const firstId = initial.body.data.upload.id as string, secondId = replacement.body.data.upload.id as string;
    const read = (id: string) => request(app).get(`/api/v1/store-media/${id}`);
    await read(firstId).expect(404); await read(secondId).expect(404);
    // A legacy foreign logo pointer cannot publish another store's staged asset or leak it into discovery.
    await db.store.update({ where: { id: foreign.store.id }, data: { logoUrl: `/api/v1/store-media/${firstId}` } });
    assert.equal((await directoryCard(foreign.store.id))?.logo, null); await read(firstId).expect(404);
    await db.store.update({ where: { id: shop.store.id }, data: { logoUrl: `https://private.invalid/api/v1/store-media/${firstId}` } });
    await read(firstId).expect(404); assert.equal((await directoryCard(shop.store.id))?.logo, null);
    await db.store.update({ where: { id: shop.store.id }, data: { logoUrl: `/api/v1/store-media/${firstId}` } });
    await read(firstId).expect("Content-Type", /image\/webp/).expect("Cache-Control", "no-store").expect(200);
    await read(secondId).expect(404);
    await db.store.update({ where: { id: shop.store.id }, data: { logoUrl: `/api/v1/store-media/${secondId}` } });
    await read(firstId).expect(404); await read(secondId).expect(200);
    await db.store.update({ where: { id: shop.store.id }, data: { status: "BLOCKED" } });
    await read(secondId).expect(404); assert.equal(await directoryCard(shop.store.id), null);
    await db.store.update({ where: { id: shop.store.id }, data: { status: "ACTIVE" } });
    await read(secondId).expect(200);
    await block(shop.owner); await read(secondId).expect(404);
    await db.user.update({ where: { id: shop.owner.id }, data: { status: "ACTIVE", blockedAt: null, blockedReason: null } });
    await read(secondId).expect(200);
    await db.storefrontMedia.update({ where: { id: secondId }, data: { deletedAt: new Date() } });
    await read(secondId).expect(404); assert.equal((await directoryCard(shop.store.id))?.logo, null);
  });

  test("a current canonical owned logo is attached for staging quota, but foreign or arbitrary URLs do not bypass it", async () => {
    const shop = await f.shop(), foreign = await f.shop();
    const ids = Array.from({ length: 30 }, () => randomUUID()), foreignId = randomUUID();
    await db.storefrontMedia.createMany({ data: [...ids.map(id => ({ id, storeId: shop.store.id, ownerUserId: shop.owner.id,
      storageKey: `${id}.webp`, mimeType: "image/webp", sizeBytes: 1, width: 1, height: 1, sha256: "0".repeat(64) })),
    { id: foreignId, storeId: foreign.store.id, ownerUserId: foreign.owner.id,
      storageKey: `${foreignId}.webp`, mimeType: "image/webp", sizeBytes: 1, width: 1, height: 1, sha256: "0".repeat(64) }] });
    assert.equal((await uploadLogo(shop.owner)).status, 409);
    await db.store.update({ where: { id: shop.store.id }, data: { logoUrl: `/api/v1/store-media/${foreignId}` } });
    assert.equal((await uploadLogo(shop.owner)).status, 409);
    await db.store.update({ where: { id: shop.store.id }, data: { logoUrl: `https://private.invalid/${ids[0]}` } });
    assert.equal((await uploadLogo(shop.owner)).status, 409);
    await db.store.update({ where: { id: shop.store.id }, data: { logoUrl: `/api/v1/store-media/${ids[0]}` } });
    assert.equal((await uploadLogo(shop.owner)).status, 201);
    assert.equal((await uploadLogo(shop.owner)).status, 409);
  });

  test("ratings use published reviews only while completed order counts remain independent of review moderation", async () => {
    const first = await f.purchased(), second = await f.purchased({ seller: first.seller, item: first.item }),
      third = await f.purchased({ seller: first.seller, item: first.item }), admin = await f.actor("ADMIN");
    await f.storeReview(first, 5);
    const hidden = await f.storeReview(second, 1), deleted = await f.storeReview(third, 2);
    await f.post(`/admin/reviews/${hidden.id}/hide`, admin, { type: "STORE_REVIEW", expectedVersion: 0, reason: "Hidden isolated review" }).expect(200);
    await f.mutate("delete", `/store-reviews/${deleted.id}`, third.buyer, { expectedVersion: 0 }).expect(200);
    await block(first.buyer); // Reviewer account status does not silently remove a still-published rating.
    const card = await directoryCard(first.seller.store.id); assert.ok(card);
    assert.equal(card.rating, 5); assert.equal(card.reviewCount, 1); assert.equal(card.completedOrderCount, 3); assert.equal(card.productCount, 1);
  });

  test("pagination is deterministic, totals are independent of page size, and huge valid offsets return an empty page", async () => {
    await f.shop(); await f.shop(); await f.shop();
    const first = await directory(1, 2), second = await directory(2, 2), again = await directory(1, 2);
    assert.equal(first.items.length, 2); assert.equal(second.items.length, 2);
    assert.deepEqual(first.items, again.items); assert.equal(new Set([...first.items, ...second.items].map(item => item.id)).size, 4);
    assert.equal(first.total, second.total);
    const distant = await directory(2147483647, 1); assert.equal(distant.items.length, 0); assert.equal(distant.total, first.total);
  });

  test("overview is owner-scoped even for ADMIN and every sample is bounded without truncating totals", async () => {
    const buyer = await f.actor(), shop = await f.shop(), item = await f.product(shop), admin = await f.actor("ADMIN"), foreign = await f.actor();
    const ids: string[] = [];
    for (let i = 0; i < 7; i++) ids.push((await f.checkout(buyer, [{ product: item }])).read.storeOrders[0]!.id);
    const data = await overview(buyer);
    assert.equal(data.activeOrders.total, 7); assert.equal(data.activeOrders.items.length, 6);
    assert.equal(data.recentOrders.total, 7); assert.equal(data.recentOrders.items.length, 6);
    assert.ok(data.recentOrders.items.every(order => ids.includes(order.id) && order.href === `/orders/${order.id}`));
    assert.equal(data.eligibleReviews.total, 0); assert.equal(data.shippedOrders.total, 0);
    for (const actor of [admin, foreign]) assert.deepEqual((await overview(actor)).recentOrders, { total: 0, items: [] });
    const serialized = JSON.stringify(data);
    for (const forbidden of ["recipientEmail", "recipientPhone", "deliveryNote", "sellerAmountMinor", "commissionRateBps", "ownerId", "passwordHash", "sessionId", "quoteToken"])
      assert.equal(serialized.includes(`"${forbidden}"`), false, forbidden);
  });

  test("shipped order capabilities reflect active returns and open disputes, with private deep links and no commerce writes", async () => {
    const buyer = await f.actor(), shop = await f.shop(), item = await f.product(shop);
    const receipt = await f.purchased({ buyer, seller: shop, item, completed: false });
    const returned = await f.purchased({ buyer, seller: shop, item, completed: false });
    const row = (await f.post(`/orders/${returned.order.id}/returns`, buyer,
      { expectedVersion: returned.order.version, reason: "WRONG_ITEM", comment: "Isolated return" }).expect(201)).body.data;
    const disputed = await f.purchased({ buyer, seller: shop, item, completed: false });
    const dispute = (await f.post(`/orders/${disputed.order.id}/disputes`, buyer,
      { expectedVersion: disputed.order.version, reason: "NOT_RECEIVED", description: "Isolated dispute" }).expect(201)).body.data;
    const before = await Promise.all([receipt, returned, disputed].map(flow => f.businessState(flow.created.checkoutId)));
    const data = await overview(buyer);
    assert.equal(data.activeOrders.total, 3); assert.equal(data.shippedOrders.total, 2);
    assert.equal(data.shippedOrders.items.find(order => order.id === receipt.order.id)?.canConfirmReceipt, true);
    const blockedReceipt = data.shippedOrders.items.find(order => order.id === returned.order.id)!;
    assert.equal(blockedReceipt.canConfirmReceipt, false); assert.equal(blockedReceipt.receiptBlockReason, "ACTIVE_RETURN");
    assert.equal(data.activeReturns.total, 1); assert.equal(data.activeReturns.items[0]?.href, `/returns/${row.returnId}`);
    assert.equal(data.openDisputes.total, 1); assert.equal(data.openDisputes.items[0]?.href, `/disputes/${dispute.disputeId}`);
    assert.deepEqual(await Promise.all([receipt, returned, disputed].map(flow => f.businessState(flow.created.checkoutId))), before);
  });

  test("BLOCKED buyer retains only paid obligations and loses review creation opportunities without exposing current hidden Store data", async () => {
    const buyer = await f.actor(), shop = await f.shop(), item = await f.product(shop);
    const completed = await f.purchased({ buyer, seller: shop, item }), shipped = await f.purchased({ buyer, seller: shop, item, completed: false });
    const pending = await f.checkout(buyer, [{ product: item }], false);
    assert.equal((await overview(buyer)).recentOrders.total, 3);
    await db.store.update({ where: { id: shop.store.id }, data: { name: "Private renamed store", status: "BLOCKED", blockedAt: new Date(), moderationReason: "Private reason" } });
    await block(buyer);
    const data = await overview(buyer);
    assert.equal(data.accountStatus, "BLOCKED"); assert.equal(data.recentOrders.total, 2); assert.equal(data.activeOrders.total, 1);
    assert.equal(data.eligibleReviews.total, 0); assert.deepEqual(data.eligibleReviews.items, []);
    assert.equal(data.shippedOrders.items[0]?.canConfirmReceipt, true);
    assert.ok(data.recentOrders.items.every(order => order.store.href === null && order.store.name !== "Private renamed store"));
    assert.ok(data.recentOrders.items.some(order => order.id === completed.order.id));
    assert.ok(data.recentOrders.items.some(order => order.id === shipped.order.id));
    assert.ok(!data.recentOrders.items.some(order => order.id === pending.read.storeOrders[0]!.id));
  });

  test("due pending checkout is omitted without performing expiry writes", async () => {
    const buyer = await f.actor(), shop = await f.shop(), item = await f.product(shop);
    const pending = await f.checkout(buyer, [{ product: item }], false);
    assert.equal((await overview(buyer)).activeOrders.total, 1);
    await db.checkoutOrder.update({ where: { id: pending.created.checkoutId }, data: { expiresAt: new Date() } });
    const before = await f.businessState(pending.created.checkoutId);
    const data = await overview(buyer);
    assert.deepEqual(data.activeOrders, { total: 0, items: [] }); assert.deepEqual(data.recentOrders, { total: 0, items: [] });
    assert.equal(await f.businessState(pending.created.checkoutId), before);
    assert.equal((await db.checkoutOrder.findUniqueOrThrow({ where: { id: pending.created.checkoutId } })).status, "PENDING_PAYMENT");
  });

  test("review opportunities deduplicate Product lifetime slots, preserve StoreOrder slots and exclude hidden/deleted slots", async () => {
    const buyer = await f.actor(), shop = await f.shop(), item = await f.product(shop), admin = await f.actor("ADMIN");
    const first = await f.purchased({ buyer, seller: shop, item }), second = await f.purchased({ buyer, seller: shop, item });
    let data = await overview(buyer);
    assert.equal(data.eligibleReviews.total, 3); // One Product slot, two StoreOrder slots.
    assert.equal(data.eligibleReviews.items.filter(row => row.type === "PRODUCT_REVIEW").length, 1);
    const productReview = await f.productReview(first), storeReview = await f.storeReview(first);
    await f.mutate("delete", `/product-reviews/${productReview.id}`, buyer, { expectedVersion: 0 }).expect(200);
    await f.post(`/admin/reviews/${storeReview.id}/hide`, admin, { type: "STORE_REVIEW", expectedVersion: 0, reason: "Isolated hidden review" }).expect(200);
    await db.product.update({ where: { id: item.id }, data: { publicationStatus: "ARCHIVED", name: "Private current product name" } });
    await db.store.update({ where: { id: shop.store.id }, data: { name: "Private current store name", status: "BLOCKED", blockedAt: new Date() } });
    data = await overview(buyer);
    assert.equal(data.eligibleReviews.total, 1); assert.equal(data.eligibleReviews.items[0]?.type, "STORE_REVIEW");
    assert.equal(data.eligibleReviews.items[0]?.storeOrderId, second.order.id);
    assert.equal(data.eligibleReviews.items[0]?.href, `/orders/${second.order.id}`);
    assert.notEqual(data.eligibleReviews.items[0]?.targetName, "Private current store name");
  });

  test("REFUNDED order offers a Store review only; CANCELLED order offers neither review", async () => {
    const buyer = await f.actor(), shop = await f.shop(), item = await f.product(shop), admin = await f.actor("ADMIN");
    const refunded = await f.purchased({ buyer, seller: shop, item, completed: false });
    const dispute = (await f.post(`/orders/${refunded.order.id}/disputes`, buyer,
      { expectedVersion: refunded.order.version, reason: "NOT_RECEIVED", description: "Isolated refund" }).expect(201)).body.data;
    await f.post(`/admin/disputes/${dispute.disputeId}/resolve`, admin, { expectedVersion: dispute.version,
      decision: "BUYER", returnRequired: false, decisionReason: "Refund without physical return" }).expect(200);
    const cancelled = await f.checkout(buyer, [{ product: item }]);
    const order = cancelled.read.storeOrders[0]!;
    await f.post(`/orders/${order.id}/cancel`, buyer, { expectedVersion: order.version, reason: "BUYER_CHANGED_MIND" }).expect(200);
    const data = await overview(buyer);
    assert.equal(data.eligibleReviews.total, 1); assert.equal(data.eligibleReviews.items[0]?.type, "STORE_REVIEW");
    assert.equal(data.eligibleReviews.items[0]?.storeOrderId, refunded.order.id);
    assert.equal(data.activeOrders.total, 0); assert.equal(data.openDisputes.total, 0);
  });
});
