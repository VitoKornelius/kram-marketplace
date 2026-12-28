import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, describe, test } from "node:test";
import request from "supertest";
import type { FavoriteItem, FavoriteList, FavoriteSort, FavoriteSummary } from "@marketplace/shared";
import type { CatalogCard } from "../src/catalog/types.js";
import type { Prisma } from "../src/generated/prisma/client.js";
import { deactivateFixtureCategories } from "./helpers/fixture-cleanup.js";
import { holdFulfillmentLock, waitForFulfillmentBlock } from "./helpers/fulfillment-fixtures.js";
import { reviewsFixtures } from "./helpers/reviews-fixtures.js";

const testDatabase = process.env.DATABASE_TEST_URL;
if (testDatabase) assert.match(new URL(testDatabase).pathname, /(?:^|[_/-])test(?:ing)?(?:$|[_-])/i,
  "Favorite fixtures require an isolated test database");
process.env.DATABASE_URL = testDatabase ?? "postgresql://test:test@127.0.0.1:1/favorites_test";
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "favorites-integration-only-secret-".repeat(4);
process.env.APP_ORIGIN = "http://localhost:8088";
process.env.LOG_LEVEL = "silent";
const { createApp } = await import("../src/app.js");
const { db } = await import("../src/db.js");
const { signAccess } = await import("../src/auth/crypto.js");
const { parseFavoriteQuery, parseFavoriteSummaryQuery, noFavoriteQuery } = await import("../src/favorites/validation.js");
const app = createApp({ credentialLimit: 1000, mailer: async () => {} });
const prefix = `favorites-${randomUUID().slice(0, 8)}`;
const actors: string[] = [], categories: string[] = [];
type Actor = { id: string; bearer: string; sessionId: string };
type Fixture = Awaited<ReturnType<typeof fixture>>;
const sorts: FavoriteSort[] = ["recent", "price_asc", "price_desc", "rating_desc"];

async function actor(role: "USER" | "ADMIN" = "USER"): Promise<Actor> {
  const user = await db.user.create({ data: { email: `${prefix}-${randomUUID()}@example.invalid`, firstName: "Favorite",
    lastName: "Fixture", passwordHash: "unused-favorite-fixture-hash", role } });
  actors.push(user.id);
  const session = await db.authSession.create({ data: { userId: user.id, refreshTokenHash: randomUUID() + randomUUID(),
    expiresAt: new Date(Date.now() + 3600000) } });
  return { id: user.id, sessionId: session.id, bearer: `Bearer ${await signAccess(user.id, session.id)}` };
}
async function fixture() {
  const owner = await actor(), slug = `${prefix}-${randomUUID()}`;
  const category = await db.category.create({ data: { name: "Favorite category", slug, path: slug, status: "ACTIVE" } });
  categories.push(category.id);
  const store = await db.store.create({ data: { ownerId: owner.id, name: "Крамниця обраного", slug,
    shortDescription: "Isolated favorite fixture", status: "ACTIVE" } });
  return { owner, store, category };
}
async function product(f: Fixture, priceMinor = 10000n, stockQuantity = 5) {
  return db.$transaction(async tx => {
    const row = await tx.product.create({ data: { storeId: f.store.id, categoryId: f.category.id, name: "Публічний товар",
      slug: `${prefix}-${randomUUID()}`, description: "<p>Favorite fixture</p>", priceMinor, stockQuantity,
      publicationStatus: "ACTIVE", publishedAt: new Date("2020-01-01T00:00:00Z") } });
    await tx.skuRegistry.create({ data: { storeId: f.store.id, productId: row.id, sku: `FAV-${row.id.toUpperCase()}` } });
    return row;
  });
}
async function variantProduct(f: Fixture) {
  return db.$transaction(async tx => {
    const row = await tx.product.create({ data: { storeId: f.store.id, categoryId: f.category.id, name: "Товар з варіантами",
      slug: `${prefix}-${randomUUID()}`, description: "<p>Favorite fixture</p>", priceMinor: 9007199254740993n,
      hasVariants: true, stockQuantity: null, publicationStatus: "ACTIVE", publishedAt: new Date() } });
    const option = await tx.productOption.create({ data: { productId: row.id, name: "Колір", position: 0 } });
    const variants = [];
    for (const [position, label] of ["Синій", "Червоний"].entries()) {
      const value = await tx.productOptionValue.create({ data: { productOptionId: option.id, label, value: label, position } });
      const variant = await tx.productVariant.create({ data: { productId: row.id, storeId: f.store.id,
        combinationKey: value.id, stockQuantity: position === 0 ? 0 : 7,
        priceOverrideMinor: position === 0 ? null : 9007199254740995n,
        optionValues: { create: { productOptionId: option.id, optionValueId: value.id } } } });
      await tx.skuRegistry.create({ data: { storeId: f.store.id, variantId: variant.id, sku: `FAV-V-${variant.id.toUpperCase()}` } });
      variants.push(variant);
    }
    return { product: row, variants };
  });
}
function get(as: Actor, suffix = "") { return request(app).get(`/api/v1/favorites${suffix}`).set("Authorization", as.bearer); }
function write(as: Actor, productId: string, method: "put" | "delete" = "put") {
  return request(app)[method](`/api/v1/favorites/${productId}`).set("Authorization", as.bearer).set("Origin", process.env.APP_ORIGIN!);
}
async function list(as: Actor, sort: FavoriteSort = "recent", page = 1): Promise<FavoriteList<CatalogCard>> {
  return (await get(as, `?sort=${sort}&page=${page}`).expect("Cache-Control", "no-store").expect(200)).body.data;
}
async function summary(as: Actor, ids?: string[]): Promise<FavoriteSummary> {
  return (await get(as, `/summary${ids ? `?productIds=${ids.join(",")}` : ""}`).expect("Cache-Control", "no-store").expect(200)).body.data;
}
function publicCard(item: FavoriteItem<CatalogCard>): CatalogCard { assert.equal(item.state, "PUBLIC"); return item.product!; }

