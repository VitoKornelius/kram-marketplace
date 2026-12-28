import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setImmediate as yieldTurn } from "node:timers/promises";
import { after, describe, test } from "node:test";
import request, { type Response } from "supertest";
import type { CartAddReceipt, CartDTO, CartItemDTO, CartMutationReceipt } from "@marketplace/shared";
import type { Prisma } from "../src/generated/prisma/client.js";
import { deactivateFixtureCategories } from "./helpers/fixture-cleanup.js";

// Independent HTTP/committed-DB tests: do not import cart parsers, serializers,
// pricing, visibility or transaction helpers from the implementation under test.
const testDatabase = process.env.DATABASE_TEST_URL;
if (testDatabase) {
  const parsed = new URL(testDatabase);
  assert.ok(["postgres:", "postgresql:"].includes(parsed.protocol));
  assert.match(decodeURIComponent(parsed.pathname.slice(1)), /(?:^|[_-])test(?:ing)?(?:$|[_-])/i,
    "Cart adversarial writes require an explicitly named isolated test database");
}
process.env.DATABASE_URL = testDatabase ?? "postgresql://test:test@127.0.0.1:1/cart_adversarial_test";
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "cart-adversarial-fixture-only-secret-".repeat(4);
process.env.APP_ORIGIN = "http://localhost:8088";
process.env.COOKIE_SECURE = "false";
process.env.LOG_LEVEL = "silent";
const { createApp } = await import("../src/app.js");
const { db } = await import("../src/db.js");
const { signAccess } = await import("../src/auth/crypto.js");
const app = createApp({ credentialLimit: 1000, mailer: async () => {} });
const prefix = `cart-adv-${randomUUID().slice(0, 8)}`;
const origin = process.env.APP_ORIGIN;
const actorIds: string[] = [], categoryIds: string[] = [];
const MAX = 9223372036854775807n;
type Actor = { id: string; sessionId: string; bearer: string };
type Fixture = Awaited<ReturnType<typeof fixture>>;
type ProductSeed = Partial<Pick<Prisma.ProductUncheckedCreateInput,
  "name" | "priceMinor" | "salePriceMinor" | "stockQuantity" | "publicationStatus">>;
type Tx = Prisma.TransactionClient;

