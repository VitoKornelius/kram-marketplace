import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, describe, test } from "node:test";
import request, { type Response, type Test } from "supertest";
import type { FavoriteList, FavoriteMutationResult, FavoriteSummary } from "@marketplace/shared";
import { deactivateFixtureCategories } from "./helpers/fixture-cleanup.js";
import { holdFulfillmentLock, waitForFulfillmentBlock } from "./helpers/fulfillment-fixtures.js";

// Explicit opt-in only: never connect to the application/developer database.
const testDatabase = process.env.DATABASE_TEST_URL;
if (testDatabase) {
  const url = new URL(testDatabase);
  assert.ok(["postgres:", "postgresql:"].includes(url.protocol));
  assert.match(decodeURIComponent(url.pathname.slice(1)), /(?:^|[_-])test(?:ing)?(?:$|[_-])/i,
    "Favorite races require an explicitly named isolated test database");
}
process.env.DATABASE_URL = testDatabase ?? "postgresql://test:test@127.0.0.1:1/favorites_adversarial_test";
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "favorites-adversarial-test-only-secret-".repeat(4);
process.env.APP_ORIGIN = "http://localhost:8088";
process.env.COOKIE_SECURE = "false";
process.env.LOG_LEVEL = "silent";
const { createApp } = await import("../src/app.js");
const { db } = await import("../src/db.js");
const { signAccess } = await import("../src/auth/crypto.js");
const app = createApp({ credentialLimit: 1000, mailer: async () => {} });
const prefix = `favorite-race-${randomUUID().slice(0, 8)}`;
const actorIds: string[] = [], categoryIds: string[] = [];
type Actor = { id: string; bearer: string; sessionId: string };
type Method = "put" | "delete";
type Command = () => Test;