after(async () => {
  if (testDatabase) {
    await deactivateFixtureCategories(db, categories);
    await db.authSession.updateMany({ where: { userId: { in: actors } }, data: { revokedAt: new Date() } });
    await db.user.updateMany({ where: { id: { in: actors } }, data: { status: "BLOCKED", blockedAt: new Date(), blockedReason: "Completed isolated favorite fixture" } });
  }
  await db.$disconnect();
});

describe("Favorite strict URL contract", () => {
  test("defaults, UUID normalization, deduplication and offset overflow", () => {
    assert.deepEqual(parseFavoriteQuery("/api/v1/favorites"), { page: 1, sort: "recent" });
    const id = randomUUID();
    assert.deepEqual(parseFavoriteSummaryQuery(`/favorites/summary?productIds=${id.toUpperCase()},${id}`), [id]);
    assert.deepEqual(parseFavoriteSummaryQuery("/favorites/summary"), []);
    for (const value of ["0", "-1", "01", "1.0", "1e2", "", "9007199254740992", "375299968947543"])
      assert.throws(() => parseFavoriteQuery(`/favorites?page=${value}`));
    for (const raw of ["userId=x", "pageSize=24", "page=1&page=1", "page[]=1", "__proto__=x", "sort=unknown", "page=%FF", "page=1&&sort=recent"])
      assert.throws(() => parseFavoriteQuery(`/favorites?${raw}`));
    for (const raw of ["productIds=", "productIds=no", `productIds=${id},`, `productIds=${Array.from({ length: 101 }, () => randomUUID()).join(",")}`, `productIds=${id}&productIds=${id}`])
      assert.throws(() => parseFavoriteSummaryQuery(`/favorites/summary?${raw}`));
    assert.throws(() => noFavoriteQuery("/favorites/id?__proto__=x"));
  });
});

