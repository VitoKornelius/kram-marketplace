import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, describe, test } from "node:test";
import type { PoolClient } from "pg";
import request from "supertest";
import type { StoreDesign, StoreSectionDraft, Storefront, StorefrontPreview, StoreReviewPage } from "@marketplace/shared";
import type { CatalogCard, CatalogResult } from "../src/catalog/types.js";
import { capturePayment, createPendingCheckout } from "./helpers/commerce-fixtures.js";
import { poolForTests } from "./helpers/db-fixtures.js";
import { deactivateFixtureCategories } from "./helpers/fixture-cleanup.js";

const target = process.env.DATABASE_TEST_URL;
if (target) assert.match(new URL(target).pathname, /(?:^|[_/-])test(?:ing)?(?:$|[_-])/i,
  "Review catalog fixtures require an isolated test database");
process.env.DATABASE_URL = target ?? "postgresql://test:test@127.0.0.1:1/reviews_catalog_test";
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "reviews-catalog-isolated-tests-only-".repeat(4);
process.env.APP_ORIGIN = "http://localhost:8088";
process.env.LOG_LEVEL = "silent";
const { createApp } = await import("../src/app.js");
const { db } = await import("../src/db.js");
const { signAccess } = await import("../src/auth/crypto.js");
const { parseCatalogQuery } = await import("../src/catalog/validation.js");
const { ApiError } = await import("../src/errors.js");
const pool = poolForTests();
const app = createApp({ credentialLimit: 1000, mailer: async () => {} });
const ownerIds: string[] = [], categoryIds: string[] = [];
type Query = Record<string, string>;
type ProductSeed = { rating?: number; stock?: number };
type Fixture = Awaited<ReturnType<typeof fixture>>;

async function committed<T>(operation: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool!.connect();
  try {
    await client.query("BEGIN");
    const result = await operation(client);
    await client.query("COMMIT");
    return result;
  } catch (error) { await client.query("ROLLBACK"); throw error; }
  finally { client.release(); }
}

// One owned completed order contains all products in the page-boundary fixture.
// Extra items and totals are established before payment freezes the snapshots.
async function fixture(seeds: ProductSeed[] = [{}]) {
  assert.ok(seeds.length);
  return committed(async client => {
    const checkout = await createPendingCheckout(client, 1), order = checkout.orders[0]!;
    ownerIds.push(order.userId); categoryIds.push(order.categoryId);
    const products = seeds.map((seed, index) => ({ ...seed, id: index ? randomUUID() : order.productId,
      itemId: index ? randomUUID() : order.itemId, reviewId: randomUUID(), index }));
    const extra = JSON.stringify(products.slice(1));
    await client.query(`INSERT INTO "Product" ("id","storeId","categoryId","name","slug","description",
      "priceMinor","stockQuantity","publicationStatus","publishedAt","updatedAt")
      SELECT x.id,$2,$3,'Review catalog product','review-'||x.id,'Fixture',10,COALESCE(x.stock,10),
      'ACTIVE','2026-01-01',now() FROM jsonb_to_recordset($1::jsonb) AS x(id uuid,stock integer)`, [extra, order.storeId, order.categoryId]);
    await client.query(`INSERT INTO "SkuRegistry" ("id","storeId","sku","productId")
      SELECT gen_random_uuid(),$2,'REVIEW-'||upper(x.id::text),x.id FROM jsonb_to_recordset($1::jsonb) AS x(id uuid)`, [extra, order.storeId]);
    await client.query(`INSERT INTO "OrderItem" ("id","storeOrderId","storeId","productId","productName","productSlug",
      "regularUnitPriceMinor","unitPriceMinor","discountMinor","quantity","lineTotalMinor")
      SELECT x."itemId",$2,$3,p."id",p."name",p."slug",10,10,0,1,10
      FROM jsonb_to_recordset($1::jsonb) AS x(id uuid,"itemId" uuid) JOIN "Product" p ON p."id"=x.id`, [extra, order.orderId, order.storeId]);
    order.amount = BigInt(products.length * 10); order.fee = (order.amount * 500n + 5000n) / 10000n;
    checkout.total = order.amount;
    await client.query(`UPDATE "StoreOrder" SET "itemsSubtotalMinor"=$2,"platformFeeMinor"=$3,"sellerAmountMinor"=$4 WHERE "id"=$1`,
      [order.orderId, order.amount.toString(), order.fee.toString(), (order.amount - order.fee).toString()]);
    await client.query(`UPDATE "CheckoutOrder" SET "totalAmountMinor"=$2 WHERE "id"=$1`, [checkout.checkoutId, checkout.total.toString()]);
    await client.query(`UPDATE "Payment" SET "totalAmountMinor"=$2 WHERE "id"=$1`, [checkout.paymentId, checkout.total.toString()]);
    await capturePayment(client, checkout);
    await client.query(`UPDATE "StoreOrder" SET "status"='COMPLETED',"completedAt"=now() WHERE "id"=$1`, [order.orderId]);
    await client.query(`UPDATE "PaymentAllocation" SET "status"='RELEASED',"releasedAt"=now() WHERE "id"=$1`, [order.allocationId]);
    await client.query(`UPDATE "Product" SET "stockQuantity"=COALESCE(x.stock,10),"publishedAt"='2026-01-01'
      FROM jsonb_to_recordset($1::jsonb) AS x(id uuid,stock integer) WHERE "Product"."id"=x.id`, [JSON.stringify(products)]);
    await client.query(`INSERT INTO "ProductReview" ("id","userId","productId","verifiedOrderItemId","rating","comment","updatedAt")
      SELECT x."reviewId",$2,x.id,x."itemId",x.rating,'Catalog product review',now()
      FROM jsonb_to_recordset($1::jsonb) AS x(id uuid,"itemId" uuid,"reviewId" uuid,rating integer) WHERE x.rating IS NOT NULL`,
    [JSON.stringify(products), checkout.buyerId]);
    const { rows } = await client.query<{ slug: string }>(`SELECT "slug" FROM "Store" WHERE "id"=$1`, [order.storeId]);
    return { ...order, buyerId: checkout.buyerId, products, slug: rows[0]!.slug };
  });
}