async function actor(role: "USER" | "ADMIN" = "USER"): Promise<Actor> {
  const row = await db.user.create({ data: { email: `${prefix}-${randomUUID()}@example.invalid`, role,
    firstName: "Cart", lastName: "Independent fixture", passwordHash: "unused-fixture-only-password" } });
  actorIds.push(row.id);
  const session = await db.authSession.create({ data: { userId: row.id,
    refreshTokenHash: randomUUID().replaceAll("-", "") + randomUUID().replaceAll("-", ""),
    expiresAt: new Date(Date.now() + 3_600_000) } });
  return { id: row.id, sessionId: session.id, bearer: `Bearer ${await signAccess(row.id, session.id)}` };
}
async function fixture() {
  const owner = await actor();
  const store = await db.store.create({ data: { ownerId: owner.id, name: "Public saved store", slug: `${prefix}-${randomUUID()}`,
    shortDescription: "Independent cart fixture", status: "ACTIVE" } });
  const slug = `${prefix}-${randomUUID()}`;
  const parent = await db.category.create({ data: { name: "Cart ancestor", slug, path: slug } });
  const category = await db.category.create({ data: { name: "Cart leaf", parentId: parent.id, slug: "leaf", path: `${slug}/leaf` } });
  categoryIds.push(parent.id, category.id);
  return { owner, store, parent, category };
}
async function simple(f: Fixture, seed: ProductSeed = {}) {
  return db.$transaction(async tx => {
    const product = await tx.product.create({ data: { storeId: f.store.id, categoryId: f.category.id,
      name: "Public saved product", slug: `${prefix}-${randomUUID()}`, description: "Public fixture description",
      priceMinor: 100n, stockQuantity: 20, publicationStatus: "ACTIVE", publishedAt: new Date("2026-01-01T00:00:00Z"), ...seed } });
    await tx.skuRegistry.create({ data: { storeId: f.store.id, productId: product.id, sku: `CARTADV-${product.id.toUpperCase()}` } });
    return product;
  });
}
async function variants(f: Fixture) {
  return db.$transaction(async tx => {
    const product = await tx.product.create({ data: { storeId: f.store.id, categoryId: f.category.id,
      name: "Public variant product", slug: `${prefix}-${randomUUID()}`, description: "Variant fixture",
      priceMinor: 100n, salePriceMinor: 80n, hasVariants: true, stockQuantity: null,
      publicationStatus: "ACTIVE", publishedAt: new Date("2026-01-01T00:00:00Z") } });
    const option = await tx.productOption.create({ data: { productId: product.id, name: "Size", position: 0,
      values: { create: [{ label: "Small", value: "small", position: 0 }, { label: "Large", value: "large", position: 1 }] } },
      include: { values: { orderBy: { position: "asc" } } } });
    const rows = [];
    for (const [index, value] of option.values.entries()) {
      const row = await tx.productVariant.create({ data: { productId: product.id, storeId: f.store.id, combinationKey: value.id,
        stockQuantity: 7, priceOverrideMinor: index === 0 ? 120n : null, salePriceOverrideMinor: index === 0 ? null : 0n,
        optionValues: { create: { productOptionId: option.id, optionValueId: value.id } } } });
      await tx.skuRegistry.create({ data: { storeId: f.store.id, variantId: row.id, sku: `CARTADV-${row.id.toUpperCase()}` } });
      rows.push(row);
    }
    return { product, variants: rows, option };
  });
}
function send(method: "post" | "patch" | "delete", path: string, as: Actor, body: object, key = randomUUID()) {
  return request(app)[method](`/api/v1${path}`).set("Authorization", as.bearer).set("Origin", origin)
    .set("Idempotency-Key", key).send(body).timeout({ response: 12_000, deadline: 15_000 });
}
function add(as: Actor, productId: string, quantity = 1, variantId: string | null = null, key = randomUUID()) {
  return send("post", "/cart/items", as, { productId, variantId, quantity }, key);
}
function selection(as: Actor, expectedVersion: number, cartItemIds: string[], isSelected: boolean, key = randomUUID()) {
  return send("patch", "/cart/selection", as, { expectedVersion, cartItemIds, isSelected }, key);
}
async function cart(as: Actor): Promise<CartDTO> {
  const response = await request(app).get("/api/v1/cart").set("Authorization", as.bearer)
    .timeout({ response: 12_000, deadline: 15_000 }).expect(200);
  assert.equal(response.headers["cache-control"], "no-store");
  return response.body.data;
}
function lines(value: CartDTO) { return value.groups.flatMap(group => group.items); }
function line(value: CartDTO, id: string) { const row = lines(value).find(item => item.id === id); assert.ok(row); return row; }
function error(response: Response, status: number, code: string) {
  assert.equal(response.status, status, JSON.stringify(response.body));
  assert.equal(response.body.error.code, code); assert.ok(response.body.error.requestId);
}
async function state(as: Actor) {
  return db.cart.findUniqueOrThrow({ where: { userId: as.id }, include: { items: { orderBy: { id: "asc" } } } });
}
function gate<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
async function hold(lock: (tx: Tx) => Promise<unknown>, change?: (tx: Tx) => Promise<unknown>) {
  const entered = gate<number>(), released = gate<void>();
  const done = db.$transaction(async tx => {
    await lock(tx);
    const [backend] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid()::integer AS pid`;
    entered.resolve(backend!.pid);
    await released.promise;
    if (change) await change(tx);
  }, { timeout: 15_000, maxWait: 5_000 });
  const pid = await Promise.race([entered.promise, done.then(() => { throw new Error("Barrier ended before acquiring its row"); })]);
  return { pid, release: () => released.resolve(), done };
}
async function blockedBy(pid: number, minimum = 1): Promise<number[]> {
  // Observe PostgreSQL's actual wait graph, never assume that elapsed time means
  // middleware, the idempotency claim, or a particular row lock has been reached.
  const deadline = Date.now() + 5_000;
  do {
    const blocked = await db.$queryRaw<{ pid: number }[]>`WITH RECURSIVE waiting(pid) AS (
      SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND ${pid}::integer = ANY(pg_blocking_pids(pid))
      UNION
      SELECT activity.pid FROM pg_stat_activity activity JOIN waiting prior ON prior.pid = ANY(pg_blocking_pids(activity.pid))
      WHERE activity.datname = current_database()
    ) SELECT pid::integer FROM waiting ORDER BY pid`;
    if (blocked.length >= minimum) return blocked.map(row => row.pid);
    assert.ok(Date.now() < deadline, `Expected ${minimum} transaction(s) waiting behind PostgreSQL backend ${pid}`);
    await yieldTurn();
  } while (true);
}
async function sideEffects(as: Actor, f: Fixture) {
  const values = await Promise.all([
    db.product.findMany({ where: { storeId: f.store.id }, select: { id: true, stockQuantity: true }, orderBy: { id: "asc" } }),
    db.productVariant.findMany({ where: { storeId: f.store.id }, select: { id: true, stockQuantity: true }, orderBy: { id: "asc" } }),
    db.inventoryMovement.count({ where: { storeId: f.store.id } }),
    db.checkoutOrder.count({ where: { buyerId: as.id } }),
    db.storeOrder.count({ where: { OR: [{ buyerId: as.id }, { storeId: f.store.id }] } }),
    db.orderItem.count({ where: { storeId: f.store.id } }),
    db.payment.count({ where: { checkoutOrder: { buyerId: as.id } } }),
    db.orderStatusHistory.count({ where: { storeOrder: { OR: [{ buyerId: as.id }, { storeId: f.store.id }] } } }),
    db.productStatusHistory.count({ where: { product: { storeId: f.store.id } } }),
    db.storeStatusHistory.count({ where: { storeId: f.store.id } }),
    db.favorite.count({ where: { userId: as.id } }),
    db.analyticsEvent.count({ where: { OR: [{ userId: as.id }, { storeId: f.store.id }] } }),
  ]);
  return values;
}
function unavailable(row: CartItemDTO, reason: CartItemDTO["unavailabilityReason"]) {
  assert.equal(row.eligible, false); assert.equal(row.unavailabilityReason, reason);
  assert.equal(row.product.href, null); assert.equal(row.image, null);
  assert.equal(row.availableQuantity, null); assert.equal(row.maxQuantity, null);
  assert.equal(row.regularUnitPriceMinor, null); assert.equal(row.effectiveUnitPriceMinor, null); assert.equal(row.lineSubtotalMinor, null);
}

// Block21 adds one immutable analytics event per successful add operation.
// Every other observed commerce/stock side effect must remain exactly unchanged.
function withAddedEvents(before: Awaited<ReturnType<typeof sideEffects>>, count: number) {
  return [...before.slice(0, -1), Number(before.at(-1)) + count];
}

after(async () => {
  try {
    if (testDatabase && actorIds.length) {
      await db.authSession.updateMany({ where: { userId: { in: actorIds } }, data: { revokedAt: new Date() } });
      // Retain evidence/append-only histories, following the existing HTTP suite.
      await db.user.updateMany({ where: { id: { in: actorIds } }, data: { status: "BLOCKED", blockedAt: new Date(), blockedReason: "Completed independent cart fixtures" } });
      await deactivateFixtureCategories(db, categoryIds);
    }
  } finally { await db.$disconnect(); }
});

describe("independent cart adversarial HTTP and database boundaries", {
  skip: testDatabase ? false : "Set DATABASE_TEST_URL to an isolated migrated test database", concurrency: false,
}, () => {
  test("simultaneous first GETs and first add share one permanent cart and consistent read snapshots", async () => {
    const f = await fixture(), buyer = await actor(), product = await simple(f);
    const effects = await sideEffects(buyer, f);
    const [receipt, reads] = await Promise.all([
      add(buyer, product.id).expect(201).then(response => response.body.data as CartAddReceipt),
      Promise.all([cart(buyer), cart(buyer), cart(buyer), cart(buyer)]),
    ]);
    for (const read of reads) {
      assert.equal(read.id, receipt.cartId);
      assert.ok(read.version === 1 || read.version === 2);
      assert.equal(read.lineCount, read.version - 1);
      assert.equal(read.unitCount, read.version - 1);
    }
    assert.equal(await db.cart.count({ where: { userId: buyer.id } }), 1);
    const final = await cart(buyer), before = await state(buyer);
    assert.equal(final.id, receipt.cartId); assert.equal(final.version, 2); assert.equal(final.lineCount, 1);
    await cart(buyer); await cart(buyer);
    assert.deepEqual(await state(buyer), before, "Existing GET must preserve every persisted observation and timestamp");
    assert.deepEqual(await sideEffects(buyer, f), withAddedEvents(effects, 1));
  });

  test("different keys sum under contention, preserve deselection/baseline, and never reserve stock", async () => {
    const f = await fixture(), buyer = await actor(), product = await simple(f);
    const created = (await add(buyer, product.id, 2).expect(201)).body.data as CartAddReceipt;
    await selection(buyer, created.version, [created.itemId], false).expect(200);
    const before = await state(buyer), effects = await sideEffects(buyer, f);
    await db.product.update({ where: { id: product.id }, data: { priceMinor: 150n } });
    const barrier = await hold(tx => tx.$queryRaw`SELECT id FROM "User" WHERE id = ${buyer.id}::uuid FOR NO KEY UPDATE`);
    const pending = [add(buyer, product.id, 3), add(buyer, product.id, 4)].map(req => req.then(response => response));
    try { await blockedBy(barrier.pid, 2); } finally { barrier.release(); await barrier.done; }
    for (const response of await Promise.all(pending)) assert.equal(response.status, 200, JSON.stringify(response.body));
    const current = await state(buyer), dto = await cart(buyer);
    assert.equal(current.version, before.version + 2); assert.equal(current.items.length, 1);
    assert.equal(current.items[0]!.quantity, 9); assert.equal(current.items[0]!.isSelected, false);
    for (const field of ["id", "itemKey", "addedAt", "addedUnitPriceMinor", "displaySnapshot"] as const)
      assert.deepEqual(current.items[0]![field], before.items[0]![field]);
    assert.equal(line(dto, created.itemId).priceChanged, true);
    assert.equal(line(dto, created.itemId).addedUnitPriceMinor, "100");
    assert.equal(dto.eligibleSelectedSubtotalMinor, "0"); assert.equal(dto.selectionReady, false);
    assert.deepEqual(await sideEffects(buyer, f), withAddedEvents(effects, 2));
  });

  test("an in-flight same-key duplicate adds once, later replays its receipt and rejects a changed payload", async () => {
    const f = await fixture(), buyer = await actor(), product = await simple(f), key = randomUUID();
    await cart(buyer);
    const barrier = await hold(tx => tx.$queryRaw`SELECT id FROM "User" WHERE id = ${buyer.id}::uuid FOR NO KEY UPDATE`);
    const first = add(buyer, product.id, 2, null, key).then(response => response);
    try {
      await blockedBy(barrier.pid);
      error(await add(buyer, product.id, 2, null, key), 409, "IDEMPOTENCY_IN_PROGRESS");
    } finally { barrier.release(); await barrier.done; }
    const committed = await first; assert.equal(committed.status, 201);
    const saved = await state(buyer);
    const replay = await add(buyer, product.id, 2, null, key);
    assert.equal(replay.status, 201); assert.deepEqual(replay.body, committed.body);
    error(await add(buyer, product.id, 3, null, key), 409, "IDEMPOTENCY_CONFLICT");
    assert.deepEqual(await state(buyer), saved); assert.equal(saved.items[0]!.quantity, 2); assert.equal(saved.version, 2);
    assert.deepEqual(Object.keys(committed.body.data).sort(), ["affectedItemIds", "cartId", "changed", "created", "isSelected", "itemId", "quantity", "version"]);
    const record = await db.idempotencyRecord.findFirstOrThrow({ where: { actorUserId: buyer.id, key } });
    assert.deepEqual(record.responseBody, committed.body, "Stored results contain the receipt, without a private cart or live prices");
  });

  test("two stock-boundary adds commit one winner and replay the terminal refusal after stock increases", async () => {
    const f = await fixture(), buyer = await actor(), product = await simple(f, { stockQuantity: 5 });
    const first = (await add(buyer, product.id, 4).expect(201)).body.data as CartAddReceipt;
    const effects = await sideEffects(buyer, f), keys = [randomUUID(), randomUUID()];
    const barrier = await hold(tx => tx.$queryRaw`SELECT id FROM "User" WHERE id = ${buyer.id}::uuid FOR NO KEY UPDATE`);
    const pending = keys.map(key => add(buyer, product.id, 1, null, key).then(response => response));
    try { await blockedBy(barrier.pid, 2); } finally { barrier.release(); await barrier.done; }
    const results = await Promise.all(pending);
    assert.deepEqual(results.map(response => response.status).sort(), [200, 409]);
    const failedIndex = results.findIndex(response => response.status === 409);
    error(results[failedIndex]!, 409, "INSUFFICIENT_STOCK");
    const before = await state(buyer);
    assert.equal(before.version, first.version + 1); assert.equal(before.items[0]!.quantity, 5);
    assert.deepEqual(await sideEffects(buyer, f), withAddedEvents(effects, 1));
    await db.product.update({ where: { id: product.id }, data: { stockQuantity: 6 } });
    const replay = await add(buyer, product.id, 1, null, keys[failedIndex]!);
    assert.deepEqual(replay.body, results[failedIndex]!.body); assert.equal(replay.status, 409);
    assert.deepEqual(await state(buyer), before);
  });

  test("no-ops preserve version/timestamps, stale no-ops conflict, and normalized selection replay precedes version checks", async () => {
    const f = await fixture(), buyer = await actor(), one = await simple(f), two = await simple(f);
    const a = (await add(buyer, one.id).expect(201)).body.data as CartAddReceipt;
    const b = (await add(buyer, two.id).expect(201)).body.data as CartAddReceipt;
    const before = await state(buyer);
    const noop = await send("patch", `/cart/items/${a.itemId}`, buyer, { expectedVersion: b.version, quantity: 1 }).expect(200);
    assert.equal(noop.body.data.changed, false); assert.equal(noop.body.data.version, b.version);
    assert.equal((await selection(buyer, b.version, [a.itemId, b.itemId], true).expect(200)).body.data.changed, false);
    assert.deepEqual(await state(buyer), before);
    error(await send("patch", `/cart/items/${a.itemId}`, buyer, { expectedVersion: a.version, quantity: 1 }), 409, "VERSION_CONFLICT");
    const key = randomUUID(), changed = await selection(buyer, b.version, [b.itemId.toUpperCase(), a.itemId.toUpperCase()], false, key).expect(200);
    assert.equal(changed.body.data.version, b.version + 1);
    const replay = await selection(buyer, b.version, [a.itemId, b.itemId], false, key).expect(200);
    assert.deepEqual(replay.body, changed.body);
    assert.deepEqual((await state(buyer)).items.map(item => item.isSelected), [false, false]);
    error(await selection(buyer, b.version, [a.itemId, b.itemId], false), 409, "VERSION_CONFLICT");
  });

  test("foreign IDs make selection atomic and neither buyer nor admin can mutate another buyer's line", async () => {
    const f = await fixture(), buyer = await actor(), other = await actor(), admin = await actor("ADMIN"), product = await simple(f);
    const own = (await add(buyer, product.id).expect(201)).body.data as CartAddReceipt;
    const foreign = (await add(other, product.id).expect(201)).body.data as CartAddReceipt;
    const before = await state(buyer), otherBefore = await state(other);
    error(await selection(buyer, own.version, [own.itemId, foreign.itemId], false), 404, "RESOURCE_NOT_FOUND");
    assert.deepEqual(await state(buyer), before); assert.deepEqual(await state(other), otherBefore);
    for (const as of [buyer, admin]) {
      error(await send("patch", `/cart/items/${foreign.itemId}`, as, { expectedVersion: foreign.version, quantity: 2 }), 404, "RESOURCE_NOT_FOUND");
      error(await send("delete", `/cart/items/${foreign.itemId}`, as, { expectedVersion: foreign.version }), 404, "RESOURCE_NOT_FOUND");
      error(await selection(as, foreign.version, [foreign.itemId], false), 404, "RESOURCE_NOT_FOUND");
    }
    assert.deepEqual(await state(other), otherBefore);
  });

  test("set versus add and selection versus remove preserve the winning intent without resurrection", async () => {
    const f = await fixture(), buyer = await actor(), product = await simple(f);
    const added = (await add(buyer, product.id, 2).expect(201)).body.data as CartAddReceipt;
    const effects = await sideEffects(buyer, f);
    // Queue add ahead of set behind the actor row, then prove the second request
    // has reached its own lock wait before releasing the writer.
    let barrier = await hold(tx => tx.$queryRaw`SELECT id FROM "User" WHERE id = ${buyer.id}::uuid FOR NO KEY UPDATE`);
    const addPending = add(buyer, product.id, 1).then(response => response);
    let setPending!: Promise<Response>;
    try {
      await blockedBy(barrier.pid);
      setPending = send("patch", `/cart/items/${added.itemId}`, buyer, { expectedVersion: added.version, quantity: 7 }).then(response => response);
      await blockedBy(barrier.pid, 2);
    } finally { barrier.release(); await barrier.done; }
    assert.equal((await addPending).status, 200); error(await setPending, 409, "VERSION_CONFLICT");
    let current = await cart(buyer); assert.equal(line(current, added.itemId).quantity, 3);
    const deleteKey = randomUUID();
    barrier = await hold(tx => tx.$queryRaw`SELECT id FROM "User" WHERE id = ${buyer.id}::uuid FOR NO KEY UPDATE`);
    const deleting = send("delete", `/cart/items/${added.itemId}`, buyer, { expectedVersion: current.version }, deleteKey).then(response => response);
    let selecting!: Promise<Response>;
    try {
      await blockedBy(barrier.pid);
      selecting = selection(buyer, current.version, [added.itemId], false).then(response => response);
      await blockedBy(barrier.pid, 2);
    } finally { barrier.release(); await barrier.done; }
    const removed = await deleting; assert.equal(removed.status, 200);
    const lost = await selecting;
    assert.ok(lost.status === 404 || lost.status === 409, JSON.stringify(lost.body));
    assert.ok(["RESOURCE_NOT_FOUND", "VERSION_CONFLICT"].includes(lost.body.error.code));
    const replay = await send("delete", `/cart/items/${added.itemId}`, buyer, { expectedVersion: current.version }, deleteKey).expect(200);
    assert.deepEqual(replay.body, removed.body);
    current = await cart(buyer); assert.equal(current.lineCount, 0); assert.equal(current.version, added.version + 2);
    error(await send("delete", `/cart/items/${added.itemId}`, buyer, { expectedVersion: current.version }), 404, "RESOURCE_NOT_FOUND");
    assert.deepEqual(await sideEffects(buyer, f), withAddedEvents(effects, 1));
  });

  for (const loss of ["revoked", "expired", "blocked"] as const) {
    test(`a queued add rechecks a ${loss} actor/session after middleware has passed`, async () => {
      const f = await fixture(), buyer = await actor(), product = await simple(f), key = randomUUID();
      if (loss === "expired") await db.authSession.update({ where: { id: buyer.sessionId }, data: { createdAt: new Date(Date.now() - 120_000) } });
      await cart(buyer); const before = await state(buyer), effects = await sideEffects(buyer, f);
      const barrier = await hold(tx => tx.$queryRaw`SELECT id FROM "User" WHERE id = ${buyer.id}::uuid FOR NO KEY UPDATE`,
        tx => loss === "blocked"
          ? tx.user.update({ where: { id: buyer.id }, data: { status: "BLOCKED", blockedAt: new Date(), blockedReason: "Queued access fixture" } })
          : tx.authSession.update({ where: { id: buyer.sessionId }, data: loss === "revoked" ? { revokedAt: new Date() } : { expiresAt: new Date(Date.now() - 1_000) } }));
      const pending = add(buyer, product.id, 1, null, key).then(response => response);
      try { await blockedBy(barrier.pid); } finally { barrier.release(); await barrier.done; }
      error(await pending, loss === "blocked" ? 403 : 401, loss === "blocked" ? "ACCOUNT_BLOCKED" : "SESSION_EXPIRED");
      assert.deepEqual(await state(buyer), before); assert.deepEqual(await sideEffects(buyer, f), effects);
      assert.equal(await db.idempotencyRecord.count({ where: { actorUserId: buyer.id, key, status: "SUCCEEDED" } }), 0);
    });
  }

  test("reciprocal seller/buyer adds take sorted user locks and owners can also buy their own products", async () => {
    const pair = [await fixture(), await fixture()].sort((a, b) => a.owner.id.localeCompare(b.owner.id));
    const low = pair[0]!, high = pair[1]!, lowProduct = await simple(low), highProduct = await simple(high);
    const lowEffects = await sideEffects(low.owner, low), highEffects = await sideEffects(high.owner, high);
    const barrier = await hold(tx => tx.$queryRaw`SELECT id FROM "User" WHERE id = ${high.owner.id}::uuid FOR NO KEY UPDATE`);
    const forward = add(low.owner, highProduct.id).then(response => response);
    let reverse!: Promise<Response>;
    try {
      const [firstPid] = await blockedBy(barrier.pid);
      reverse = add(high.owner, lowProduct.id).then(response => response);
      // The second operation must wait for the first operation's lower User,
      // instead of trying its own higher actor row first and inverting order.
      await blockedBy(firstPid!);
    } finally { barrier.release(); await barrier.done; }
    assert.equal((await forward).status, 201); assert.equal((await reverse).status, 201);
    await add(low.owner, lowProduct.id).expect(201); await add(high.owner, highProduct.id).expect(201);
    assert.equal((await cart(low.owner)).lineCount, 2); assert.equal((await cart(high.owner)).lineCount, 2);
    assert.deepEqual(await sideEffects(low.owner, low), withAddedEvents(lowEffects, 3)); assert.deepEqual(await sideEffects(high.owner, high), withAddedEvents(highEffects, 3));
  });

  for (const change of ["price", "stock", "archive"] as const) {
    test(`an add queued behind a product ${change} reads the committed new sale state`, async () => {
      const f = await fixture(), buyer = await actor(), product = await simple(f), key = randomUUID();
      await cart(buyer); const before = await state(buyer);
      const barrier = await hold(tx => tx.$queryRaw`SELECT id FROM "Product" WHERE id = ${product.id}::uuid FOR UPDATE`,
        tx => tx.product.update({ where: { id: product.id }, data: change === "price" ? { priceMinor: 777n }
          : change === "stock" ? { stockQuantity: 0 } : { publicationStatus: "ARCHIVED", name: "PRIVATE archived name" } }));
      const pending = add(buyer, product.id, 1, null, key).then(response => response);
      try { await blockedBy(barrier.pid); } finally { barrier.release(); await barrier.done; }
      const response = await pending;
      if (change === "price") {
        assert.equal(response.status, 201, JSON.stringify(response.body));
        const dto = await cart(buyer), row = lines(dto)[0]!;
        assert.equal(row.addedUnitPriceMinor, "777"); assert.equal(row.effectiveUnitPriceMinor, "777"); assert.equal(row.priceChanged, false);
      } else {
        if (change === "archive") error(response, 404, "RESOURCE_NOT_FOUND");
        else { assert.equal(response.status, 409); assert.ok(["CART_ITEM_UNAVAILABLE", "INSUFFICIENT_STOCK"].includes(response.body.error.code)); }
        assert.deepEqual(await state(buyer), before); assert.ok(!JSON.stringify(response.body).includes("PRIVATE archived name"));
      }
      assert.equal(await db.inventoryMovement.count({ where: { storeId: f.store.id } }), 0);
    });
  }

  test("an ancestor deactivation held before add is observed without category/catalog lock inversion", async () => {
    const f = await fixture(), buyer = await actor(), product = await simple(f);
    await cart(buyer); const before = await state(buyer);
    const barrier = await hold(async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(42004, 1)`;
      await tx.$queryRaw`SELECT id FROM "Category" ORDER BY id FOR UPDATE`;
    }, tx => tx.category.update({ where: { id: f.parent.id }, data: { status: "INACTIVE" } }));
    const pending = add(buyer, product.id).then(response => response);
    try { await blockedBy(barrier.pid); } finally { barrier.release(); await barrier.done; }
    error(await pending, 404, "RESOURCE_NOT_FOUND"); assert.deepEqual(await state(buyer), before);
  });

  test("an owner blocked while add waits cannot sell, and existing rows can still be unselected across stores atomically", async () => {
    const f = await fixture(), other = await fixture(), buyer = await actor(), product = await simple(f), second = await simple(other);
    const a = (await add(buyer, product.id).expect(201)).body.data as CartAddReceipt;
    const b = (await add(buyer, second.id).expect(201)).body.data as CartAddReceipt;
    const before = await state(buyer), effects = await sideEffects(buyer, f);
    const barrier = await hold(tx => tx.$queryRaw`SELECT id FROM "User" WHERE id = ${f.owner.id}::uuid FOR NO KEY UPDATE`,
      tx => tx.user.update({ where: { id: f.owner.id }, data: { status: "BLOCKED", blockedAt: new Date(), blockedReason: "PRIVATE moderation reason" } }));
    const pending = add(buyer, product.id).then(response => response);
    try { await blockedBy(barrier.pid); } finally { barrier.release(); await barrier.done; }
    error(await pending, 404, "RESOURCE_NOT_FOUND"); assert.deepEqual(await state(buyer), before);
    let dto = await cart(buyer);
    unavailable(line(dto, a.itemId), "STORE_UNAVAILABLE"); assert.equal(dto.groups.length, 2);
    assert.equal(dto.selectedUnavailableCount, 1); assert.equal(dto.eligibleSelectedSubtotalMinor, "100");
    assert.ok(!JSON.stringify(dto).includes("PRIVATE moderation reason"));
    const unchecked = await selection(buyer, b.version, [a.itemId, b.itemId], false).expect(200);
    assert.equal(unchecked.body.data.version, b.version + 1, "One multi-store change advances version once");
    const unselected = await state(buyer);
    error(await selection(buyer, b.version + 1, [b.itemId, a.itemId], true), 409, "CART_ITEM_UNAVAILABLE");
    assert.deepEqual(await state(buyer), unselected, "An ineligible member must not partially select another store's member");
    dto = await cart(buyer); assert.equal(dto.selectedLineCount, 0); assert.equal(dto.eligibleSelectedSubtotalMinor, "0");
    assert.deepEqual(await sideEffects(buyer, f), effects);
  });

  test("independent variants add concurrently with exact target prices, zero price and unchanged stock", async () => {
    const f = await fixture(), buyer = await actor(), target = await variants(f), effects = await sideEffects(buyer, f);
    const responses = await Promise.all(target.variants.map(variant => add(buyer, target.product.id, 2, variant.id).expect(201)));
    const dto = await cart(buyer); assert.equal(dto.lineCount, 2); assert.equal(dto.version, 3); assert.equal(dto.unitCount, 4);
    const regular = line(dto, responses[0]!.body.data.itemId), zero = line(dto, responses[1]!.body.data.itemId);
    assert.equal(regular.effectiveUnitPriceMinor, "120"); assert.equal(regular.lineSubtotalMinor, "240");
    assert.equal(zero.effectiveUnitPriceMinor, "0"); assert.equal(zero.lineSubtotalMinor, "0"); assert.equal(zero.maxQuantity, 7);
    assert.equal(dto.eligibleSelectedSubtotalMinor, "240"); assert.equal(dto.selectionReady, true);
    assert.deepEqual(await sideEffects(buyer, f), withAddedEvents(effects, 2));
  });

  test("private product/store edits never replace first-added public labels; unavailable intent stays removable", async () => {
    const f = await fixture(), buyer = await actor(), product = await simple(f);
    const added = (await add(buyer, product.id, 2).expect(201)).body.data as CartAddReceipt;
    const before = await state(buyer);
    await db.product.update({ where: { id: product.id }, data: { publicationStatus: "ARCHIVED", name: "PRIVATE product rename", description: "PRIVATE description", priceMinor: 987654321n } });
    await db.store.update({ where: { id: f.store.id }, data: { status: "BLOCKED", name: "PRIVATE store rename", slug: `${prefix}-private-store` } });
    const dto = await cart(buyer), row = line(dto, added.itemId);
    assert.equal(row.displaySource, "ADDED_SNAPSHOT"); assert.equal(row.product.name, product.name);
    assert.equal(row.isSelected, true); assert.equal(row.quantity, 2);
    assert.equal(row.eligible, false); assert.equal(row.product.href, null); assert.equal(row.image, null);
    assert.equal(row.availableQuantity, null); assert.equal(row.effectiveUnitPriceMinor, null);
    assert.equal(dto.groups[0]!.store.name, f.store.name); assert.equal(dto.groups[0]!.store.slug, null); assert.equal(dto.groups[0]!.store.href, null);
    assert.equal(dto.selectedUnavailableCount, 1); assert.equal(dto.eligibleSelectedSubtotalMinor, "0");
    assert.deepEqual(dto.issues, ["SELECTED_ITEMS_UNAVAILABLE"]); assert.equal(dto.selectionReady, false);
    assert.ok(!JSON.stringify(dto).includes("PRIVATE")); assert.ok(!JSON.stringify(dto).includes("987654321"));
    assert.deepEqual(await state(buyer), before);
    const unchecked = (await selection(buyer, dto.version, [added.itemId], false).expect(200)).body.data as CartMutationReceipt;
    await send("delete", `/cart/items/${added.itemId}`, buyer, { expectedVersion: unchecked.version }).expect(200);
    assert.equal((await cart(buyer)).lineCount, 0);
  });

  test("disabled variants redact live labels/SKU even while the parent and store remain public", async () => {
    const f = await fixture(), buyer = await actor(), target = await variants(f), variant = target.variants[0]!;
    const added = (await add(buyer, target.product.id, 1, variant.id).expect(201)).body.data as CartAddReceipt;
    const publicLine = line(await cart(buyer), added.itemId);
    await db.productVariant.update({ where: { id: variant.id }, data: { isActive: false, priceOverrideMinor: 876543210n } });
    await db.productOptionValue.update({ where: { id: target.option.values[0]!.id }, data: { label: "PRIVATE inactive variant label" } });
    await db.skuRegistry.update({ where: { variantId: variant.id }, data: { sku: `PRIVATE-${randomUUID().toUpperCase()}` } });
    const dto = await cart(buyer), row = line(dto, added.itemId);
    unavailable(row, "VARIANT_UNAVAILABLE"); assert.equal(row.displaySource, "ADDED_SNAPSHOT");
    assert.equal(row.variantLabel, publicLine.variantLabel); assert.equal(row.sku, publicLine.sku);
    assert.equal(dto.groups[0]!.store.slug, f.store.slug); assert.ok(!JSON.stringify(dto).includes("PRIVATE"));
    assert.ok(!JSON.stringify(dto).includes("876543210"));
  });

  test("null and malformed legacy snapshots remain readable without laundering a private current title", async () => {
    const f = await fixture(), buyer = await actor(), one = await simple(f), two = await simple(f), healthy = await simple(f);
    await cart(buyer); const saved = await state(buyer);
    await db.cartItem.create({ data: { cartId: saved.id, productId: one.id, itemKey: `product:${one.id}`, quantity: 1 } });
    await db.cartItem.create({ data: { cartId: saved.id, productId: two.id, itemKey: `product:${two.id}`, quantity: 1,
      displaySnapshot: { version: 1, productName: { private: "PRIVATE malformed nested field" }, storeName: "Incomplete snapshot" } } });
    await db.product.updateMany({ where: { id: { in: [one.id, two.id] } }, data: { publicationStatus: "ARCHIVED", name: "PRIVATE current legacy name" } });
    await add(buyer, healthy.id).expect(201);
    const before = await state(buyer), dto = await cart(buyer);
    assert.equal(dto.lineCount, 3); assert.equal(dto.selectedUnavailableCount, 2); assert.equal(dto.eligibleSelectedLineCount, 1);
    assert.equal(dto.eligibleSelectedSubtotalMinor, "100"); assert.equal(dto.selectionReady, false);
    for (const row of lines(dto).filter(item => item.productId !== healthy.id)) {
      unavailable(row, "PRODUCT_UNAVAILABLE"); assert.equal(row.displaySource, "UNAVAILABLE");
      assert.equal(row.addedUnitPriceMinor, null); assert.equal(row.priceChanged, null);
    }
    assert.ok(!JSON.stringify(dto).includes("PRIVATE")); assert.deepEqual(await state(buyer), before);
  });

  test("bigint line and aggregate limits stay exact and unselected overflow does not poison a ready selection", async () => {
    const f = await fixture(), buyer = await actor();
    const exact = await simple(f, { priceMinor: 9007199254740993n, stockQuantity: 3 });
    const added = (await add(buyer, exact.id, 2).expect(201)).body.data as CartAddReceipt;
    let dto = await cart(buyer); assert.equal(line(dto, added.itemId).lineSubtotalMinor, "18014398509481986");
    assert.equal(dto.eligibleSelectedSubtotalMinor, "18014398509481986");
    const costly = await simple(f, { priceMinor: MAX, stockQuantity: 2 }), cheap = await simple(f, { priceMinor: 1n });
    let before = await state(buyer);
    error(await add(buyer, costly.id, 2), 409, "CART_AMOUNT_LIMIT_EXCEEDED"); assert.deepEqual(await state(buyer), before);
    const expensive = (await add(buyer, costly.id).expect(201)).body.data as CartAddReceipt;
    const ordinary = (await add(buyer, cheap.id).expect(201)).body.data as CartAddReceipt;
    dto = await cart(buyer); assert.equal(dto.eligibleSelectedSubtotalMinor, null); assert.equal(dto.groups[0]!.eligibleSelectedSubtotalMinor, null);
    assert.deepEqual(dto.issues, ["AMOUNT_LIMIT_EXCEEDED"]); assert.equal(dto.selectionReady, false);
    assert.equal(dto.selectedUnavailableCount, 0, "Aggregate overflow is not an unavailable individual line");
    before = await state(buyer);
    error(await send("patch", `/cart/items/${expensive.itemId}`, buyer, { expectedVersion: dto.version, quantity: 2 }), 409, "CART_AMOUNT_LIMIT_EXCEEDED");
    assert.deepEqual(await state(buyer), before);
    await selection(buyer, dto.version, [expensive.itemId], false).expect(200);
    await db.product.update({ where: { id: exact.id }, data: { priceMinor: MAX } });
    dto = await cart(buyer); const overflow = line(dto, added.itemId);
    assert.equal(overflow.lineSubtotalMinor, null); assert.equal(overflow.maxQuantity, 1); assert.equal(overflow.unavailabilityReason, "AMOUNT_LIMIT_EXCEEDED");
    assert.equal(dto.selectedUnavailableCount, 1); assert.equal(dto.eligibleSelectedSubtotalMinor, null);
    assert.deepEqual(dto.issues, ["SELECTED_ITEMS_UNAVAILABLE", "AMOUNT_LIMIT_EXCEEDED"]);
    await selection(buyer, dto.version, [added.itemId], false).expect(200);
    dto = await cart(buyer); assert.equal(dto.eligibleSelectedSubtotalMinor, "1"); assert.equal(dto.selectionReady, true);
    assert.deepEqual(dto.issues, []); assert.equal(line(dto, ordinary.itemId).eligible, true); assert.equal(line(dto, added.itemId).isSelected, false);
  });

  test("visible shortage retains requested arithmetic and can be deliberately reduced; exhausted versions never wrap", async () => {
    const f = await fixture(), buyer = await actor(), product = await simple(f, { priceMinor: 9n });
    const added = (await add(buyer, product.id, 4).expect(201)).body.data as CartAddReceipt;
    await db.product.update({ where: { id: product.id }, data: { stockQuantity: 2 } });
    let dto = await cart(buyer), row = line(dto, added.itemId);
    assert.equal(row.quantity, 4); assert.equal(row.availableQuantity, 2); assert.equal(row.maxQuantity, 2);
    assert.equal(row.lineSubtotalMinor, "36"); assert.equal(row.unavailabilityReason, "INSUFFICIENT_STOCK");
    assert.equal(dto.eligibleSelectedSubtotalMinor, "0"); assert.equal(dto.selectionReady, false);
    await send("patch", `/cart/items/${added.itemId}`, buyer, { expectedVersion: dto.version, quantity: 2 }).expect(200);
    dto = await cart(buyer); assert.equal(dto.eligibleSelectedSubtotalMinor, "18"); assert.equal(dto.selectionReady, true);
    await db.cart.update({ where: { id: dto.id }, data: { version: 2147483647 } });
    const before = await state(buyer);
    const noop = await send("patch", `/cart/items/${added.itemId}`, buyer, { expectedVersion: 2147483647, quantity: 2 }).expect(200);
    assert.equal(noop.body.data.changed, false); assert.equal(noop.body.data.version, 2147483647);
    error(await selection(buyer, 2147483647, [added.itemId], false), 409, "CART_VERSION_LIMIT_REACHED");
    assert.deepEqual(await state(buyer), before);
  });
});