async function actor(role: "USER" | "ADMIN" = "USER"): Promise<Actor> {
  const user = await db.user.create({ data: { email: `${prefix}-${randomUUID()}@example.invalid`,
    firstName: "Favorite", lastName: "Race fixture", passwordHash: "unused-favorite-race-hash", role } });
  actorIds.push(user.id);
  const session = await db.authSession.create({ data: { userId: user.id,
    refreshTokenHash: randomUUID() + randomUUID(), expiresAt: new Date(Date.now() + 3_600_000) } });
  return { id: user.id, sessionId: session.id, bearer: `Bearer ${await signAccess(user.id, session.id)}` };
}
async function fixture() {
  const owner = await actor(), slug = `${prefix}-${randomUUID()}`;
  const category = await db.category.create({ data: { name: "Favorite race category", slug, path: slug, status: "ACTIVE" } });
  categoryIds.push(category.id);
  const store = await db.store.create({ data: { ownerId: owner.id, name: "Favorite race store", slug,
    shortDescription: "Isolated independent Favorite fixture", status: "ACTIVE" } });
  const products = [];
  for (let index = 0; index < 2; index++) {
    products.push(await db.$transaction(async tx => {
      const product = await tx.product.create({ data: { storeId: store.id, categoryId: category.id,
        name: `Favorite race product ${index}`, slug: `${prefix}-${randomUUID()}`, description: "<p>Fixture</p>",
        priceMinor: 12345n + BigInt(index), stockQuantity: 20, publicationStatus: "ACTIVE", publishedAt: new Date() } });
      await tx.skuRegistry.create({ data: { storeId: store.id, productId: product.id, sku: `FAV-RACE-${randomUUID().toUpperCase()}` } });
      return product;
    }));
  }
  return { owner, store, category, target: products[0]!, retained: products[1]! };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
function mutation(method: Method, as: Actor, productId: string) {
  return request(app)[method](`/api/v1/favorites/${productId}`).set("Authorization", as.bearer)
    .set("Origin", process.env.APP_ORIGIN!);
}
function read(as: Actor, suffix = "") {
  return request(app).get(`/api/v1/favorites${suffix}`).set("Authorization", as.bearer);
}
function start(command: Command) {
  return command().timeout({ response: 12_000, deadline: 15_000 }).then(response => response);
}
function rejected(response: Response, status: number, code: string) {
  assert.equal(response.status, status, JSON.stringify(response.body));
  assert.equal(response.body.error.code, code);
  assert.ok(response.body.error.requestId);
  assert.equal(response.headers["cache-control"], "no-store");
}
function receipt(response: Response, expected: FavoriteMutationResult) {
  assert.equal(response.status, 200, JSON.stringify(response.body));
  assert.equal(response.headers["cache-control"], "no-store");
  assert.deepEqual(response.body.data, expected);
}
function memberships(userId: string) {
  return db.favorite.findMany({ where: { userId }, orderBy: { productId: "asc" } });
}
async function saved(as: Actor, productId: string) {
  return db.favorite.create({ data: { userId: as.id, productId, createdAt: new Date("2025-01-02T03:04:05.678Z") } });
}

/** Scope every observation to this test's users/store, including finance tables.
 * Parallel suites may legitimately change unrelated business records. */
async function businessState(f: Fixture, buyers: Actor[]) {
  const users = [f.owner.id, ...buyers.map(buyer => buyer.id)];
  const entities = [f.store.id, f.category.id, f.target.id, f.retained.id, ...users];
  return Promise.all([
    db.product.findMany({ where: { storeId: f.store.id }, orderBy: { id: "asc" }, include: {
      variants: { orderBy: { id: "asc" } }, skuRegistration: true,
    } }),
    db.store.findUniqueOrThrow({ where: { id: f.store.id } }),
    db.cart.findMany({ where: { userId: { in: users } }, orderBy: { id: "asc" }, include: { items: { orderBy: { id: "asc" } } } }),
    db.checkoutQuote.findMany({ where: { buyerId: { in: users } }, orderBy: { id: "asc" } }),
    db.checkoutOrder.findMany({ where: { buyerId: { in: users } }, orderBy: { id: "asc" }, include: { payments: { orderBy: { id: "asc" } } } }),
    db.storeOrder.findMany({ where: { storeId: f.store.id }, orderBy: { id: "asc" }, include: {
      items: { orderBy: { id: "asc" } }, paymentAllocation: true,
    } }),
    db.inventoryMovement.findMany({ where: { storeId: f.store.id }, orderBy: { id: "asc" } }),
    db.notification.findMany({ where: { OR: [{ recipientUserId: { in: users } }, { entityId: { in: entities } }] }, orderBy: { id: "asc" } }),
    db.idempotencyRecord.findMany({ where: { actorUserId: { in: users } }, orderBy: { id: "asc" } }),
    db.adminAuditLog.findMany({ where: { OR: [{ adminId: { in: users } }, { entityId: { in: entities } }] }, orderBy: { id: "asc" } }),
  ]);
}

after(async () => {
  try {
    if (testDatabase) {
      await deactivateFixtureCategories(db, categoryIds);
      await db.authSession.updateMany({ where: { userId: { in: actorIds } }, data: { revokedAt: new Date() } });
      await db.user.updateMany({ where: { id: { in: actorIds } }, data: {
        status: "BLOCKED", blockedAt: new Date(), blockedReason: "Completed isolated Favorite adversarial fixture",
      } });
    }
  } finally { await db.$disconnect(); }
});

describe("independent Favorite authorization and membership races", { skip: !testDatabase, concurrency: false }, () => {
  for (const method of ["put", "delete"] as const) for (const change of ["blocked", "revoked", "expired"] as const)
    test(`${method.toUpperCase()} rechecks ${change} identity after its actor lock wait`, async () => {
      const buyer = await actor(), f = await fixture();
      await saved(buyer, f.retained.id);
      if (method === "delete") await saved(buyer, f.target.id);
      const original = await memberships(buyer.id), effects = await businessState(f, [buyer]);
      const barrier = await holdFulfillmentLock(db,
        tx => tx.$queryRaw`SELECT id FROM "User" WHERE id = ${buyer.id}::uuid FOR NO KEY UPDATE`,
        async tx => {
          if (change === "blocked") await tx.user.update({ where: { id: buyer.id }, data: {
            status: "BLOCKED", blockedAt: new Date(), blockedReason: "Changed after Favorite authorization",
          } });
          else if (change === "revoked") await tx.authSession.update({ where: { id: buyer.sessionId }, data: { revokedAt: new Date() } });
          else await tx.$executeRaw`UPDATE "AuthSession" SET "createdAt" = clock_timestamp() - interval '1 day', "expiresAt" = clock_timestamp() - interval '1 second'
            WHERE "id" = ${buyer.sessionId}::uuid`;
        });
      const pending = start(() => mutation(method, buyer, f.target.id));
      try {
        await waitForFulfillmentBlock(db, barrier.pid);
        assert.deepEqual(await memberships(buyer.id), original, "No membership change may escape the actor lock");
      } finally {
        barrier.release();
        try { await barrier.done; } finally { await Promise.allSettled([pending]); }
      }
      rejected(await pending, change === "blocked" ? 403 : 401, change === "blocked" ? "ACCOUNT_BLOCKED" : "SESSION_EXPIRED");
      assert.deepEqual(await memberships(buyer.id), original, "Rejected work must preserve every row and added timestamp");
      assert.deepEqual(await businessState(f, [buyer]), effects, "Stale authorization cannot commit other business effects");
    });

  for (const first of ["put", "delete"] as const)
    test(`${first.toUpperCase()} then the opposite operation follows the proven actor lock order`, async () => {
      const buyer = await actor(), foreign = await actor(), f = await fixture();
      await saved(buyer, f.retained.id);
      await saved(foreign, f.target.id);
      if (first === "delete") await saved(buyer, f.target.id);
      const original = await memberships(buyer.id), foreignBefore = await memberships(foreign.id);
      const second: Method = first === "put" ? "delete" : "put";
      const barrier = await holdFulfillmentLock(db,
        tx => tx.$queryRaw`SELECT id FROM "User" WHERE id = ${buyer.id}::uuid FOR NO KEY UPDATE`);
      const leading = start(() => mutation(first, buyer, f.target.id));
      let following: Promise<Response> | undefined;
      try {
        const [leaderPid] = await waitForFulfillmentBlock(db, barrier.pid);
        assert.ok(leaderPid);
        following = start(() => mutation(second, buyer, f.target.id));
        // PostgreSQL's actual graph establishes follower -> leader -> barrier;
        // request launch order and elapsed sleeps are not serialization evidence.
        await waitForFulfillmentBlock(db, leaderPid);
        await waitForFulfillmentBlock(db, barrier.pid, 2);
        assert.deepEqual(await memberships(buyer.id), original);
      } finally {
        barrier.release();
        try { await barrier.done; }
        finally { await Promise.allSettled([leading, ...(following ? [following] : [])]); }
      }
      assert.ok(following);
      receipt(await leading, { productId: f.target.id, isFavorite: first === "put", count: first === "put" ? 2 : 1 });
      receipt(await following, { productId: f.target.id, isFavorite: second === "put", count: second === "put" ? 2 : 1 });
      const final = await memberships(buyer.id);
      assert.deepEqual(final.map(row => row.productId).sort(),
        [f.retained.id, ...(second === "put" ? [f.target.id] : [])].sort());
      assert.deepEqual(final.find(row => row.productId === f.retained.id), original.find(row => row.productId === f.retained.id));
      assert.deepEqual(await memberships(foreign.id), foreignBefore, "Same Product membership belonging to another user survives both writes");
    });

  test("admin membership writes preserve another user's list and all scoped non-Favorite business state", async () => {
    const admin = await actor("ADMIN"), foreign = await actor(), f = await fixture();
    await saved(foreign, f.target.id);
    await saved(foreign, f.retained.id);
    for (const buyer of [admin, foreign]) {
      await request(app).post("/api/v1/cart/items").set("Authorization", buyer.bearer)
        .set("Origin", process.env.APP_ORIGIN!).set("Idempotency-Key", randomUUID())
        .send({ productId: f.target.id, variantId: null, quantity: 2 }).expect(201);
    }
    const foreignBefore = await memberships(foreign.id), before = await businessState(f, [admin, foreign]);
    for (let attempt = 0; attempt < 2; attempt++)
      receipt(await mutation("put", admin, f.target.id), { productId: f.target.id, isFavorite: true, count: 1 });
    const listed = (await read(admin).expect(200)).body.data as FavoriteList<{ id: string }>;
    assert.equal(listed.count, 1);
    assert.deepEqual(listed.items.map(item => item.productId), [f.target.id]);
    const summary = (await read(admin, `/summary?productIds=${f.retained.id},${f.target.id}`).expect(200)).body.data as FavoriteSummary;
    assert.deepEqual(summary, { count: 1, savedProductIds: [f.target.id] });
    for (let attempt = 0; attempt < 2; attempt++)
      receipt(await mutation("delete", admin, f.target.id), { productId: f.target.id, isFavorite: false, count: 0 });
    // An absent own row is still a successful DELETE, even if a foreign row exists.
    receipt(await mutation("delete", admin, f.retained.id), { productId: f.retained.id, isFavorite: false, count: 0 });
    assert.deepEqual(await memberships(admin.id), []);
    assert.deepEqual(await memberships(foreign.id), foreignBefore);
    assert.deepEqual(await businessState(f, [admin, foreign]), before,
      "Favorites cannot rewrite Product/stock, Cart, checkout/payment, inventory, notification, audit or idempotency state");
  });
});