type ReviewSeed = { productId?: string; rating?: number; overall?: number; communication?: number; speed?: number; service?: number;
  status?: "PUBLISHED" | "HIDDEN" | "USER_DELETED"; comment?: string };
// Set-based completed purchases give each review genuine immutable provenance.
// This avoids hundreds of HTTP checkouts and retains all lifetime unique keys.
async function reviews(f: Fixture, seeds: ReviewSeed[]) {
  const rows = seeds.map((seed, index) => ({ ...seed, productId: seed.productId ?? f.productId,
    buyerId: randomUUID(), checkoutId: randomUUID(), paymentId: randomUUID(), orderId: randomUUID(), itemId: randomUUID(),
    productReviewId: randomUUID(), storeReviewId: randomUUID(), status: seed.status ?? "PUBLISHED",
    comment: seed.comment ?? `Review ${index}`, createdAt: new Date(Date.UTC(2026, 0, 2, 0, 0, index)).toISOString() }));
  const input = JSON.stringify(rows);
  const source = `jsonb_to_recordset($1::jsonb) AS x("buyerId" uuid,"checkoutId" uuid,"paymentId" uuid,"orderId" uuid,
    "itemId" uuid,"productId" uuid,"productReviewId" uuid,"storeReviewId" uuid,rating integer,overall integer,
    communication integer,speed integer,service integer,status text,comment text,"createdAt" timestamptz)`;
  await committed(async client => {
    await client.query(`INSERT INTO "User" ("id","email","passwordHash","firstName","lastName","updatedAt")
      SELECT x."buyerId",'review-'||x."buyerId"||'@example.invalid','unused-fixture','Review','Buyer',now() FROM ${source}`, [input]);
    await client.query(`INSERT INTO "CheckoutOrder" ("id","buyerId","totalAmountMinor","idempotencyKey","expiresAt","updatedAt")
      SELECT x."checkoutId",x."buyerId",10,'review-'||x."checkoutId",now()+interval '1 hour',now() FROM ${source}`, [input]);
    await client.query(`INSERT INTO "StoreOrder" ("id","publicNumber","checkoutOrderId","sequenceNumber","storeId","buyerId",
      "itemsSubtotalMinor","commissionRateBps","platformFeeMinor","sellerAmountMinor","updatedAt")
      SELECT x."orderId",'review-'||x."orderId",x."checkoutId",1,$2,x."buyerId",10,500,1,9,now() FROM ${source}`, [input, f.storeId]);
    await client.query(`INSERT INTO "OrderItem" ("id","storeOrderId","storeId","productId","productName","productSlug",
      "regularUnitPriceMinor","unitPriceMinor","discountMinor","quantity","lineTotalMinor")
      SELECT x."itemId",x."orderId",$2,p."id",p."name",p."slug",10,10,0,1,10 FROM ${source}
      JOIN "Product" p ON p."id"=x."productId"`, [input, f.storeId]);
    await client.query(`INSERT INTO "Payment" ("id","checkoutOrderId","totalAmountMinor","idempotencyKey","status","paidAt","updatedAt")
      SELECT x."paymentId",x."checkoutId",10,'review-'||x."paymentId",'PAID',now(),now() FROM ${source}`, [input]);
    await client.query(`UPDATE "CheckoutOrder" SET "status"='PAID',"paidAt"=now(),"successfulPaymentId"=x."paymentId"
      FROM ${source} WHERE "CheckoutOrder"."id"=x."checkoutId"`, [input]);
    await client.query(`UPDATE "StoreOrder" SET "status"='COMPLETED',"completedAt"=now()
      FROM ${source} WHERE "StoreOrder"."id"=x."orderId"`, [input]);
    await client.query(`INSERT INTO "PaymentAllocation" ("id","paymentId","storeOrderId","storeId","checkoutOrderId",
      "grossAmountMinor","commissionRateBps","platformFeeMinor","sellerAmountMinor","status","heldAt","releasedAt","updatedAt")
      SELECT gen_random_uuid(),x."paymentId",x."orderId",$2,x."checkoutId",10,500,1,9,'RELEASED',now(),now(),now() FROM ${source}`, [input, f.storeId]);
    await client.query(`INSERT INTO "ProductReview" ("id","userId","productId","verifiedOrderItemId","rating","comment","status","createdAt","updatedAt")
      SELECT x."productReviewId",x."buyerId",x."productId",x."itemId",x.rating,x.comment,x.status::"ReviewStatus",x."createdAt",now()
      FROM ${source} WHERE x.rating IS NOT NULL`, [input]);
    await client.query(`INSERT INTO "StoreReview" ("id","userId","storeId","storeOrderId","overallRating","communicationRating",
      "processingSpeedRating","serviceRating","comment","status","createdAt","updatedAt")
      SELECT x."storeReviewId",x."buyerId",$2,x."orderId",x.overall,COALESCE(x.communication,1),COALESCE(x.speed,2),COALESCE(x.service,3),
      x.comment,x.status::"ReviewStatus",x."createdAt",now() FROM ${source} WHERE x.overall IS NOT NULL`, [input, f.storeId]);
  });
  return rows;
}

