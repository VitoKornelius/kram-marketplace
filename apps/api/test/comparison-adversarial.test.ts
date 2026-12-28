import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, describe, test } from "node:test";
import request, { type Response, type Test } from "supertest";
import type { ComparisonDetail, ComparisonIndex, ComparisonSummary } from "@marketplace/shared";
import { deactivateFixtureCategories } from "./helpers/fixture-cleanup.js";
import { holdFulfillmentLock, waitForFulfillmentBlock } from "./helpers/fulfillment-fixtures.js";

// Explicit opt-in only; this suite never falls back to the developer database.
const testDatabase = process.env.DATABASE_TEST_URL;
if (testDatabase) {
  const url = new URL(testDatabase);
  assert.ok(["postgres:", "postgresql:"].includes(url.protocol));
  assert.match(decodeURIComponent(url.pathname.slice(1)), /(?:^|[_-])test(?:ing)?(?:$|[_-])/i,
    "Comparison adversarial fixtures require an explicitly named isolated test database");
}
process.env.DATABASE_URL = testDatabase ?? "postgresql://test:test@127.0.0.1:1/comparison_adversarial_test";
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "comparison-adversarial-test-only-secret-".repeat(4);
process.env.APP_ORIGIN = "http://localhost:8088";
process.env.COOKIE_SECURE = "false";
process.env.LOG_LEVEL = "silent";
const { createApp } = await import("../src/app.js");
const { db } = await import("../src/db.js");
const { signAccess } = await import("../src/auth/crypto.js");
const app = createApp({ credentialLimit: 1000, mailer: async () => {} });
const prefix = `comparison-race-${randomUUID().slice(0, 8)}`;
const actorIds: string[] = [], categoryIds: string[] = [];
type Actor = { id: string; bearer: string; sessionId: string };
type Mutation = "add" | "patch" | "remove" | "clear";