describe("private live Favorite HTTP behavior", { skip: !testDatabase, concurrency: false }, () => {
  test("all routes require ACTIVE identity, strict bodyless input and exact Origin; ADMIN has only an own list", async () => {
    const buyer = await actor(), admin = await actor("ADMIN"), f = await fixture(), p = await product(f);
    for (const path of ["", "/summary", `/${p.id}`]) {
      const response = path.startsWith(`/${p.id}`) ? request(app).put(`/api/v1/favorites${path}`) : request(app).get(`/api/v1/favorites${path}`);
      await response.expect("Cache-Control", "no-store").expect(401);
    }
    await write(buyer, p.id).expect(200);
    assert.deepEqual(await summary(admin, [p.id]), { count: 0, savedProductIds: [] });
    await write(admin, p.id, "delete").expect(200);
    assert.equal((await summary(buyer)).count, 1);
    await write(admin, p.id).expect(200);
    assert.equal((await list(admin)).count, 1);
    for (const query of ["userId", "favoriteId", "variantId", "count", "includeHidden"]) {
      await get(admin, `?${query}=${buyer.id}`).expect(400);
      await get(admin, `/summary?${query}=${buyer.id}`).expect(400);
      await write(admin, `${p.id}?${query}=${buyer.id}`).expect(400);
    }
    for (const body of [{}, { userId: buyer.id }, { variantId: randomUUID() }, { priceMinor: "1" }])
      await write(buyer, p.id).send(body).expect("Cache-Control", "no-store").expect(400);
    await get(buyer).send({}).expect(400);
    await get(buyer, "/summary").send("body").expect(400);
    await write(buyer, p.id).set("Content-Type", "text/plain").send("x").expect(400);
    await write(buyer, p.id).set("Content-Type", "application/json").send("{").expect("Cache-Control", "no-store").expect(400);
    for (const origin of [undefined, "http://localhost:8088/", "https://attacker.invalid"]) {
      const req = request(app).delete(`/api/v1/favorites/${p.id}`).set("Authorization", buyer.bearer);
      if (origin) req.set("Origin", origin);
      await req.expect("Cache-Control", "no-store").expect(403);
    }
    await write(buyer, "not-a-uuid").expect(400);
    await db.user.update({ where: { id: buyer.id }, data: { status: "BLOCKED" } });
    await get(buyer).expect(403); await get(buyer, "/summary").expect(403); await write(buyer, p.id, "delete").expect(403);
    assert.equal(await db.favorite.count({ where: { userId: buyer.id } }), 1);
    await db.authSession.update({ where: { id: admin.sessionId }, data: { createdAt: new Date(0), expiresAt: new Date(1000) } });
    await get(admin).expect(401); await write(admin, p.id).expect(401);
  });

  test("PUT/DELETE are naturally idempotent under concurrency, preserve addedAt and have no unrelated effects", async () => {
    const buyer = await actor(), other = await actor(), f = await fixture(), p = await product(f, 10000n, 0);
    const first = await write(buyer, p.id.toUpperCase()).expect(200);
    assert.deepEqual(first.body.data, { productId: p.id, isFavorite: true, count: 1 });
    const original = await db.favorite.findUniqueOrThrow({ where: { userId_productId: { userId: buyer.id, productId: p.id } } });
    const repeated = await Promise.all(Array.from({ length: 8 }, () => write(buyer, p.id).expect(200)));
    assert.ok(repeated.every(response => response.body.data.count === 1));
    assert.deepEqual(await db.favorite.findUniqueOrThrow({ where: { id: original.id } }), original);
    await Promise.all([write(buyer, p.id).expect(200), write(other, p.id).expect(200)]);
    const opposite = await Promise.all([write(buyer, p.id).expect(200), write(buyer, p.id, "delete").expect(200)]);
    assert.ok(opposite.every(response => [0, 1].includes(response.body.data.count)));
    assert.ok([0, 1].includes((await summary(buyer)).count));
    for (let index = 0; index < 2; index++) assert.deepEqual((await write(buyer, p.id, "delete").expect(200)).body.data,
      { productId: p.id, isFavorite: false, count: 0 });
    const missing = randomUUID();
    assert.deepEqual((await write(buyer, missing, "delete").expect(200)).body.data, { productId: missing, isFavorite: false, count: 0 });
    await write(buyer, missing).expect(404);
    await write(buyer, p.id).expect(200);
    const readded = await db.favorite.findUniqueOrThrow({ where: { userId_productId: { userId: buyer.id, productId: p.id } } });
    assert.notEqual(readded.id, original.id); assert.ok(readded.createdAt > original.createdAt);
    assert.deepEqual(await summary(other, [p.id, missing]), { count: 1, savedProductIds: [p.id] });
    assert.deepEqual(await db.product.findUniqueOrThrow({ where: { id: p.id } }), p);
    assert.equal(await db.cart.count({ where: { userId: buyer.id } }), 0);
    assert.equal(await db.checkoutOrder.count({ where: { buyerId: buyer.id } }), 0);
    assert.equal(await db.idempotencyRecord.count({ where: { actorUserId: buyer.id } }), 0);
    assert.equal(await db.notification.count({ where: { recipientUserId: buyer.id } }), 0);
    assert.equal(await db.inventoryMovement.count({ where: { productId: p.id } }), 0);
  });

  test("all hidden states retain only membership and restore the same record without leaks", async () => {
    const buyer = await actor(), outsider = await actor(), f = await fixture(), p = await product(f);
    await write(buyer, p.id).expect(200);
    const membership = await db.favorite.findUniqueOrThrow({ where: { userId_productId: { userId: buyer.id, productId: p.id } } });
    await db.product.update({ where: { id: p.id }, data: { name: "HIDDEN-CANARY-PRODUCT", description: "HIDDEN-CANARY-DESCRIPTION" } });
    await db.store.update({ where: { id: f.store.id }, data: { name: "HIDDEN-CANARY-STORE" } });
    const hidden = async () => {
      for (const sort of sorts) {
        const result = await list(buyer, sort);
        assert.equal(result.count, 1);
        assert.deepEqual(result.items, [{ productId: p.id, addedAt: membership.createdAt.toISOString(), state: "UNAVAILABLE", product: null }]);
        assert.doesNotMatch(JSON.stringify(result), /HIDDEN-CANARY|"(?:storeId|slug|price|image|variant|sku|reason)"\s*:/i);
      }
      await write(buyer, p.id).expect(200); await write(outsider, p.id).expect(404);
      assert.deepEqual(await summary(buyer, [p.id]), { count: 1, savedProductIds: [p.id] });
      assert.deepEqual(await db.favorite.findUniqueOrThrow({ where: { id: membership.id } }), membership);
    };
    for (const publicationStatus of ["ARCHIVED", "BLOCKED", "DRAFT"] as const) {
      await db.product.update({ where: { id: p.id }, data: { publicationStatus } }); await hidden();
    }
    await db.product.update({ where: { id: p.id }, data: { publicationStatus: "ACTIVE" } });
    for (const status of ["BLOCKED", "PENDING_REVIEW"] as const) {
      await db.store.update({ where: { id: f.store.id }, data: { status } }); await hidden();
    }
    await db.store.update({ where: { id: f.store.id }, data: { status: "ACTIVE" } });
    await db.user.update({ where: { id: f.owner.id }, data: { status: "BLOCKED" } }); await hidden();
    await db.user.update({ where: { id: f.owner.id }, data: { status: "ACTIVE" } });
    await db.category.update({ where: { id: f.category.id }, data: { status: "INACTIVE" } }); await hidden();
    await db.category.update({ where: { id: f.category.id }, data: { status: "ACTIVE" } });
    const child = await db.category.create({ data: { parentId: f.category.id, name: "Leaf child", slug: `${prefix}-child`, path: `${f.category.path}/${prefix}-child` } });
    categories.push(child.id); await hidden();
    await db.product.update({ where: { id: p.id }, data: { categoryId: child.id } });
    await db.category.update({ where: { id: f.category.id }, data: { status: "INACTIVE" } }); await hidden();
    await db.category.update({ where: { id: f.category.id }, data: { status: "ACTIVE" } });
    assert.equal((await list(buyer)).items[0]!.state, "PUBLIC");
    assert.deepEqual(await db.favorite.findUniqueOrThrow({ where: { id: membership.id } }), membership);
    await db.product.update({ where: { id: p.id }, data: { publicationStatus: "ARCHIVED" } });
    await write(buyer, p.id, "delete").expect(200); assert.equal((await summary(buyer)).count, 0);
    assert.ok(await db.product.findUnique({ where: { id: p.id } }));
  });

  test("live variant price, sale, stock and activation match Catalog with exact decimal money", async () => {
    const buyer = await actor(), f = await fixture(), v = await variantProduct(f);
    await write(buyer, v.product.id).expect(200); await write(buyer, v.variants[0]!.id).expect(404);
    const membership = await db.favorite.findUniqueOrThrow({ where: { userId_productId: { userId: buyer.id, productId: v.product.id } } });
    const compare = async () => {
      const catalog = (await request(app).get(`/api/v1/products?storeId=${f.store.id}`).expect(200)).body.data.items as CatalogCard[];
      for (const sort of sorts) assert.deepEqual(publicCard((await list(buyer, sort)).items[0]!), catalog[0]);
      assert.deepEqual(await db.favorite.findUniqueOrThrow({ where: { id: membership.id } }), membership);
      return catalog[0]!;
    };
    assert.equal((await compare()).price.minMinor, "9007199254740993");
    await db.productVariant.update({ where: { id: v.variants[1]!.id }, data: { salePriceOverrideMinor: 1000n, stockQuantity: 0 } });
    const sale = await compare(); assert.equal(sale.price.minMinor, "1000"); assert.equal(sale.availability, "OUT_OF_STOCK");
    await db.productVariant.update({ where: { id: v.variants[1]!.id }, data: { isActive: false } });
    assert.equal((await compare()).price.minMinor, "9007199254740993");
    await db.productVariant.update({ where: { id: v.variants[0]!.id }, data: { isActive: false } });
    const noOffers = await compare(); assert.equal(noOffers.price.minMinor, null); assert.equal(noOffers.availability, "OUT_OF_STOCK");
    await db.productVariant.update({ where: { id: v.variants[0]!.id }, data: { isActive: true, stockQuantity: 3 } });
    assert.equal((await compare()).availability, "IN_STOCK");
  });

  test("all four sorts are global across pages, with timestamp/id ties, nulls, hidden rows and live review aggregates", async () => {
    const buyer = await actor(), f = await fixture();
    const expected: { id: string; added: Date; price: bigint | null; rating: number | null; reviews: number }[] = [];
    const added = new Date("2026-01-01T00:00:00Z");
    for (let index = 0; index < 28; index++) {
      const p = await product(f, BigInt(Math.floor(index / 2) * 100), index % 2 === 0 ? 0 : 5);
      expected.push({ id: p.id, added, price: p.priceMinor, rating: null, reviews: 0 });
    }
    const hidden = await product(f, 1n), noOffers = await variantProduct(f);
    await db.product.update({ where: { id: hidden.id }, data: { publicationStatus: "ARCHIVED" } });
    await db.productVariant.updateMany({ where: { productId: noOffers.product.id }, data: { isActive: false } });
    for (const id of [hidden.id, noOffers.product.id]) expected.push({ id, added: new Date("2026-03-01T00:00:00Z"), price: null, rating: null, reviews: 0 });
    const reviews = reviewsFixtures(db, app, signAccess, testDatabase!);
    await reviews.setup();
    try {
      const first = await reviews.purchased(), second = await reviews.purchased({ seller: first.seller, item: first.item });
      const third = await reviews.purchased({ seller: first.seller });
      await reviews.productReview(first, 5); const lowReview = await reviews.productReview(second, 3); await reviews.productReview(third, 4);
      const storeReview = await reviews.storeReview(first, 2);
      expected.push({ id: first.item.id, added, price: first.item.priceMinor, rating: 4, reviews: 2 },
        { id: third.item.id, added, price: third.item.priceMinor, rating: 4, reviews: 1 });
      await db.favorite.createMany({ data: expected.map(row => ({ userId: buyer.id, productId: row.id, createdAt: row.added })) });
      const tie = (a: typeof expected[number], b: typeof expected[number]) => b.added.getTime() - a.added.getTime() || a.id.localeCompare(b.id);
      for (const sort of sorts) {
        const ordered = [...expected].sort((a, b) => {
          if (sort === "recent") return tie(a, b);
          const av = sort === "rating_desc" ? a.rating : a.price, bv = sort === "rating_desc" ? b.rating : b.price;
          if (av === null || bv === null) return av === bv ? tie(a, b) : av === null ? 1 : -1;
          const direction = sort === "price_asc" ? 1 : -1;
          return (av < bv ? -direction : av > bv ? direction : 0)
            || (sort === "rating_desc" ? b.reviews - a.reviews : 0) || tie(a, b);
        });
        const one = await list(buyer, sort), two = await list(buyer, sort, 2);
        assert.equal(one.items.length, 24); assert.equal(two.items.length, 8);
        assert.deepEqual([...one.items, ...two.items].map(row => row.productId), ordered.map(row => row.id));
        assert.deepEqual(one.pagination, { page: 1, pageSize: 24, total: 32, totalPages: 2 });
        assert.equal(one.count, 32); assert.equal(two.count, 32);
        assert.equal(new Set([...one.items, ...two.items].map(row => row.productId)).size, 32);
        const beyond = await list(buyer, sort, 100000000); assert.deepEqual(beyond.items, []); assert.equal(beyond.count, 32);
      }
      const top = publicCard((await list(buyer, "rating_desc")).items[0]!);
      assert.equal(top.id, first.item.id); assert.equal(top.rating, 4); assert.equal(top.reviewCount, 2);
      assert.equal(top.store.rating, 2); assert.equal(top.store.reviewCount, 1);
      await db.productReview.update({ where: { id: lowReview.id }, data: { status: "HIDDEN" } });
      await db.storeReview.update({ where: { id: storeReview.id }, data: { status: "HIDDEN" } });
      const updated = publicCard((await list(buyer, "rating_desc")).items[0]!);
      assert.equal(updated.rating, 5); assert.equal(updated.reviewCount, 1); assert.equal(updated.store.rating, null); assert.equal(updated.store.reviewCount, 0);
      const catalog = (await request(app).get(`/api/v1/products?storeId=${first.seller.store.id}&sort=rating_desc`).expect(200)).body.data.items as CatalogCard[];
      assert.deepEqual(updated, catalog.find(row => row.id === first.item.id));
      const intersection = await summary(buyer, [expected[0]!.id.toUpperCase(), expected[0]!.id, randomUUID()]);
      assert.deepEqual(intersection, { count: 32, savedProductIds: [expected[0]!.id] });
      assert.deepEqual(await summary(buyer), { count: 32, savedProductIds: [] });
    } finally { await reviews.retire(); }
  });

  test("actor-lock wait rechecks a blocked user or revoked/expired session before mutation", async () => {
    const f = await fixture(), p = await product(f);
    for (const changed of ["blocked", "revoked", "expired"] as const) {
      const buyer = await actor();
      const barrier = await holdFulfillmentLock(db,
        tx => tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${buyer.id}::uuid FOR NO KEY UPDATE`,
        tx => changed === "blocked" ? tx.user.update({ where: { id: buyer.id }, data: { status: "BLOCKED" } })
          : tx.authSession.update({ where: { id: buyer.sessionId }, data: changed === "revoked" ? { revokedAt: new Date() } : { createdAt: new Date(0), expiresAt: new Date(1000) } }));
      const pending = Promise.resolve(write(buyer, p.id).expect(changed === "blocked" ? 403 : 401));
      try { await waitForFulfillmentBlock(db, barrier.pid); }
      finally { barrier.release(); await barrier.done; }
      await pending;
      assert.equal(await db.favorite.count({ where: { userId: buyer.id } }), 0);
    }
  });

  test("every sort preserves addedAt UTC instants in a Europe/Kyiv session across DST", async () => {
    const buyer = await actor(), f = await fixture(), p = await product(f);
    const addedAt = new Date("2026-10-25T01:30:00.123Z");
    await db.favorite.create({ data: { userId: buyer.id, productId: p.id, createdAt: addedAt } });
    const client = db as unknown as { $transaction: typeof db.$transaction };
    const original = client.$transaction.bind(db);
    client.$transaction = ((run: (tx: Prisma.TransactionClient) => Promise<unknown>, options: unknown) =>
      original(async tx => { await tx.$executeRaw`SET LOCAL TIME ZONE 'Europe/Kyiv'`; return run(tx); }, options as never)) as typeof db.$transaction;
    try {
      for (const sort of sorts) assert.equal((await list(buyer, sort)).items[0]!.addedAt, addedAt.toISOString());
    } finally { client.$transaction = original; }
  });

  test("each read uses a bounded number of queries and never hydrates all favorite IDs", async () => {
    const buyer = await actor(), f = await fixture();
    const ids = Array.from({ length: 55 }, () => randomUUID());
    await db.$transaction(async tx => {
      await tx.product.createMany({ data: ids.map(id => ({ id, storeId: f.store.id, categoryId: f.category.id,
        name: "Bounded favorite fixture", slug: `${prefix}-${id}`, description: "Fixture", priceMinor: 100n,
        stockQuantity: 1, publicationStatus: "ACTIVE", publishedAt: new Date() })) });
      await tx.skuRegistry.createMany({ data: ids.map(id => ({ storeId: f.store.id, productId: id, sku: `FAV-${id.toUpperCase()}` })) });
      await tx.favorite.createMany({ data: ids.map(productId => ({ userId: buyer.id, productId })) });
    });
    const client = db as unknown as { $transaction: (...args: unknown[]) => Promise<unknown> };
    const original = client.$transaction, transact = original.bind(db);
    const probes: { queries: number; memberships: unknown[]; raw: { values: unknown[]; text: string; rows: number }[] }[] = [];
    client.$transaction = async (...args: unknown[]) => {
      const [run, options] = args;
      if (typeof run !== "function") return transact(...args);
      return transact(async (tx: Prisma.TransactionClient) => {
        const probe = { queries: 0, memberships: [] as unknown[], raw: [] as { values: unknown[]; text: string; rows: number }[] }; probes.push(probe);
        const wrapped = new Proxy(tx, { get(target, property) {
          const value = Reflect.get(target, property);
          if (property === "$queryRaw") return async (...parameters: unknown[]) => {
            probe.queries++;
            const result = await value.apply(target, parameters);
            const statement = parameters[0] as { values?: unknown[]; text?: string };
            probe.raw.push({ values: statement.values ?? [], text: statement.text ?? "", rows: result.length });
            return result;
          };
          if (["favorite", "category", "user", "authSession"].includes(String(property))) return new Proxy(value, { get(delegate, operation) {
            const method = Reflect.get(delegate, operation);
            if (typeof method !== "function") return method;
            return (...parameters: unknown[]) => {
              probe.queries++;
              if (property === "favorite" && operation === "findMany") probe.memberships.push(parameters[0]);
              return method.apply(delegate, parameters);
            };
          } });
          return value;
        } });
        return run(wrapped);
      }, options);
    };
    try {
      for (const sort of sorts) {
        const result = await list(buyer, sort); assert.equal(result.count, 55); assert.equal(result.items.length, 24);
        const probe = probes.at(-1)!; assert.ok(probe.queries <= 7, `${sort}: ${probe.queries} data queries`);
        assert.deepEqual(probe.memberships, []);
        assert.ok(probe.raw.every(statement => statement.rows <= 24));
        if (sort === "recent") assert.ok(probe.raw.some(statement => statement.text.includes('FROM "Favorite"') && statement.text.includes("LIMIT 24")));
        else assert.ok(probe.raw.every(statement => statement.values.length <= 5));
      }
      assert.equal((await summary(buyer, ids.slice(0, 24))).savedProductIds.length, 24);
      const probe = probes.at(-1)!; assert.ok(probe.queries <= 5);
      assert.deepEqual((probe.memberships[0] as { where: { productId: { in: string[] } } }).where.productId.in, ids.slice(0, 24));
    } finally { client.$transaction = original; }
  });
});