async function bearer(userId: string) {
  const session = await db.authSession.create({ data: { userId, refreshTokenHash: randomUUID().replaceAll("-", "") + randomUUID().replaceAll("-", ""),
    expiresAt: new Date(Date.now() + 3600000) } });
  return `Bearer ${await signAccess(userId, session.id)}`;
}
function mutate(method: "post" | "patch" | "delete", path: string, auth: string, body: object) {
  return request(app)[method](`/api/v1${path}`).set("Authorization", auth).set("Origin", process.env.APP_ORIGIN!)
    .set("Idempotency-Key", randomUUID()).send(body);
}
async function catalog(query: Query): Promise<CatalogResult> {
  return (await request(app).get(`/api/v1/products?${new URLSearchParams(query)}`).expect(200)).body.data;
}
const ids = (result: CatalogResult) => result.items.map(item => item.id);
const reviewSection = (limit: number, isVisible = true): StoreSectionDraft => ({ id: randomUUID(), position: 0,
  type: "STORE_REVIEWS", isVisible, config: { title: "Reviews", limit, showAll: true } });
const featured = (productIds: string[]): StoreSectionDraft => ({ id: randomUUID(), position: 0, type: "FEATURED_PRODUCTS", isVisible: true,
  config: { title: "Selected", source: { type: "MANUAL", productIds }, limit: 24, itemsPerRow: 3, showAll: true } });