async function actor(role: "USER" | "ADMIN" = "USER"): Promise<Actor> {
  const user = await db.user.create({ data: { email: `${prefix}-${randomUUID()}@example.invalid`,
    firstName: "Comparison", lastName: "Independent fixture", passwordHash: "unused-comparison-test-hash", role } });
  actorIds.push(user.id);
  const session = await db.authSession.create({ data: { userId: user.id,
    refreshTokenHash: randomUUID() + randomUUID(), expiresAt: new Date(Date.now() + 3_600_000) } });
  return { id: user.id, sessionId: session.id, bearer: `Bearer ${await signAccess(user.id, session.id)}` };
}
async function fixture() {
  const owner = await actor(), slug = `${prefix}-${randomUUID()}`;
  const parent = await db.category.create({ data: { name: "Comparison parent", slug, path: slug, status: "ACTIVE" } });
  categoryIds.push(parent.id);
  const category = await db.category.create({ data: { parentId: parent.id, name: "Comparison leaf",
    slug: `${slug}-leaf`, path: `${slug}/${slug}-leaf`, status: "ACTIVE" } });
  categoryIds.push(category.id);
  const store = await db.store.create({ data: { ownerId: owner.id, name: "Comparison fixture store", slug,
    shortDescription: "Isolated independent Comparison fixture", status: "ACTIVE" } });
  return { owner, store, parent, category };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
async function product(f: Fixture, hasVariants = false) {
  return db.$transaction(async tx => {
    const row = await tx.product.create({ data: { storeId: f.store.id, categoryId: f.category.id,
      name: "Comparison fixture product", slug: `${prefix}-${randomUUID()}`, description: "<p>Fixture</p>",
      hasVariants, priceMinor: 9007199254740993n, stockQuantity: hasVariants ? null : 0,
      publicationStatus: "ACTIVE", publishedAt: new Date("2020-01-01T00:00:00Z") } });
    if (!hasVariants) await tx.skuRegistry.create({ data: { storeId: f.store.id, productId: row.id,
      sku: `COMPARE-${randomUUID().toUpperCase()}` } });
    return row;
  });
}
async function variantProduct(f: Fixture) {
  const row = await product(f, true);
  return db.$transaction(async tx => {
    const option = await tx.productOption.create({ data: { productId: row.id, name: "Color", position: 0 } });
    const variants = [];
    for (const [position, label] of ["Blue", "Red", "Green"].entries()) {
      const value = await tx.productOptionValue.create({ data: { productOptionId: option.id, label, value: label, position } });
      const variant = await tx.productVariant.create({ data: { productId: row.id, storeId: f.store.id,
        combinationKey: value.id, stockQuantity: position === 0 ? 0 : 7,
        priceOverrideMinor: 9007199254740993n + BigInt(position),
        optionValues: { create: { productOptionId: option.id, optionValueId: value.id } } } });
      await tx.skuRegistry.create({ data: { storeId: f.store.id, variantId: variant.id,
        sku: `COMPARE-V-${randomUUID().toUpperCase()}` } });
      variants.push(variant);
    }
    return { product: row, variants };
  });
}
function read(as: Actor, suffix = "") {
  return request(app).get(`/api/v1/comparisons${suffix}`).set("Authorization", as.bearer);
}
function mutate(kind: Mutation, as: Actor, categoryId: string, productId: string,
  selectedVariantId: string | null = null, expectedSelectedVariantId: string | null = null) {
  const path = `/api/v1/comparisons/${categoryId}${kind === "clear" ? "" : `/items${kind === "add" ? "" : `/${productId}`}`}`;
  const method = kind === "add" ? "post" : kind === "patch" ? "patch" : "delete";
  const call = request(app)[method](path).set("Authorization", as.bearer).set("Origin", process.env.APP_ORIGIN!);
  if (kind === "add") call.send({ productId, selectedVariantId });
  if (kind === "patch") call.send({ selectedVariantId, expectedSelectedVariantId });
  return call;
}
async function detail(as: Actor, categoryId: string): Promise<ComparisonDetail> {
  return (await read(as, `/${categoryId}`).expect("Cache-Control", "no-store").expect(200)).body.data;
}
async function index(as: Actor): Promise<ComparisonIndex> {
  return (await read(as).expect("Cache-Control", "no-store").expect(200)).body.data;
}
async function summary(as: Actor, ids: string[] = []): Promise<ComparisonSummary> {
  return (await read(as, `/summary${ids.length ? `?productIds=${ids.join(",")}` : ""}`)
    .expect("Cache-Control", "no-store").expect(200)).body.data;
}
function rejected(response: Response, status: number, code?: string) {
  assert.equal(response.status, status, JSON.stringify(response.body));
  if (code) assert.equal(response.body.error.code, code);
  assert.ok(response.body.error.requestId);
  assert.equal(response.headers["cache-control"], "no-store");
}
function start(call: Test) {
  return call.timeout({ response: 12_000, deadline: 15_000 }).then(response => response);
}
function memberships(as: Actor) {
  return db.comparisonList.findMany({ where: { userId: as.id }, orderBy: { id: "asc" },
    include: { items: { orderBy: [{ position: "asc" }, { id: "asc" }] } } });
}
async function seed(as: Actor, f: Fixture, productId: string, selectedVariantId: string | null = null, position = 0) {
  const list = await db.comparisonList.upsert({ where: { userId_categoryId: { userId: as.id, categoryId: f.category.id } },
    create: { userId: as.id, categoryId: f.category.id }, update: {} });
  return db.comparisonItem.create({ data: { comparisonListId: list.id, productId, selectedVariantId, position,
    createdAt: new Date("2025-01-02T03:04:05.678Z") } });
}

// Scope observations to fixtures: unrelated parallel suites may mutate their own business rows.
async function businessState(f: Fixture, buyers: Actor[]) {
  const users = [f.owner.id, ...buyers.map(buyer => buyer.id)];
  const products = await db.product.findMany({ where: { storeId: f.store.id }, orderBy: { id: "asc" },
    include: { variants: { orderBy: { id: "asc" } }, skuRegistration: true } });
  const entities = [f.store.id, f.category.id, ...products.map(row => row.id), ...users];
  return Promise.all([
    Promise.resolve(products), db.store.findUniqueOrThrow({ where: { id: f.store.id } }),
    db.cart.findMany({ where: { userId: { in: users } }, orderBy: { id: "asc" }, include: { items: { orderBy: { id: "asc" } } } }),
    db.favorite.findMany({ where: { userId: { in: users } }, orderBy: { id: "asc" } }),
    db.checkoutQuote.findMany({ where: { buyerId: { in: users } }, orderBy: { id: "asc" } }),
    db.checkoutOrder.findMany({ where: { buyerId: { in: users } }, orderBy: { id: "asc" }, include: { payments: { orderBy: { id: "asc" } } } }),
    db.storeOrder.findMany({ where: { storeId: f.store.id }, orderBy: { id: "asc" },
      include: { items: { orderBy: { id: "asc" } }, paymentAllocation: true } }),
    db.inventoryMovement.findMany({ where: { storeId: f.store.id }, orderBy: { id: "asc" } }),
    db.notification.findMany({ where: { OR: [{ recipientUserId: { in: users } }, { entityId: { in: entities } }] }, orderBy: { id: "asc" } }),
    db.idempotencyRecord.findMany({ where: { actorUserId: { in: users } }, orderBy: { id: "asc" } }),
    db.adminAuditLog.findMany({ where: { OR: [{ adminId: { in: users } }, { entityId: { in: entities } }] }, orderBy: { id: "asc" } }),
    db.analyticsEvent.findMany({ where: { OR: [{ userId: { in: users } }, { storeId: f.store.id }] }, orderBy: { id: "asc" } }),
  ]);
}

after(async () => {
  try {
    if (testDatabase) {
      await deactivateFixtureCategories(db, categoryIds);
      await db.authSession.updateMany({ where: { userId: { in: actorIds } }, data: { revokedAt: new Date() } });
      await db.user.updateMany({ where: { id: { in: actorIds } }, data: { status: "BLOCKED", blockedAt: new Date(),
        blockedReason: "Completed isolated Comparison adversarial fixture" } });
    }
  } finally { await db.$disconnect(); }
});

describe("independent Comparison privacy, races and live recovery", { skip: !testDatabase, concurrency: false }, () => {
  test("every route rejects guests/BLOCKED; ADMIN can read and mutate only its own membership", async () => {
    const buyer = await actor(), admin = await actor("ADMIN"), f = await fixture(), p = await product(f);
    await seed(buyer, f, p.id);
    const foreign = await memberships(buyer);
    const routes = [
      () => request(app).get("/api/v1/comparisons"),
      () => request(app).get("/api/v1/comparisons/summary"),
      () => request(app).get(`/api/v1/comparisons/${f.category.id}`),
      ...(["add", "patch", "remove", "clear"] as const).map(kind => () => mutate(kind, admin, f.category.id, p.id).unset("Authorization")),
    ];
    for (const route of routes) rejected(await route(), 401);
    assert.deepEqual(await index(admin), { lists: [], count: 0 });
    assert.deepEqual(await summary(admin, [p.id]), { items: [], count: 0 });
    assert.deepEqual((await detail(admin, f.category.id)).items, []);
    await mutate("remove", admin, f.category.id, p.id).expect(200);
    await mutate("clear", admin, f.category.id, p.id).expect(200);
    rejected(await mutate("patch", admin, f.category.id, p.id), 404);
    assert.deepEqual(await memberships(buyer), foreign);
    await mutate("add", admin, f.category.id, p.id).expect(200);
    assert.equal((await summary(admin)).count, 1);
    const own = await memberships(admin);
    await db.user.update({ where: { id: admin.id }, data: { status: "BLOCKED" } });
    for (const suffix of ["", "/summary", `/${f.category.id}`]) rejected(await read(admin, suffix), 403, "ACCOUNT_BLOCKED");
    for (const kind of ["add", "patch", "remove", "clear"] as const)
      rejected(await mutate(kind, admin, f.category.id, p.id), 403, "ACCOUNT_BLOCKED");
    assert.deepEqual(await memberships(admin), own);
    assert.deepEqual(await memberships(buyer), foreign);
  });

  test("strict original query/body grammar and exact Origin cannot select another user's list", async () => {
    const buyer = await actor(), f = await fixture(), p = await product(f);
    const post = () => request(app).post(`/api/v1/comparisons/${f.category.id}/items`)
      .set("Authorization", buyer.bearer).set("Origin", process.env.APP_ORIGIN!);
    for (const body of [{ productId: p.id }, { selectedVariantId: null }, [], null,
      { productId: p.id, selectedVariantId: null, userId: buyer.id },
      { productId: p.id, selectedVariantId: null, position: 3 },
      { productId: p.id, selectedVariantId: null, priceMinor: "1" },
      { productId: [p.id], selectedVariantId: null }, { productId: p.id, selectedVariantId: "" }])
      rejected(await post().set("Content-Type", "application/json").send(JSON.stringify(body)), 400);
    for (const raw of ["{", '{"productId":"' + p.id + '","selectedVariantId":null,"__proto__":{"userId":"x"}}'])
      rejected(await post().set("Content-Type", "application/json").send(raw), 400);
    for (const query of ["userId=x", "listId=x", "position=0", "__proto__=x", "productIds[]=x", "x=1&x=2"])
      for (const suffix of ["", "/summary", `/${f.category.id}`]) rejected(await read(buyer, `${suffix}?${query}`), 400);
    for (const query of [`productIds=${p.id}&productIds=${p.id}`, `productIds=${p.id},`, "productIds=%FF",
      `productIds=${Array.from({ length: 101 }, () => randomUUID()).join(",")}`])
      rejected(await read(buyer, `/summary?${query}`), 400);
    for (const kind of ["add", "patch", "remove", "clear"] as const) {
      for (const origin of [undefined, "http://localhost:8088/", "https://attacker.invalid"]) {
        const call = mutate(kind, buyer, f.category.id, p.id).unset("Origin");
        if (origin) call.set("Origin", origin);
        rejected(await call, 403);
      }
    }
    rejected(await read(buyer).send({}), 400);
    rejected(await mutate("clear", buyer, f.category.id, p.id).send({}), 400);
    rejected(await mutate("remove", buyer, f.category.id, p.id).send({}), 400);
    assert.deepEqual(await memberships(buyer), []);
  });

  test("GET never creates an empty list or changes retained rows; categories remain independent", async () => {
    const buyer = await actor(), f = await fixture(), second = await fixture(), p = await product(f), other = await product(second);
    const before = await businessState(f, [buyer]);
    assert.equal((await detail(buyer, f.category.id)).count, 0);
    assert.deepEqual(await index(buyer), { lists: [], count: 0 });
    assert.deepEqual(await summary(buyer), { items: [], count: 0 });
    rejected(await read(buyer, `/${randomUUID()}`), 404);
    assert.deepEqual(await memberships(buyer), []);
    await db.comparisonList.create({ data: { userId: buyer.id, categoryId: f.category.id } });
    const emptyList = await memberships(buyer);
    assert.deepEqual(await index(buyer), { lists: [], count: 0 });
    assert.equal((await detail(buyer, f.category.id)).count, 0);
    assert.deepEqual(await summary(buyer), { items: [], count: 0 });
    assert.deepEqual(await memberships(buyer), emptyList, "GET must not remove a pre-existing empty list");
    await mutate("add", buyer, f.category.id, p.id).expect(200);
    await mutate("add", buyer, second.category.id, other.id).expect(200);
    const stored = await memberships(buyer);
    for (let attempt = 0; attempt < 3; attempt++) {
      assert.equal((await index(buyer)).count, 2);
      assert.equal((await detail(buyer, f.category.id)).totalCount, 2);
      assert.equal((await detail(buyer, second.category.id)).count, 1);
      assert.deepEqual((await summary(buyer, [p.id.toUpperCase(), p.id, randomUUID()])).items,
        [{ productId: p.id, categoryId: f.category.id, selectedVariantId: null }]);
    }
    assert.deepEqual(await memberships(buyer), stored, "Reads must preserve list/item timestamps as well as membership");
    assert.deepEqual(await businessState(f, [buyer]), before);
    await mutate("clear", buyer, f.category.id, p.id).expect(200);
    assert.equal((await index(buyer)).count, 1);
    assert.equal((await detail(buyer, second.category.id)).items[0]!.productId, other.id);
  });

  test("eight racing distinct cross-store adds produce exactly four slots; deletion never compacts", async () => {
    const buyer = await actor(), f = await fixture(), otherStore = await fixture();
    const candidates = [];
    for (let i = 0; i < 8; i++) candidates.push(await product(i % 2 ? { ...otherStore, category: f.category } : f));
    const results = await Promise.all(candidates.map(p => start(mutate("add", buyer, f.category.id, p.id))));
    assert.equal(results.filter(result => result.status === 200).length, 4);
    for (const result of results.filter(result => result.status !== 200)) rejected(result, 409, "COMPARISON_LIMIT_REACHED");
    const lists = await memberships(buyer);
    assert.equal(lists.length, 1);
    assert.deepEqual(lists[0]!.items.map(item => item.position), [0, 1, 2, 3]);
    assert.equal(new Set(lists[0]!.items.map(item => item.productId)).size, 4);
    const removed = lists[0]!.items[1]!, retained = lists[0]!.items.filter(item => item.id !== removed.id);
    await mutate("remove", buyer, f.category.id, removed.productId).expect(200);
    assert.deepEqual((await memberships(buyer))[0]!.items, retained);
    const newProduct = candidates.find(candidate => !lists[0]!.items.some(item => item.productId === candidate.id))!;
    await mutate("add", buyer, f.category.id, newProduct.id).expect(200);
    const final = (await memberships(buyer))[0]!.items;
    assert.equal(final.find(item => item.productId === newProduct.id)!.position, 1);
    for (const item of retained) assert.deepEqual(final.find(row => row.id === item.id), item);
    assert.equal((await summary(buyer)).count, 4);
  });

  test("duplicate variant adds preserve row/time; conflicting POST cannot replace a selection", async () => {
    const buyer = await actor(), f = await fixture(), v = await variantProduct(f), selected = v.variants[0]!.id;
    const responses = await Promise.all(Array.from({ length: 8 }, () => start(mutate("add", buyer, f.category.id, v.product.id, selected))));
    assert.ok(responses.every(response => response.status === 200), JSON.stringify(responses.map(response => response.body)));
    assert.equal(responses.filter(response => response.body.data.changed).length, 1);
    const stored = await memberships(buyer);
    assert.equal(stored.length, 1); assert.equal(stored[0]!.items.length, 1);
    const retry = await mutate("add", buyer, f.category.id.toUpperCase(), v.product.id.toUpperCase(), selected.toUpperCase()).expect(200);
    assert.equal(retry.body.data.changed, false);
    rejected(await mutate("add", buyer, f.category.id, v.product.id, v.variants[1]!.id), 409, "COMPARISON_VARIANT_CONFLICT");
    assert.deepEqual(await memberships(buyer), stored);
  });

  test("competing CAS replacements have one winner and preserve slots; independent columns both change", async () => {
    const buyer = await actor(), f = await fixture(), v = await variantProduct(f), second = await variantProduct(f);
    const original = await seed(buyer, f, v.product.id, v.variants[0]!.id, 0);
    const another = await seed(buyer, f, second.product.id, second.variants[0]!.id, 3);
    const results = await Promise.all([1, 2].map(i => start(mutate("patch", buyer, f.category.id,
      v.product.id, v.variants[i]!.id, v.variants[0]!.id))));
    assert.equal(results.filter(result => result.status === 200).length, 1);
    rejected(results.find(result => result.status !== 200)!, 409, "COMPARISON_SELECTION_CHANGED");
    const winner = (await memberships(buyer))[0]!.items.find(item => item.id === original.id)!;
    assert.equal(winner.position, original.position); assert.deepEqual(winner.createdAt, original.createdAt);
    const retry = await mutate("patch", buyer, f.category.id, v.product.id, winner.selectedVariantId, v.variants[0]!.id).expect(200);
    assert.equal(retry.body.data.changed, false, "Same target already stored is idempotent even with an old expected value");
    assert.deepEqual((await memberships(buyer))[0]!.items.find(item => item.id === original.id), winner);
    await Promise.all([
      mutate("patch", buyer, f.category.id, v.product.id, v.variants[0]!.id, winner.selectedVariantId).expect(200),
      mutate("patch", buyer, f.category.id, second.product.id, second.variants[2]!.id, second.variants[0]!.id).expect(200),
    ]);
    const final = (await memberships(buyer))[0]!.items;
    assert.deepEqual(final.map(item => item.position), [0, 3]);
    assert.equal(final[0]!.selectedVariantId, v.variants[0]!.id);
    assert.equal(final[1]!.selectedVariantId, second.variants[2]!.id);
    assert.deepEqual(final[1]!.createdAt, another.createdAt);
  });

  test("wrong category, omitted/foreign/inactive variant and PATCH of absent item never create membership", async () => {
    const buyer = await actor(), f = await fixture(), other = await fixture(), p = await product(f);
    const v = await variantProduct(f), foreign = await variantProduct(other);
    rejected(await mutate("add", buyer, other.category.id, p.id), 409, "COMPARISON_CATEGORY_MISMATCH");
    rejected(await mutate("add", buyer, f.category.id, v.product.id), 409, "COMPARISON_VARIANT_REQUIRED");
    rejected(await mutate("add", buyer, f.category.id, v.product.id, foreign.variants[0]!.id), 409, "COMPARISON_VARIANT_UNAVAILABLE");
    rejected(await mutate("add", buyer, f.category.id, v.product.id, randomUUID()), 409, "COMPARISON_VARIANT_UNAVAILABLE");
    rejected(await mutate("add", buyer, f.category.id, p.id, v.variants[0]!.id), 409);
    await db.productVariant.update({ where: { id: v.variants[0]!.id }, data: { isActive: false } });
    rejected(await mutate("add", buyer, f.category.id, v.product.id, v.variants[0]!.id), 409, "COMPARISON_VARIANT_UNAVAILABLE");
    rejected(await mutate("patch", buyer, f.category.id, v.product.id, v.variants[1]!.id), 404);
    rejected(await mutate("add", buyer, f.category.id, randomUUID()), 404);
    assert.deepEqual(await memberships(buyer), []);
    await seed(buyer, f, v.product.id, v.variants[1]!.id);
    const before = await memberships(buyer);
    rejected(await mutate("patch", buyer, f.category.id, v.product.id, foreign.variants[0]!.id, v.variants[1]!.id), 409, "COMPARISON_VARIANT_UNAVAILABLE");
    assert.deepEqual(await memberships(buyer), before);
  });

  test("cross-category clear and add follow the proven actor lock order and preserve the other column", async () => {
    const buyer = await actor(), first = await fixture(), second = await fixture();
    const removed = await product(first), retained = await product(second), added = await product(second);
    await seed(buyer, first, removed.id);
    const retainedRow = await seed(buyer, second, retained.id, null, 2);
    const before = await memberships(buyer);
    const barrier = await holdFulfillmentLock(db,
      tx => tx.$queryRaw`SELECT id FROM "User" WHERE id = ${buyer.id}::uuid FOR NO KEY UPDATE`);
    const leading = start(mutate("clear", buyer, first.category.id, removed.id));
    let following: Promise<Response> | undefined;
    try {
      const [leaderPid] = await waitForFulfillmentBlock(db, barrier.pid);
      assert.ok(leaderPid);
      following = start(mutate("add", buyer, second.category.id, added.id));
      // Prove PostgreSQL's follower -> leader -> barrier graph instead of inferring order from sleeps.
      await waitForFulfillmentBlock(db, leaderPid);
      await waitForFulfillmentBlock(db, barrier.pid, 2);
      assert.deepEqual(await memberships(buyer), before);
    } finally {
      barrier.release();
      try { await barrier.done; }
      finally { await Promise.allSettled([leading, ...(following ? [following] : [])]); }
    }
    assert.ok(following);
    const firstResult = await leading, secondResult = await following;
    assert.equal(firstResult.status, 200, JSON.stringify(firstResult.body));
    assert.equal(secondResult.status, 200, JSON.stringify(secondResult.body));
    assert.equal(firstResult.body.data.count, 1); assert.equal(secondResult.body.data.count, 2);
    assert.deepEqual((await detail(buyer, first.category.id)).items, []);
    const final = await memberships(buyer);
    assert.deepEqual(final.flatMap(list => list.items).find(item => item.id === retainedRow.id), retainedRow);
    assert.deepEqual((await detail(buyer, second.category.id)).items.map(item => [item.productId, item.position]),
      [[added.id, 0], [retained.id, 2]]);
  });

  for (const kind of ["add", "patch", "remove", "clear"] as const)
    for (const change of ["blocked", "revoked", "expired"] as const)
      test(`${kind} rechecks ${change} identity after a proven actor lock wait`, async () => {
        const buyer = await actor(), f = await fixture(), v = await variantProduct(f), retained = await product(f);
        await seed(buyer, f, retained.id, null, 3);
        if (kind !== "add") await seed(buyer, f, v.product.id, v.variants[0]!.id, 1);
        const before = await memberships(buyer), effects = await businessState(f, [buyer]);
        const barrier = await holdFulfillmentLock(db,
          tx => tx.$queryRaw`SELECT id FROM "User" WHERE id = ${buyer.id}::uuid FOR NO KEY UPDATE`,
          async tx => {
            if (change === "blocked") await tx.user.update({ where: { id: buyer.id }, data: { status: "BLOCKED" } });
            else if (change === "revoked") await tx.authSession.update({ where: { id: buyer.sessionId }, data: { revokedAt: new Date() } });
            else await tx.$executeRaw`UPDATE "AuthSession" SET "createdAt" = clock_timestamp() - interval '1 day',
              "expiresAt" = clock_timestamp() - interval '1 second' WHERE id = ${buyer.sessionId}::uuid`;
          });
        const pending = start(mutate(kind, buyer, f.category.id, v.product.id, v.variants[1]!.id, v.variants[0]!.id));
        try {
          await waitForFulfillmentBlock(db, barrier.pid);
          assert.deepEqual(await memberships(buyer), before);
        } finally {
          barrier.release();
          try { await barrier.done; } finally { await Promise.allSettled([pending]); }
        }
        rejected(await pending, change === "blocked" ? 403 : 401, change === "blocked" ? "ACCOUNT_BLOCKED" : "SESSION_EXPIRED");
        assert.deepEqual(await memberships(buyer), before);
        assert.deepEqual(await businessState(f, [buyer]), effects);
      });

  for (const kind of ["add", "patch"] as const)
    test(`${kind} checks seller status after waiting for its owner lock`, async () => {
      const buyer = await actor(), f = await fixture(), v = await variantProduct(f);
      if (kind === "patch") await seed(buyer, f, v.product.id, v.variants[0]!.id);
      const before = await memberships(buyer);
      const barrier = await holdFulfillmentLock(db,
        tx => tx.$queryRaw`SELECT id FROM "User" WHERE id = ${f.owner.id}::uuid FOR NO KEY UPDATE`,
        tx => tx.user.update({ where: { id: f.owner.id }, data: { status: "BLOCKED" } }));
      const pending = start(mutate(kind, buyer, f.category.id, v.product.id, v.variants[1]!.id, v.variants[0]!.id));
      try { await waitForFulfillmentBlock(db, barrier.pid); }
      finally {
        barrier.release();
        try { await barrier.done; } finally { await Promise.allSettled([pending]); }
      }
      rejected(await pending, 404);
      assert.deepEqual(await memberships(buyer), before);
    });

  for (const kind of ["add", "patch"] as const)
    test(`${kind} rechecks session revocation after a later Store lock wait`, async () => {
      const buyer = await actor(), f = await fixture(), v = await variantProduct(f);
      if (kind === "patch") await seed(buyer, f, v.product.id, v.variants[0]!.id);
      const before = await memberships(buyer);
      const barrier = await holdFulfillmentLock(db,
        tx => tx.$queryRaw`SELECT id FROM "Store" WHERE id = ${f.store.id}::uuid FOR NO KEY UPDATE`,
        tx => tx.authSession.update({ where: { id: buyer.sessionId }, data: { revokedAt: new Date() } }));
      const pending = start(mutate(kind, buyer, f.category.id, v.product.id, v.variants[1]!.id, v.variants[0]!.id));
      try { await waitForFulfillmentBlock(db, barrier.pid); }
      finally {
        barrier.release();
        try { await barrier.done; } finally { await Promise.allSettled([pending]); }
      }
      rejected(await pending, 401, "SESSION_EXPIRED");
      assert.deepEqual(await memberships(buyer), before);
    });

  test("add locks Product before insertion and observes an archive committed during that wait", async () => {
    const buyer = await actor(), f = await fixture(), p = await product(f);
    const barrier = await holdFulfillmentLock(db,
      tx => tx.$queryRaw`SELECT id FROM "Product" WHERE id = ${p.id}::uuid FOR NO KEY UPDATE`,
      tx => tx.product.update({ where: { id: p.id }, data: { publicationStatus: "ARCHIVED" } }));
    const pending = start(mutate("add", buyer, f.category.id, p.id));
    try { await waitForFulfillmentBlock(db, barrier.pid); }
    finally {
      barrier.release();
      try { await barrier.done; } finally { await Promise.allSettled([pending]); }
    }
    rejected(await pending, 404);
    assert.deepEqual(await memberships(buyer), []);
  });

  test("hidden product/store/owner/category ancestors retain only placeholders and recover identical membership", async () => {
    const buyer = await actor(), outsider = await actor(), f = await fixture(), v = await variantProduct(f);
    const attribute = await db.categoryAttribute.create({ data: { categoryId: f.category.id, name: "Material",
      slug: `material-${randomUUID()}`, type: "TEXT", comparable: true } });
    await db.productAttributeValue.create({ data: { productId: v.product.id, attributeId: attribute.id,
      textValue: "HIDDEN-COMPARISON-CANARY-ATTRIBUTE" } });
    await db.product.update({ where: { id: v.product.id }, data: { name: "HIDDEN-COMPARISON-CANARY-PRODUCT" } });
    await db.store.update({ where: { id: f.store.id }, data: { name: "HIDDEN-COMPARISON-CANARY-STORE" } });
    const membership = await seed(buyer, f, v.product.id, v.variants[0]!.id, 2);
    const stored = await memberships(buyer);
    const hidden = async (hiddenCategory = false) => {
      const response = await detail(buyer, f.category.id);
      assert.deepEqual(response.items, [{ productId: v.product.id, selectedVariantId: v.variants[0]!.id,
        position: 2, addedAt: membership.createdAt.toISOString(), state: "UNAVAILABLE", product: null }]);
      assert.equal(response.count, 1); assert.equal(response.totalCount, 1);
      assert.doesNotMatch(JSON.stringify(response), /HIDDEN-COMPARISON-CANARY/);
      if (hiddenCategory) {
        assert.equal(response.category, null); assert.equal(response.unavailable, true);
        assert.deepEqual(response.attributes, []);
        const listing = await index(buyer);
        assert.deepEqual(listing.lists, [{ categoryId: f.category.id, category: null, unavailable: true, count: 1 }]);
        rejected(await read(outsider, `/${f.category.id}`), 404);
      }
      assert.deepEqual(await summary(buyer, [v.product.id]), { count: 1,
        items: [{ productId: v.product.id, categoryId: f.category.id, selectedVariantId: v.variants[0]!.id }] });
      rejected(await mutate("add", outsider, f.category.id, v.product.id, v.variants[0]!.id), 404);
      assert.deepEqual(await memberships(buyer), stored, "Hidden reads must not delete, repair or touch membership");
    };
    for (const publicationStatus of ["ARCHIVED", "BLOCKED", "DRAFT"] as const) {
      await db.product.update({ where: { id: v.product.id }, data: { publicationStatus } }); await hidden();
    }
    await db.product.update({ where: { id: v.product.id }, data: { publicationStatus: "ACTIVE" } });
    for (const status of ["BLOCKED", "PENDING_REVIEW"] as const) {
      await db.store.update({ where: { id: f.store.id }, data: { status } }); await hidden();
    }
    await db.store.update({ where: { id: f.store.id }, data: { status: "ACTIVE" } });
    await db.user.update({ where: { id: f.owner.id }, data: { status: "BLOCKED" } }); await hidden();
    await db.user.update({ where: { id: f.owner.id }, data: { status: "ACTIVE" } });
    for (const id of [f.category.id, f.parent.id]) {
      await db.category.update({ where: { id }, data: { status: "INACTIVE" } }); await hidden(true);
      await db.category.update({ where: { id }, data: { status: "ACTIVE" } });
    }
    assert.equal((await detail(buyer, f.category.id)).items[0]!.state, "PUBLIC");
    assert.deepEqual(await memberships(buyer), stored);
    await db.category.update({ where: { id: f.parent.id }, data: { status: "INACTIVE" } });
    await mutate("remove", buyer, f.category.id, v.product.id).expect(200);
    assert.equal((await index(buyer)).count, 0);
    await mutate("clear", buyer, f.category.id, v.product.id).expect(200);
    assert.ok(await db.product.findUnique({ where: { id: v.product.id } }));
  });

  test("inactive selection cannot silently fall back to live base/another variant; explicit replacement restores offer", async () => {
    const buyer = await actor(), f = await fixture(), v = await variantProduct(f);
    const original = await seed(buyer, f, v.product.id, v.variants[0]!.id, 1);
    await db.productVariant.update({ where: { id: v.variants[0]!.id }, data: { isActive: false } });
    const column = (await detail(buyer, f.category.id)).items[0]!;
    assert.equal(column.state, "VARIANT_UNAVAILABLE");
    assert.equal(column.selectedVariantId, v.variants[0]!.id);
    assert.ok(column.product);
    assert.equal(column.product.selectedVariant, null);
    for (const key of ["sku", "regularPriceMinor", "salePriceMinor", "effectivePriceMinor", "discountPercent", "stockQuantity"] as const)
      assert.equal(column.product[key], null, `${key} must not fall back`);
    assert.equal(column.product.availability, "UNAVAILABLE");
    assert.deepEqual(column.product.variants.map(item => item.id).sort(), v.variants.slice(1).map(item => item.id).sort());
    await db.productVariant.update({ where: { id: v.variants[1]!.id }, data: { salePriceOverrideMinor: 12345n, stockQuantity: 0 } });
    await mutate("patch", buyer, f.category.id, v.product.id, v.variants[1]!.id, v.variants[0]!.id).expect(200);
    const restored = (await detail(buyer, f.category.id)).items[0]!;
    assert.equal(restored.state, "PUBLIC");
    assert.equal(restored.product!.selectedVariant!.id, v.variants[1]!.id);
    assert.equal(restored.product!.regularPriceMinor, "9007199254740994");
    assert.equal(restored.product!.effectivePriceMinor, "12345");
    assert.equal(restored.product!.availability, "OUT_OF_STOCK");
    assert.equal(restored.product!.stockQuantity, 0);
    assert.equal(restored.position, original.position); assert.equal(restored.addedAt, original.createdAt.toISOString());
  });

  test("canonical comparable cells distinguish zero/false/missing, sort sets and suppress hidden values", async () => {
    const buyer = await actor(), f = await fixture(), first = await product(f), second = await product(f), missing = await product(f);
    const numeric = await db.categoryAttribute.create({ data: { categoryId: f.category.id, name: "Number", slug: `number-${randomUUID()}`,
      type: "NUMBER", comparable: true, unit: "kg", displayOrder: 1 } });
    const boolean = await db.categoryAttribute.create({ data: { categoryId: f.category.id, name: "Boolean", slug: `bool-${randomUUID()}`,
      type: "BOOLEAN", comparable: true, displayOrder: 0 } });
    const multi = await db.categoryAttribute.create({ data: { categoryId: f.category.id, name: "Set", slug: `set-${randomUUID()}`,
      type: "MULTISELECT", comparable: true, displayOrder: 2 } });
    const allMissing = await db.categoryAttribute.create({ data: { categoryId: f.category.id, name: "Empty", slug: `empty-${randomUUID()}`,
      type: "TEXT", comparable: true, displayOrder: 3 } });
    await db.categoryAttribute.create({ data: { categoryId: f.category.id, name: "Excluded", slug: `excluded-${randomUUID()}`,
      type: "TEXT", comparable: false, displayOrder: 0 } });
    await db.categoryAttribute.create({ data: { categoryId: f.category.id, name: "Inactive", slug: `inactive-${randomUUID()}`,
      type: "TEXT", comparable: true, status: "INACTIVE", displayOrder: 0 } });
    const options = [];
    for (const [sortOrder, label] of ["First label", "Second label", "Retired label"].entries())
      options.push(await db.categoryAttributeOption.create({ data: { attributeId: multi.id, label, value: label, sortOrder } }));
    await db.productAttributeValue.create({ data: { productId: first.id, attributeId: numeric.id, numberValue: "0" } });
    await db.productAttributeValue.create({ data: { productId: second.id, attributeId: numeric.id, numberValue: "9007199254740993.123456789" } });
    await db.productAttributeValue.create({ data: { productId: first.id, attributeId: boolean.id, booleanValue: false } });
    await db.productAttributeValue.create({ data: { productId: second.id, attributeId: boolean.id, booleanValue: true } });
    // The existing catalog constraint forbids null scalar rows; absence is the representable missing value.
    for (const [item, selections] of [[first, options], [second, [...options].reverse()]] as const)
      await db.productAttributeValue.create({ data: { productId: item.id, attributeId: multi.id,
        selections: { create: selections.map(option => ({ optionId: option.id })) } } });
    await db.categoryAttributeOption.update({ where: { id: options[2]!.id }, data: { isActive: false } });
    for (const [position, item] of [first, second, missing].entries()) await seed(buyer, f, item.id, null, position);
    const view = await detail(buyer, f.category.id);
    assert.deepEqual(view.attributes.map(attribute => attribute.id), [boolean.id, numeric.id, multi.id, allMissing.id]);
    const cells = (id: string) => view.attributes.find(attribute => attribute.id === id)!.values;
    assert.equal(cells(boolean.id)[first.id]!.value, false);
    assert.equal(cells(boolean.id)[second.id]!.value, true);
    assert.deepEqual(cells(boolean.id)[missing.id], { value: null, displayValue: null });
    assert.equal(cells(numeric.id)[first.id]!.value, "0");
    assert.equal(cells(numeric.id)[second.id]!.value, "9007199254740993.123456789");
    assert.deepEqual(cells(numeric.id)[missing.id], { value: null, displayValue: null });
    assert.equal(view.attributes.find(attribute => attribute.id === numeric.id)!.unit, "kg");
    const canonicalSet = options.slice(0, 2).map(option => option.id).sort();
    for (const item of [first, second]) {
      assert.deepEqual(cells(multi.id)[item.id]!.value, canonicalSet);
      assert.doesNotMatch(cells(multi.id)[item.id]!.displayValue!, /Retired label/);
    }
    for (const item of [first, second, missing]) assert.deepEqual(cells(allMissing.id)[item.id], { value: null, displayValue: null });
    const before = await memberships(buyer);
    await db.product.update({ where: { id: first.id }, data: { publicationStatus: "ARCHIVED" } });
    const hidden = await detail(buyer, f.category.id);
    for (const attribute of hidden.attributes) assert.deepEqual(attribute.values[first.id], { value: null, displayValue: null });
    assert.deepEqual(await memberships(buyer), before);
  });

  test("comparison operations preserve pre-existing Cart/Favorite and every scoped business side effect", async () => {
    const buyer = await actor("ADMIN"), other = await actor(), f = await fixture(), v = await variantProduct(f), p = await product(f);
    await seed(other, f, p.id);
    await db.favorite.create({ data: { userId: buyer.id, productId: p.id } });
    await request(app).post("/api/v1/cart/items").set("Authorization", buyer.bearer)
      .set("Origin", process.env.APP_ORIGIN!).set("Idempotency-Key", randomUUID())
      .send({ productId: v.product.id, variantId: v.variants[1]!.id, quantity: 2 }).expect(201);
    const before = await businessState(f, [buyer, other]), foreign = await memberships(other);
    await mutate("add", buyer, f.category.id, v.product.id, v.variants[0]!.id).expect(200);
    await mutate("add", buyer, f.category.id, p.id).expect(200);
    await mutate("patch", buyer, f.category.id, v.product.id, v.variants[2]!.id, v.variants[0]!.id).expect(200);
    await detail(buyer, f.category.id); await index(buyer); await summary(buyer, [p.id, v.product.id]);
    await mutate("remove", buyer, f.category.id, p.id).expect(200);
    await mutate("clear", buyer, f.category.id, v.product.id).expect(200);
    await mutate("clear", buyer, f.category.id, randomUUID()).expect(200);
    await mutate("remove", buyer, randomUUID(), randomUUID()).expect(200);
    assert.equal((await summary(buyer)).count, 0);
    assert.deepEqual(await memberships(other), foreign);
    assert.deepEqual(await businessState(f, [buyer, other]), before,
      "Comparison cannot mutate Product/stock, Cart/Favorite, order/payment, inventory, audit, notification, idempotency or analytics");
  });
});