async function design(f: Fixture, sections: StoreSectionDraft[], publish = true) {
  const auth = await bearer(f.userId);
  let draft: StoreDesign = (await mutate("post", "/seller/store/designs/draft", auth, { expectedPublishedDesignId: null }).expect(201)).body.data;
  draft = (await mutate("patch", `/seller/store/designs/${draft.id}`, auth, { expectedRevision: draft.revision,
    configVersion: draft.configVersion, template: draft.template, globalConfig: draft.globalConfig,
    sections: sections.map((section, position) => ({ ...section, position })) }).expect(200)).body.data;
  if (publish) await mutate("post", `/seller/store/designs/${draft.id}/publish`, auth,
    { expectedRevision: draft.revision, configVersion: 1, expectedPublishedDesignId: null }).expect(200);
  return { draft, auth };
}
async function home(f: Fixture): Promise<Storefront<CatalogCard>> {
  return (await request(app).get(`/api/v1/stores/${f.slug}`).expect(200)).body.data;
}
async function admin() {
  const row = await db.user.create({ data: { email: `review-admin-${randomUUID()}@example.invalid`, firstName: "Review", lastName: "Admin",
    passwordHash: "unused-fixture", role: "ADMIN" } });
  return bearer(row.id);
}

after(async () => {
  try {
    if (target) {
      if (ownerIds.length) await db.user.updateMany({ where: { id: { in: ownerIds } }, data: { status: "BLOCKED",
        blockedAt: new Date(), blockedReason: "Completed independent review catalog fixtures" } });
      await deactivateFixtureCategories(db, categoryIds);
    }
  } finally { await db.$disconnect(); await pool?.end(); }
});

describe("review catalog canonical query contract", () => {
  test("accepts all five canonical thresholds independently and together with rating sort", () => {
    for (let score = 1; score <= 5; score++) {
      const parsed = parseCatalogQuery(`/api/v1/products?productRatingMin=${score}&storeRatingMin=${6 - score}&sort=rating_desc`);
      assert.equal(parsed.productRatingMin, score); assert.equal(parsed.storeRatingMin, 6 - score); assert.equal(parsed.sort, "rating_desc");
    }
    assert.equal(parseCatalogQuery("/api/v1/products?productRatingMin=4").storeRatingMin, null);
    assert.equal(parseCatalogQuery("/api/v1/products?storeRatingMin=4").productRatingMin, null);
  });
  test("rejects duplicates, nested fields and noncanonical rating representations without coercion", () => {
    const invalid = (raw: string) => assert.throws(() => parseCatalogQuery(`/api/v1/products?${raw}`),
      error => error instanceof ApiError && error.status === 400 && error.code === "VALIDATION_ERROR");
    for (const key of ["productRatingMin", "storeRatingMin"]) {
      for (const value of ["0", "6", "-1", "04", "4.0", "3.5", "4e0", "NaN", "Infinity", "true", "", " 4", "4 ", "+4", "٤", '"4"']) {
        invalid(`${key}=${encodeURIComponent(value)}`);
      }
      invalid(`${key}=4&${key}=4`); invalid(`${key}=4&%${key.charCodeAt(0).toString(16)}${key.slice(1)}=5`);
      invalid(`${key}[]=4`); invalid(`${key}[min]=4`); invalid(`${key}=%FF`); invalid(`${key}=%`);
    }
  });
});

describe("independent verified ratings across catalog, details and storefront", { skip: !target, concurrency: false }, () => {
  test("threshold filters precede count and both sides of the 24-card page boundary", async () => {
    const f = await fixture(Array.from({ length: 53 }, (_, index) => ({ rating: index < 28 ? 2 : 5 })));
    // Put every nonmatch ahead of every match in the ordinary newest order.
    await db.product.updateMany({ where: { id: { in: f.products.slice(0, 28).map(product => product.id) } }, data: { publishedAt: new Date("2026-02-01") } });
    const first = await catalog({ storeId: f.storeId, productRatingMin: "4" });
    const second = await catalog({ storeId: f.storeId, productRatingMin: "4", page: "2" });
    const beyond = await catalog({ storeId: f.storeId, productRatingMin: "4", page: "3" });
    const expected = f.products.slice(28).map(product => product.id).sort();
    assert.deepEqual(first.pagination, { page: 1, pageSize: 24, total: 25, totalPages: 2 });
    assert.deepEqual(ids(first), expected.slice(0, 24)); assert.deepEqual(ids(second), expected.slice(24));
    assert.equal(second.pagination.total, 25); assert.deepEqual(ids(beyond), []); assert.equal(beyond.pagination.total, 25);
    assert.ok([...first.items, ...second.items].every(card => card.rating === 5 && card.reviewCount === 1));
  });

  test("exact 3.995 averages fail threshold 4 and sort below exact 4 even though both DTOs round to 4", async () => {
    const f = await fixture([{}, { rating: 4 }]);
    await reviews(f, Array.from({ length: 200 }, (_, index) => ({ rating: index ? 4 : 3, overall: index ? 4 : 3 })));
    const sorted = await catalog({ storeId: f.storeId, sort: "rating_desc" });
    assert.deepEqual(ids(sorted), [f.products[1]!.id, f.productId]);
    assert.deepEqual(sorted.items.map(card => [card.rating, card.reviewCount]), [[4, 1], [4, 200]]);
    assert.ok(sorted.items.every(card => card.store.rating === 4 && card.store.reviewCount === 200));
    assert.deepEqual(ids(await catalog({ storeId: f.storeId, productRatingMin: "4" })), [f.products[1]!.id]);
    assert.deepEqual(ids(await catalog({ storeId: f.storeId, storeRatingMin: "4" })), []);
    const detail = (await request(app).get(`/api/v1/products/${f.productId}`).expect(200)).body.data;
    assert.equal(detail.product.reviewSummary.averageRating, 4); assert.equal(detail.product.reviewCount, 200);
  });

  test("rating ordering is availability first, exact mean, count, UUID, with unrated last within availability", async () => {
    const f = await fixture([{ rating: 4 }, { rating: 4 }, { rating: 4 }, {}, { rating: 5, stock: 0 }]);
    await reviews(f, [{ productId: f.products[2]!.id, rating: 4 }]);
    const tied = [f.products[0]!.id, f.products[1]!.id].sort();
    const result = await catalog({ storeId: f.storeId, sort: "rating_desc" });
    assert.deepEqual(ids(result), [f.products[2]!.id, ...tied, f.products[3]!.id, f.products[4]!.id]);
    assert.equal(result.items[3]!.rating, null); assert.equal(result.items[3]!.reviewCount, 0);
    assert.equal(result.items[4]!.availability, "OUT_OF_STOCK");
  });

  test("product and store thresholds are independent AND predicates and each excludes its own unrated target", async () => {
    const a = await fixture([{ rating: 5 }, { rating: 2 }, {}]);
    const b = await fixture([{ rating: 5 }, { rating: 2 }, {}]);
    const c = await fixture([{ rating: 5 }]);
    const marker = `rating-and-${randomUUID()}`;
    await db.product.updateMany({ where: { storeId: { in: [a.storeId, b.storeId, c.storeId] } }, data: { name: marker } });
    await reviews(a, [{ overall: 2, communication: 5, speed: 5, service: 5 }]);
    await reviews(b, [{ overall: 5, communication: 1, speed: 1, service: 1 }]);
    const sortedIds = (result: CatalogResult) => ids(result).sort();
    assert.deepEqual(sortedIds(await catalog({ q: marker, productRatingMin: "4" })), [a.productId, b.productId, c.productId].sort());
    assert.deepEqual(sortedIds(await catalog({ q: marker, storeRatingMin: "4" })), b.products.map(product => product.id).sort());
    assert.deepEqual(ids(await catalog({ q: marker, productRatingMin: "4", storeRatingMin: "4" })), [b.productId]);
    assert.equal((await catalog({ storeId: c.storeId })).items[0]!.store.rating, null);
  });

  test("product edit, hide, restore and delete update card, detail and builder cards on the next read", async () => {
    const f = await fixture([{ rating: 1 }]), [second] = await reviews(f, [{ rating: 5 }]);
    await design(f, [featured([f.productId])]);
    const buyer = await bearer(f.buyerId), moderator = await admin();
    const versions = await db.product.findUniqueOrThrow({ where: { id: f.productId }, select: { version: true } });
    async function check(average: number | null, count: number, distribution: number[]) {
      const card = (await catalog({ storeId: f.storeId })).items[0]!;
      const detail = (await request(app).get(`/api/v1/products/${f.productId}`).expect(200)).body.data.product;
      const projected = (await home(f)).sections[0]!.products[0]!;
      for (const item of [card, detail, projected]) { assert.equal(item.rating, average); assert.equal(item.reviewCount, count); }
      assert.deepEqual(Object.values(detail.reviewSummary.distribution), distribution);
    }
    await check(3, 2, [1, 0, 0, 0, 1]);
    await mutate("patch", `/product-reviews/${f.products[0]!.reviewId}`, buyer, { expectedVersion: 0, rating: 4 }).expect(200);
    await check(4.5, 2, [0, 0, 0, 1, 1]);
    await mutate("post", `/admin/reviews/${second!.productReviewId}/hide`, moderator, { type: "PRODUCT_REVIEW", expectedVersion: 0, reason: "Hide fixture" }).expect(200);
    await check(4, 1, [0, 0, 0, 1, 0]);
    await mutate("post", `/admin/reviews/${second!.productReviewId}/restore`, moderator, { type: "PRODUCT_REVIEW", expectedVersion: 1, reason: "Restore fixture" }).expect(200);
    await check(4.5, 2, [0, 0, 0, 1, 1]);
    await mutate("delete", `/product-reviews/${f.products[0]!.reviewId}`, buyer, { expectedVersion: 1 }).expect(200);
    await check(5, 1, [0, 0, 0, 0, 1]);
    await mutate("post", `/admin/reviews/${second!.productReviewId}/hide`, moderator, { type: "PRODUCT_REVIEW", expectedVersion: 2, reason: "Last visible fixture" }).expect(200);
    await check(null, 0, [0, 0, 0, 0, 0]);
    assert.deepEqual(await db.product.findUniqueOrThrow({ where: { id: f.productId }, select: { version: true } }), versions);
  });

  test("store mutation summaries use overall only and preserve independent criteria, distribution and Store version", async () => {
    const f = await fixture([{ rating: 5 }]);
    const [first, second] = await reviews(f, [{ overall: 1, communication: 2, speed: 3, service: 4 }, { overall: 5, communication: 4, speed: 1, service: 2 }]);
    await design(f, [reviewSection(1)]);
    const buyer = await bearer(first!.buyerId), moderator = await admin();
    const original = await db.store.findUniqueOrThrow({ where: { id: f.storeId }, select: { version: true } });
    async function check(overall: number | null, count: number, criteria: (number | null)[], distribution: number[]) {
      const card = (await catalog({ storeId: f.storeId })).items[0]!.store;
      const detail = (await request(app).get(`/api/v1/products/${f.productId}`).expect(200)).body.data.store;
      const storefront = await home(f), projected = storefront.sections[0]!.reviews;
      const page: StoreReviewPage = (await request(app).get(`/api/v1/stores/${f.slug}/reviews?page=100&pageSize=1`).expect(200)).body.data;
      for (const item of [card, detail, storefront.store, projected]) { assert.equal(item.rating, overall); assert.equal(item.reviewCount, count); }
      assert.deepEqual([page.summary.averageCommunicationRating, page.summary.averageProcessingSpeedRating, page.summary.averageServiceRating], criteria);
      assert.deepEqual(Object.values(page.summary.distribution), distribution);
      assert.equal(page.pagination.totalItems, count); assert.deepEqual(page.items, []);
    }
    await check(3, 2, [3, 2, 3], [1, 0, 0, 0, 1]);
    await mutate("patch", `/store-reviews/${first!.storeReviewId}`, buyer, { expectedVersion: 0, overallRating: 4, serviceRating: 5 }).expect(200);
    await check(4.5, 2, [3, 2, 3.5], [0, 0, 0, 1, 1]);
    await mutate("post", `/admin/reviews/${second!.storeReviewId}/hide`, moderator, { type: "STORE_REVIEW", expectedVersion: 0, reason: "Hide fixture" }).expect(200);
    await check(4, 1, [2, 3, 5], [0, 0, 0, 1, 0]);
    await mutate("post", `/admin/reviews/${second!.storeReviewId}/restore`, moderator, { type: "STORE_REVIEW", expectedVersion: 1, reason: "Restore fixture" }).expect(200);
    await check(4.5, 2, [3, 2, 3.5], [0, 0, 0, 1, 1]);
    await mutate("delete", `/store-reviews/${first!.storeReviewId}`, buyer, { expectedVersion: 1 }).expect(200);
    await check(5, 1, [4, 1, 2], [0, 0, 0, 0, 1]);
    await mutate("post", `/admin/reviews/${second!.storeReviewId}/hide`, moderator, { type: "STORE_REVIEW", expectedVersion: 2, reason: "Last visible fixture" }).expect(200);
    await check(null, 0, [null, null, null], [0, 0, 0, 0, 0]);
    assert.deepEqual(await db.store.findUniqueOrThrow({ where: { id: f.storeId }, select: { version: true } }), original);
  });

  test("published negative reviews still count after author blocking while hidden and deleted reviews do not", async () => {
    const f = await fixture();
    const rows = await reviews(f, [{ rating: 1, overall: 2 }, { rating: 5, overall: 5, status: "HIDDEN" }, { rating: 5, overall: 5, status: "USER_DELETED" }]);
    await db.user.update({ where: { id: rows[0]!.buyerId }, data: { status: "BLOCKED", blockedAt: new Date(), blockedReason: "Fixture account blocked" } });
    const result = await catalog({ storeId: f.storeId });
    assert.deepEqual(result.items.map(card => [card.rating, card.reviewCount, card.store.rating, card.store.reviewCount]), [[1, 1, 2, 1]]);
    assert.deepEqual(ids(await catalog({ storeId: f.storeId, productRatingMin: "2" })), []);
    await design(f, [reviewSection(6)]);
    const storefront = await home(f);
    assert.equal(storefront.sections[0]!.reviews.items.length, 1);
    assert.equal(storefront.sections[0]!.reviews.items[0]!.id, rows[0]!.storeReviewId);
  });

  test("repeated StoreReviews limits 1 and 6 share latest published rows and suppress hidden replies", async () => {
    const f = await fixture();
    const rows = await reviews(f, [...Array.from({ length: 7 }, (_, index) => ({ overall: 5, comment: `Public ${index}` })),
      { overall: 1, status: "HIDDEN", comment: "SECRET HIDDEN REVIEW" }, { overall: 1, status: "USER_DELETED", comment: "SECRET DELETED REVIEW" }]);
    await db.reviewReply.create({ data: { storeId: f.storeId, repliedByUserId: f.userId, storeReviewId: rows[6]!.storeReviewId, content: "Visible reply" } });
    await db.reviewReply.create({ data: { storeId: f.storeId, repliedByUserId: f.userId, storeReviewId: rows[5]!.storeReviewId,
      content: "SECRET HIDDEN REPLY", status: "HIDDEN" } });
    await design(f, [reviewSection(1), reviewSection(6), reviewSection(6, false)]);
    const storefront = await home(f), small = storefront.sections[0]!.reviews, large = storefront.sections[1]!.reviews;
    assert.equal(storefront.sections.length, 2); assert.equal(small.items.length, 1); assert.equal(large.items.length, 6);
    assert.deepEqual(small.items, large.items.slice(0, 1));
    assert.deepEqual(large.items.map(item => item.id), rows.slice(1, 7).reverse().map(row => row.storeReviewId));
    assert.equal(large.reviewCount, 7); assert.equal(large.rating, 5); assert.equal(storefront.store.reviewCount, 7);
    assert.equal(large.items[0]!.reply?.content, "Visible reply"); assert.equal(large.items[1]!.reply, null);
    assert.equal(storefront.sections[0]!.showAllHref, `/store/${f.slug}/reviews`);
    assert.doesNotMatch(JSON.stringify(storefront), /SECRET|storeOrderId|verifiedOrderItemId|moderationReason|moderatedByAdminId|repliedByUserId/);
  });

  test("saved owner preview uses the same public projection and never exposes hidden or deleted buyer content", async () => {
    const f = await fixture();
    const rows = await reviews(f, [{ overall: 4, comment: "Preview public" }, { overall: 1, status: "HIDDEN", comment: "SECRET PREVIEW HIDDEN" },
      { overall: 1, status: "USER_DELETED", comment: "SECRET PREVIEW DELETED" }]);
    await db.reviewReply.create({ data: { storeId: f.storeId, repliedByUserId: f.userId, storeReviewId: rows[0]!.storeReviewId,
      content: "SECRET PREVIEW REPLY", status: "HIDDEN" } });
    const { draft, auth } = await design(f, [reviewSection(1), reviewSection(6)], false);
    const preview: StorefrontPreview<CatalogCard> = (await request(app).get(`/api/v1/seller/store/designs/${draft.id}/preview`).set("Authorization", auth).expect(200)).body.data;
    assert.equal(preview.store.rating, 4); assert.equal(preview.store.reviewCount, 1);
    assert.deepEqual(preview.sections.map(section => section.reviews.items.map(item => item.id)), [[rows[0]!.storeReviewId], [rows[0]!.storeReviewId]]);
    assert.equal(preview.sections[0]!.reviews.items[0]!.reply, null);
    assert.doesNotMatch(JSON.stringify(preview), /SECRET|storeOrderId|moderationReason/);
  });

  test("store headline summary is available without any visible StoreReviews section", async () => {
    const f = await fixture();
    await reviews(f, [{ overall: 5, communication: 1, speed: 1, service: 1 }]);
    await design(f, [reviewSection(6, false)]);
    const storefront = await home(f);
    assert.deepEqual(storefront.sections, []); assert.equal(storefront.store.rating, 5); assert.equal(storefront.store.reviewCount, 1);
  });

  test("rating filters that empty an existing public store or collection return 200 rather than hiding its scope", async () => {
    const f = await fixture([{ rating: 2 }]);
    await reviews(f, [{ overall: 2 }]);
    const collection = await db.collection.create({ data: { storeId: f.storeId, name: "Rated scope", slug: `review-${randomUUID()}`, status: "ACTIVE",
      products: { create: { productId: f.productId, position: 0 } } } });
    for (const filter of ["productRatingMin=4", "storeRatingMin=4", "productRatingMin=4&storeRatingMin=4"]) {
      const scoped = (await request(app).get(`/api/v1/stores/${f.slug}/products?${filter}`).expect(200)).body.data;
      assert.deepEqual(scoped.items, []); assert.equal(scoped.pagination.total, 0); assert.equal(scoped.context.store.id, f.storeId);
      const detail = (await request(app).get(`/api/v1/stores/${f.slug}/collections/${collection.slug}?${filter}`).expect(200)).body.data;
      assert.equal(detail.collection.id, collection.id); assert.deepEqual(detail.catalog.items, []); assert.equal(detail.catalog.pagination.total, 0);
      const global = await catalog({ storeId: f.storeId, collectionId: collection.id, productRatingMin: "4" });
      assert.equal(global.context.collection?.id, collection.id); assert.deepEqual(global.items, []);
    }
  });

  test("rating joins retain same-variant price/stock filtering and explicit builder product order", async () => {
    const f = await fixture([{ rating: 5 }, { rating: 3 }, { rating: 4 }]);
    const variantProduct = await db.$transaction(async tx => {
      const product = await tx.product.create({ data: { storeId: f.storeId, categoryId: f.categoryId, name: "Rated variant", slug: `review-${randomUUID()}`,
        description: "Fixture", priceMinor: 100n, stockQuantity: null, hasVariants: true, publicationStatus: "ACTIVE", publishedAt: new Date("2026-01-01") } });
      const axis = await tx.productOption.create({ data: { productId: product.id, name: "Size", position: 0,
        values: { create: [{ label: "Small", value: "small", position: 0 }, { label: "Large", value: "large", position: 1 }] } },
      include: { values: { orderBy: { position: "asc" } } } });
      for (const [index, value] of axis.values.entries()) {
        const variant = await tx.productVariant.create({ data: { productId: product.id, storeId: f.storeId,
          combinationKey: value.id, stockQuantity: index ? 4 : 0, priceOverrideMinor: index ? 500n : 100n,
          optionValues: { create: { productOptionId: axis.id, optionValueId: value.id } } } });
        await tx.skuRegistry.create({ data: { storeId: f.storeId, variantId: variant.id, sku: `REVIEW-${variant.id.toUpperCase()}` } });
      }
      return product;
    });
    await reviews(f, [{ productId: variantProduct.id, rating: 5 }, { productId: variantProduct.id, rating: 3 }]);
    const unfiltered = (await catalog({ storeId: f.storeId })).items.find(card => card.id === variantProduct.id)!;
    assert.equal(unfiltered.matchingVariantCount, 2); assert.equal(unfiltered.rating, 4); assert.equal(unfiltered.reviewCount, 2);
    const impossible = await catalog({ storeId: f.storeId, productRatingMin: "4", inStock: "true", priceFromMinor: "100", priceToMinor: "200" });
    assert.deepEqual(ids(impossible), []);
    const matching = await catalog({ storeId: f.storeId, productRatingMin: "4", inStock: "true", priceFromMinor: "400", priceToMinor: "600" });
    assert.deepEqual(ids(matching), [variantProduct.id]); assert.equal(matching.items[0]!.matchingVariantCount, 1);
    assert.equal(matching.items[0]!.rating, 4); assert.equal(matching.items[0]!.reviewCount, 2);
    const manual = [f.products[1]!.id, variantProduct.id, f.products[0]!.id, f.products[2]!.id];
    await design(f, [featured(manual)]);
    assert.deepEqual((await home(f)).sections[0]!.products.map(product => product.id), manual);
  });
});
