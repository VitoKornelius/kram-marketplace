import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setImmediate as yieldTurn } from "node:timers/promises";
import { after, before, describe, test } from "node:test";
import { Client } from "pg";
import request, { type Response } from "supertest";
import type { CartAddReceipt, CheckoutCreatedReceipt, CheckoutDeliveryInput, CheckoutPreviewDTO } from "@marketplace/shared";
import type { PlatformSetting, Prisma } from "../src/generated/prisma/client.js";
import { deactivateFixtureCategories } from "./helpers/fixture-cleanup.js";

// Independent requirements-based tests. HTTP outcomes are checked against the
// committed database; no implementation pricing/parser/serializer is imported.
const testDatabase = process.env.DATABASE_TEST_URL;
if (testDatabase) {
  const parsed = new URL(testDatabase);
  assert.ok(["postgres:", "postgresql:"].includes(parsed.protocol));
  assert.match(decodeURIComponent(parsed.pathname.slice(1)), /(?:^|[_-])test(?:ing)?(?:$|[_-])/i,
    "Checkout adversarial writes require an explicitly named isolated test database");
}
process.env.DATABASE_URL = testDatabase ?? "postgresql://test:test@127.0.0.1:1/checkout_adversarial_test";
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "checkout-adversarial-fixture-secret-".repeat(4);
process.env.APP_ORIGIN = "http://localhost:8088";
process.env.COOKIE_SECURE = "false";
process.env.LOG_LEVEL = "silent";
const { createApp } = await import("../src/app.js");
const { db } = await import("../src/db.js");
const { signAccess } = await import("../src/auth/crypto.js");
const { expireCheckoutIfDue, expireLocked } = await import("../src/checkout/expiry.js");
const app = createApp({ credentialLimit: 1000, mailer: async () => {} });
const prefix = `checkout-adv-${randomUUID().slice(0, 8)}`;
const actorIds: string[] = [], categoryIds: string[] = [];
const origin = process.env.APP_ORIGIN;
const delivery: CheckoutDeliveryInput = {
  recipientFirstName: "Олена", recipientLastName: "Тестова", recipientPhone: "+380501234567",
  recipientEmail: "checkout-fixture@example.invalid", city: "Київ", deliveryMethod: "BRANCH",
  requestedCarrier: "Тестовий перевізник", branchNumber: "12", addressLine: null, postalCode: null, deliveryNote: "Передати отримувачці",
};
type Actor = { id: string; sessionId: string; bearer: string };
type Fixture = Awaited<ReturnType<typeof fixture>>;
type Tx = Prisma.TransactionClient;
type ProductSeed = Partial<Pick<Prisma.ProductUncheckedCreateInput, "id" | "name" | "priceMinor" | "salePriceMinor" | "stockQuantity">>;
let settingLock: Client | undefined, originalSetting: PlatformSetting | null = null, settingId: string | undefined;

async function actor(role: "USER" | "ADMIN" = "USER"): Promise<Actor> {
  const user = await db.user.create({ data: { email: `${prefix}-${randomUUID()}@example.invalid`, role,
    firstName: "Checkout", lastName: "Adversarial fixture", passwordHash: "unused-fixture-password" } });
  actorIds.push(user.id);
  const session = await db.authSession.create({ data: { userId: user.id,
    refreshTokenHash: randomUUID().replaceAll("-", "") + randomUUID().replaceAll("-", ""),
    expiresAt: new Date(Date.now() + 3_600_000) } });
  return { id: user.id, sessionId: session.id, bearer: `Bearer ${await signAccess(user.id, session.id)}` };
}
async function fixture() {
  const owner = await actor();
  const store = await db.store.create({ data: { ownerId: owner.id, name: "Agreed public store", slug: `${prefix}-${randomUUID()}`,
    shortDescription: "Independent checkout fixture", status: "ACTIVE" } });
  const slug = `${prefix}-${randomUUID()}`;
  const parent = await db.category.create({ data: { name: "Checkout parent", slug, path: slug } });
  const category = await db.category.create({ data: { name: "Checkout leaf", slug: "leaf", path: `${slug}/leaf`, parentId: parent.id } });
  categoryIds.push(parent.id, category.id);
  return { owner, store, parent, category };
}
async function simple(f: Fixture, seed: ProductSeed = {}) {
  return db.$transaction(async tx => {
    const row = await tx.product.create({ data: { storeId: f.store.id, categoryId: f.category.id,
      name: "Agreed public product", slug: `${prefix}-${randomUUID()}`, description: "Independent fixture",
      priceMinor: 100n, stockQuantity: 20, publicationStatus: "ACTIVE", publishedAt: new Date("2026-01-01T00:00:00Z"), ...seed } });
    await tx.skuRegistry.create({ data: { storeId: f.store.id, productId: row.id, sku: `COADV-${row.id.toUpperCase()}` } });
    return row;
  });
}
async function variants(f: Fixture, stockQuantity = 10) {
  return db.$transaction(async tx => {
    const product = await tx.product.create({ data: { storeId: f.store.id, categoryId: f.category.id,
      name: "Agreed variant product", slug: `${prefix}-${randomUUID()}`, description: "Actual variants",
      priceMinor: 100n, hasVariants: true, stockQuantity: null, publicationStatus: "ACTIVE", publishedAt: new Date("2026-01-01T00:00:00Z") } });
    const option = await tx.productOption.create({ data: { productId: product.id, name: "Розмір", position: 0,
      values: { create: [{ label: "Малий", value: "small", position: 0 }, { label: "Великий", value: "large", position: 1 }] } },
      include: { values: { orderBy: { position: "asc" } } } });
    const rows = [];
    for (const value of option.values) {
      const row = await tx.productVariant.create({ data: { productId: product.id, storeId: f.store.id,
        combinationKey: value.id, stockQuantity, optionValues: { create: { productOptionId: option.id, optionValueId: value.id } } } });
      await tx.skuRegistry.create({ data: { storeId: f.store.id, variantId: row.id, sku: `COADV-${row.id.toUpperCase()}` } });
      rows.push(row);
    }
    return { product, variants: rows, option };
  });
}
function send(method: "post" | "patch" | "delete", path: string, as: Actor, body: object, key = randomUUID()) {
  return request(app)[method](`/api/v1${path}`).set("Authorization", as.bearer).set("Origin", origin)
    .set("Idempotency-Key", key).send(body).timeout({ response: 12_000, deadline: 15_000 });
}
function get(path: string, as: Actor) {
  return request(app).get(`/api/v1${path}`).set("Authorization", as.bearer).timeout({ response: 12_000, deadline: 15_000 });
}
async function add(as: Actor, productId: string, quantity = 1, variantId: string | null = null): Promise<CartAddReceipt> {
  return (await send("post", "/cart/items", as, { productId, variantId, quantity }).expect(201)).body.data;
}
async function cart(as: Actor) {
  return db.cart.findUniqueOrThrow({ where: { userId: as.id }, include: { items: { orderBy: { id: "asc" } } } });
}
async function preview(as: Actor): Promise<CheckoutPreviewDTO> {
  const current = await cart(as);
  const response = await send("post", "/checkout/preview", as, { expectedCartVersion: current.version, delivery }).expect(200);
  assert.equal(response.headers["cache-control"], "no-store");
  return response.body.data;
}
function create(as: Actor, quote: CheckoutPreviewDTO, key = randomUUID()) {
  return send("post", "/checkouts", as, { quoteId: quote.quoteId, quoteToken: quote.quoteToken }, key);
}
async function checkout(as: Actor): Promise<CheckoutCreatedReceipt> {
  return (await create(as, await preview(as)).expect(201)).body.data;
}
function confirm(as: Actor, paymentId: string, outcome: "SUCCESS" | "FAILURE" = "SUCCESS", key = randomUUID()) {
  return send("post", `/payments/${paymentId}/confirm-demo`, as, { outcome }, key);
}
function retry(as: Actor, checkoutId: string, key = randomUUID()) {
  return send("post", `/checkouts/${checkoutId}/payments`, as, {}, key);
}
function error(response: Response, status: number, code: string) {
  assert.equal(response.status, status, JSON.stringify(response.body)); assert.equal(response.body.error.code, code);
  assert.ok(response.body.error.requestId); assert.equal(response.headers["cache-control"], "no-store");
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
  return { pid, done, release: () => released.resolve() };
}
async function blockedBy(pid: number, minimum = 1): Promise<number[]> {
  // pg_blocking_pids proves both requests reached a real wait, including a
  // transitive wait behind the first purchaser's sorted owner locks.
  const deadline = Date.now() + 5_000;
  do {
    const rows = await db.$queryRaw<{ pid: number }[]>`WITH RECURSIVE waiting(pid) AS (
      SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND ${pid}::integer = ANY(pg_blocking_pids(pid))
      UNION SELECT a.pid FROM pg_stat_activity a JOIN waiting w ON w.pid = ANY(pg_blocking_pids(a.pid))
      WHERE a.datname = current_database()
    ) SELECT pid::integer FROM waiting ORDER BY pid`;
    if (rows.length >= minimum) return rows.map(row => row.pid);
    assert.ok(Date.now() < deadline, `Expected ${minimum} transaction(s) blocked by PostgreSQL backend ${pid}`);
    await yieldTurn();
  } while (true);
}
async function effects(as: Actor) {
  const orders = await db.storeOrder.findMany({ where: { buyerId: as.id }, orderBy: { id: "asc" }, include: {
    items: { orderBy: { id: "asc" } }, statusHistory: { orderBy: { id: "asc" } },
    paymentAllocation: { include: { statusHistory: { orderBy: { id: "asc" } } } },
  } });
  const productIds = [...new Set(orders.flatMap(order => order.items.map(item => item.productId)))];
  const storeIds = [...new Set(orders.map(order => order.storeId))];
  const checkouts = await db.checkoutOrder.findMany({ where: { buyerId: as.id }, orderBy: { id: "asc" },
    include: { payments: { orderBy: { id: "asc" } }, deliverySnapshot: true } });
  return { orders, checkouts, cart: await cart(as),
    products: await db.product.findMany({ where: { id: { in: productIds } }, orderBy: { id: "asc" },
      select: { id: true, stockQuantity: true, version: true, updatedAt: true } }),
    variants: await db.productVariant.findMany({ where: { productId: { in: productIds } }, orderBy: { id: "asc" } }),
    movements: await db.inventoryMovement.findMany({ where: { storeId: { in: storeIds } }, orderBy: { id: "asc" } }),
    notifications: await db.notification.findMany({ where: { entityId: { in: [...checkouts.map(row => row.id), ...orders.map(row => row.id)] } }, orderBy: { id: "asc" } }),
  };
}
async function assertPaid(as: Actor, receipt: CheckoutCreatedReceipt, expectedLines: number, expectedStores = 1) {
  const value = await effects(as), parent = value.checkouts.find(row => row.id === receipt.checkoutId)!;
  assert.equal(parent.status, "PAID"); assert.equal(parent.successfulPaymentId, receipt.paymentId); assert.ok(parent.paidAt);
  assert.equal(parent.payments.filter(row => row.paidAt !== null).length, 1);
  const orders = value.orders.filter(row => row.checkoutOrderId === receipt.checkoutId);
  assert.equal(orders.length, expectedStores);
  assert.equal(orders.reduce((sum, order) => sum + order.itemsSubtotalMinor, 0n), parent.totalAmountMinor);
  for (const order of orders) {
    assert.equal(order.status, "PAID");
    const subtotal = order.items.reduce((sum, item) => {
      assert.equal(item.lineTotalMinor, item.unitPriceMinor * BigInt(item.quantity));
      assert.equal(item.discountMinor, item.regularUnitPriceMinor - item.unitPriceMinor);
      return sum + item.lineTotalMinor;
    }, 0n);
    const fee = (subtotal * BigInt(order.commissionRateBps) + 5000n) / 10000n;
    assert.equal(order.itemsSubtotalMinor, subtotal); assert.equal(order.platformFeeMinor, fee);
    assert.equal(order.sellerAmountMinor, subtotal - fee);
    assert.ok(order.paymentAllocation); assert.equal(order.paymentAllocation.paymentId, receipt.paymentId);
    assert.equal(order.paymentAllocation.status, "HELD"); assert.equal(order.paymentAllocation.grossAmountMinor, subtotal);
    assert.equal(order.paymentAllocation.platformFeeMinor, fee); assert.equal(order.paymentAllocation.sellerAmountMinor, subtotal - fee);
    assert.equal(order.paymentAllocation.statusHistory.length, 1);
    assert.equal(order.statusHistory.filter(row => row.toStatus === "PAID").length, 1);
    assert.equal(value.notifications.filter(row => row.entityId === order.id && row.type === "ORDER_PAID").length, 1);
  }
  const itemIds = orders.flatMap(order => order.items.map(item => item.id));
  const movements = value.movements.filter(row => row.orderItemId !== null && itemIds.includes(row.orderItemId));
  assert.equal(movements.length, expectedLines);
  for (const movement of movements) {
    assert.equal(movement.reason, "PAYMENT_CAPTURE"); assert.equal(movement.quantityAfter, movement.quantityBefore + movement.quantityDelta);
    assert.ok(movement.quantityDelta < 0);
  }
  assert.equal(value.notifications.filter(row => row.entityId === receipt.checkoutId && row.type === "CHECKOUT_PAID").length, 1);
  return value;
}
async function due(checkoutId: string) {
  // Fixture time adjustment preserves the expiry check and never disables a guard.
  await db.$executeRaw`UPDATE "CheckoutOrder" SET "createdAt" = clock_timestamp() - interval '30 minutes',
    "expiresAt" = clock_timestamp() WHERE "id" = ${checkoutId}::uuid`;
}

// Block12 adds a competing whole-checkout cancellation to the established real
// checkout vertical. These cases reuse only fixture/observation helpers above.
describe("resolution unpaid cancellation races", { skip: !testDatabase, concurrency: false }, () => {
  for (const first of ["capture", "cancel"] as const) test(`${first} wins capture versus unpaid cancellation at an observed database barrier`, async () => {
    const f = await fixture(), buyer = await actor(), product = await simple(f); await add(buyer, product.id);
    const created = await checkout(buyer), before = await effects(buyer), cancelKey = randomUUID();
    const cancel = () => send("post", `/checkouts/${created.checkoutId}/cancel`, buyer, { expectedVersion: 0 }, cancelKey);
    const capture = () => confirm(buyer, created.paymentId);
    const barrier = await hold(tx => tx.$queryRaw`SELECT id FROM "CheckoutOrder" WHERE id = ${created.checkoutId}::uuid FOR UPDATE`);
    const leading = (first === "capture" ? capture() : cancel()).then(response => response);
    let following: Promise<Response> | undefined;
    try {
      const [leaderPid] = await blockedBy(barrier.pid);
      following = (first === "capture" ? cancel() : capture()).then(response => response);
      await blockedBy(leaderPid!); await blockedBy(barrier.pid, 2);
    } finally {
      barrier.release(); await barrier.done;
      await Promise.allSettled([leading, ...(following ? [following] : [])]);
    }
    assert.ok(following);
    const winner = await leading, loser = await following;
    assert.equal(winner.status, 200, JSON.stringify(winner.body)); error(loser, 409, "STATUS_CONFLICT");
    if (first === "capture") await assertPaid(buyer, created, 1);
    else {
      const cancelled = await effects(buyer);
      assert.equal(cancelled.checkouts[0]!.status, "CANCELLED");
      assert.equal(cancelled.orders[0]!.status, "CANCELLED");
      assert.equal(cancelled.orders[0]!.paymentAllocation, null);
      assert.deepEqual(cancelled.products, before.products); assert.deepEqual(cancelled.cart, before.cart);
      assert.equal(cancelled.movements.length, 0);
      assert.equal(cancelled.notifications.filter(row => row.type === "CHECKOUT_CANCELLED").length, 1);
      assert.deepEqual((await cancel()).body, winner.body);
    }
    assert.equal(await db.orderCancellation.count({ where: { storeOrder: { checkoutOrderId: created.checkoutId } } }), 0);
  });

  test("expiry committed first beats queued unpaid cancellation, including stale version and replay", async () => {
    const f = await fixture(), buyer = await actor(), product = await simple(f); await add(buyer, product.id);
    const created = await checkout(buyer); await due(created.checkoutId);
    const before = await effects(buyer), key = randomUUID();
    const barrier = await hold(async tx => {
      await tx.$queryRaw`SELECT id FROM "CheckoutOrder" WHERE id = ${created.checkoutId}::uuid FOR UPDATE`;
      const row = await tx.checkoutOrder.findUniqueOrThrow({ where: { id: created.checkoutId } });
      assert.equal(await expireLocked(tx, row, row.expiresAt), true, "Equality belongs to expiry");
    });
    const cancel = () => send("post", `/checkouts/${created.checkoutId}/cancel`, buyer, { expectedVersion: 2147483647 }, key);
    const pending = cancel().then(response => response);
    try { await blockedBy(barrier.pid); } finally { barrier.release(); await barrier.done; }
    const response = await pending; error(response, 409, "CHECKOUT_EXPIRED");
    const expired = await effects(buyer);
    assert.equal(expired.checkouts[0]!.status, "EXPIRED");
    assert.deepEqual(expired.cart, before.cart); assert.deepEqual(expired.products, before.products);
    assert.equal(expired.movements.length, 0); assert.equal(expired.orders[0]!.paymentAllocation, null);
    assert.equal(expired.notifications.filter(row => row.type === "CHECKOUT_EXPIRED").length, 1);
    assert.equal(expired.notifications.filter(row => row.type === "CHECKOUT_CANCELLED").length, 0);
    assert.deepEqual((await cancel()).body, response.body); assert.deepEqual(await effects(buyer), expired);
  });

  test("unpaid cancellation committed before deadline leaves queued expiry a no-op", async () => {
    const f = await fixture(), buyer = await actor(), product = await simple(f); await add(buyer, product.id);
    const created = await checkout(buyer);
    const barrier = await hold(tx => tx.$queryRaw`SELECT id FROM "CheckoutOrder" WHERE id = ${created.checkoutId}::uuid FOR UPDATE`);
    const cancellation = send("post", `/checkouts/${created.checkoutId}/cancel`, buyer, { expectedVersion: 0 }).then(response => response);
    let expiry: Promise<boolean> | undefined;
    try {
      await blockedBy(barrier.pid); expiry = expireCheckoutIfDue(created.checkoutId);
      await blockedBy(barrier.pid, 2);
    } finally {
      barrier.release(); await barrier.done;
      await Promise.allSettled([cancellation, ...(expiry ? [expiry] : [])]);
    }
    assert.equal((await cancellation).status, 200); assert.equal(await expiry, false);
    const cancelled = await effects(buyer);
    assert.equal(cancelled.checkouts[0]!.status, "CANCELLED");
    assert.equal(cancelled.notifications.filter(row => row.type === "CHECKOUT_EXPIRED").length, 0);
    assert.equal(cancelled.notifications.filter(row => row.type === "CHECKOUT_CANCELLED").length, 1);
    assert.equal(await expireCheckoutIfDue(created.checkoutId), false);
    assert.deepEqual(await effects(buyer), cancelled);
  });

  test("unpaid cancellation observes a deadline crossed during its parent-lock wait before version rejection", async () => {
    const f = await fixture(), buyer = await actor(), product = await simple(f); await add(buyer, product.id);
    const created = await checkout(buyer), before = await effects(buyer);
    const barrier = await hold(tx => tx.$queryRaw`SELECT id FROM "CheckoutOrder" WHERE id = ${created.checkoutId}::uuid FOR UPDATE`,
      tx => tx.$executeRaw`UPDATE "CheckoutOrder" SET "createdAt" = clock_timestamp() - interval '30 minutes', "expiresAt" = clock_timestamp() WHERE id = ${created.checkoutId}::uuid`);
    const pending = send("post", `/checkouts/${created.checkoutId}/cancel`, buyer, { expectedVersion: 2147483647 }).then(response => response);
    try { await blockedBy(barrier.pid); } finally { barrier.release(); await barrier.done; }
    error(await pending, 409, "CHECKOUT_EXPIRED");
    const after = await effects(buyer);
    assert.equal(after.checkouts[0]!.status, "EXPIRED");
    assert.deepEqual(after.cart, before.cart); assert.deepEqual(after.products, before.products);
    assert.equal(after.movements.length, 0); assert.equal(after.orders[0]!.paymentAllocation, null);
  });

  test("session revocation during a late Payment wait prevents unpaid cancellation from committing expiry", async () => {
    const f = await fixture(), buyer = await actor(), product = await simple(f); await add(buyer, product.id);
    const created = await checkout(buyer); await due(created.checkoutId); const before = await effects(buyer);
    const barrier = await hold(tx => tx.$queryRaw`SELECT id FROM "Payment" WHERE id = ${created.paymentId}::uuid FOR UPDATE`,
      tx => tx.authSession.update({ where: { id: buyer.sessionId }, data: { revokedAt: new Date() } }));
    const pending = send("post", `/checkouts/${created.checkoutId}/cancel`, buyer, { expectedVersion: 0 }).then(response => response);
    try { await blockedBy(barrier.pid); } finally { barrier.release(); await barrier.done; }
    error(await pending, 401, "SESSION_EXPIRED");
    assert.deepEqual(await effects(buyer), before);
  });
});

before(async () => {
  if (!testDatabase) return;
  // All checkout test files use this same dedicated session lock. A transaction
  // lock on a pooled Prisma connection would not serialize the whole suite.
  settingLock = new Client({ connectionString: testDatabase }); await settingLock.connect();
  await settingLock.query("SELECT pg_advisory_lock(42010, 1)");
  originalSetting = await db.platformSetting.findUnique({ where: { key: "commissionRateBps" } });
  const admin = await actor("ADMIN");
  const setting = await db.platformSetting.upsert({ where: { key: "commissionRateBps" },
    create: { key: "commissionRateBps", value: 500, updatedByAdminId: admin.id },
    update: { value: 500, version: { increment: 1 }, updatedByAdminId: admin.id } });
  settingId = setting.id;
});
after(async () => {
  try {
    if (testDatabase && settingId) {
      if (originalSetting) await db.platformSetting.update({ where: { id: settingId }, data: {
        key: originalSetting.key, value: originalSetting.value as Prisma.InputJsonValue, version: originalSetting.version,
        updatedByAdminId: originalSetting.updatedByAdminId, updatedAt: originalSetting.updatedAt,
      } });
      else await db.platformSetting.delete({ where: { id: settingId } });
    }
    if (testDatabase && actorIds.length) {
      await db.authSession.updateMany({ where: { userId: { in: actorIds } }, data: { revokedAt: new Date() } });
      await db.user.updateMany({ where: { id: { in: actorIds } }, data: { status: "BLOCKED", blockedAt: new Date(), blockedReason: "Completed checkout adversarial fixtures" } });
      await deactivateFixtureCategories(db, categoryIds);
    }
  } finally {
    try { if (settingLock) { await settingLock.query("SELECT pg_advisory_unlock(42010, 1)"); await settingLock.end(); } }
    finally { await db.$disconnect(); }
  }
});

describe("independent checkout adversarial HTTP and committed-database boundaries", {
  skip: testDatabase ? false : "Set DATABASE_TEST_URL to an isolated database with all migrations applied", concurrency: false,
}, () => {
  for (const kind of ["simple", "variant"] as const) {
    test(`two buyers contest the last actual ${kind} unit behind an observed database wait`, async () => {
      const f = await fixture(), buyers = [await actor(), await actor()];
      const target = kind === "variant" ? await variants(f, 1) : null;
      const product = target?.product ?? await simple(f, { stockQuantity: 1 });
      const variantId = target?.variants[0]!.id ?? null;
      for (const buyer of buyers) await add(buyer, product.id, 1, variantId);
      const receipts = [await checkout(buyers[0]!), await checkout(buyers[1]!)], keys = [randomUUID(), randomUUID()];
      const beforeCarts = await Promise.all(buyers.map(buyer => cart(buyer)));
      const barrier = await hold(tx => tx.$queryRaw`SELECT id FROM "Product" WHERE id = ${product.id}::uuid FOR UPDATE`);
      const pending = buyers.map((buyer, index) => confirm(buyer, receipts[index]!.paymentId, "SUCCESS", keys[index]!).then(response => response));
      try { await blockedBy(barrier.pid, 2); } finally { barrier.release(); await barrier.done; }
      const results = await Promise.all(pending); assert.deepEqual(results.map(row => row.status).sort(), [200, 409]);
      const winner = results.findIndex(row => row.status === 200), loser = 1 - winner;
      error(results[loser]!, 409, "INSUFFICIENT_STOCK");
      await assertPaid(buyers[winner]!, receipts[winner]!, 1);
      const lost = await effects(buyers[loser]!);
      assert.equal(lost.checkouts[0]!.status, "PENDING_PAYMENT"); assert.equal(lost.checkouts[0]!.payments[0]!.status, "PENDING");
      assert.equal(lost.orders[0]!.paymentAllocation, null); assert.deepEqual(lost.cart, beforeCarts[loser]);
      assert.equal(await db.inventoryMovement.count({ where: { storeId: f.store.id } }), 1);
      if (variantId) {
        assert.equal((await db.productVariant.findUniqueOrThrow({ where: { id: variantId } })).stockQuantity, 0);
        assert.equal((await db.productVariant.findUniqueOrThrow({ where: { id: target!.variants[1]!.id } })).stockQuantity, 1);
        assert.equal((await db.product.findUniqueOrThrow({ where: { id: product.id } })).stockQuantity, null);
      } else assert.equal((await db.product.findUniqueOrThrow({ where: { id: product.id } })).stockQuantity, 0);
      assert.equal((await db.product.findUniqueOrThrow({ where: { id: product.id } })).version, product.version + 1);
      assert.deepEqual((await confirm(buyers[loser]!, receipts[loser]!.paymentId, "SUCCESS", keys[loser]!)).body, results[loser]!.body);
    });
  }

  test("distinct keys cannot capture one checkout twice, and same-key replay cannot repeat cleanup", async () => {
    const f = await fixture(), buyer = await actor(), product = await simple(f);
    await add(buyer, product.id, 2); const receipt = await checkout(buyer), keys = [randomUUID(), randomUUID()];
    const barrier = await hold(tx => tx.$queryRaw`SELECT id FROM "CheckoutOrder" WHERE id = ${receipt.checkoutId}::uuid FOR UPDATE`);
    const pending = keys.map(key => confirm(buyer, receipt.paymentId, "SUCCESS", key).then(response => response));
    try { await blockedBy(barrier.pid, 2); } finally { barrier.release(); await barrier.done; }
    const results = await Promise.all(pending); assert.deepEqual(results.map(row => row.status).sort(), [200, 409]);
    error(results.find(row => row.status === 409)!, 409, "STATUS_CONFLICT");
    await assertPaid(buyer, receipt, 1);
    await add(buyer, product.id, 3); const settled = await effects(buyer), winner = results.findIndex(row => row.status === 200);
    const replay = await confirm(buyer, receipt.paymentId, "SUCCESS", keys[winner]!); assert.deepEqual(replay.body, results[winner]!.body);
    error(await confirm(buyer, receipt.paymentId, "FAILURE", keys[winner]!), 409, "IDEMPOTENCY_CONFLICT");
    assert.deepEqual(await effects(buyer), settled); assert.equal(settled.cart.items[0]!.quantity, 3);
  });

  test("one quote racing under distinct create keys produces one pending structure and one created notification", async () => {
    const f = await fixture(), buyer = await actor(), product = await simple(f); await add(buyer, product.id);
    const quote = await preview(buyer), keys = [randomUUID(), randomUUID()], beforeCart = await cart(buyer);
    const barrier = await hold(tx => tx.$queryRaw`SELECT id FROM "CheckoutQuote" WHERE id = ${quote.quoteId}::uuid FOR UPDATE`);
    const pending = keys.map(key => create(buyer, quote, key).then(response => response));
    try { await blockedBy(barrier.pid, 2); } finally { barrier.release(); await barrier.done; }
    const results = await Promise.all(pending); assert.deepEqual(results.map(row => row.status).sort(), [201, 409]);
    const created = results.find(row => row.status === 201)!, rejected = results.find(row => row.status === 409)!;
    error(rejected, 409, "CHECKOUT_QUOTE_USED"); assert.deepEqual(rejected.body.error.details, { checkoutId: created.body.data.checkoutId });
    const current = await effects(buyer);
    assert.equal(current.checkouts.length, 1); assert.equal(current.checkouts[0]!.payments.length, 1);
    assert.equal(current.orders[0]!.paymentAllocation, null); assert.equal(current.movements.length, 0);
    assert.deepEqual(current.cart, beforeCart);
    assert.equal(current.notifications.filter(row => row.type === "CHECKOUT_CREATED").length, 1);
    await due(created.body.data.checkoutId); await expireCheckoutIfDue(created.body.data.checkoutId);
    const replay = await create(buyer, quote, keys[results.findIndex(row => row.status === 201)]!);
    assert.equal(replay.status, 201); assert.deepEqual(replay.body, created.body);
    assert.equal(await db.checkoutOrder.count({ where: { quoteId: quote.quoteId } }), 1);
  });

  test("failed-attempt retry contention leaves exactly one open attempt", async () => {
    const f = await fixture(), buyer = await actor(), product = await simple(f); await add(buyer, product.id);
    const receipt = await checkout(buyer); await confirm(buyer, receipt.paymentId, "FAILURE").expect(200);
    const beforeCart = await cart(buyer);
    const barrier = await hold(tx => tx.$queryRaw`SELECT id FROM "CheckoutOrder" WHERE id = ${receipt.checkoutId}::uuid FOR UPDATE`);
    const pending = [retry(buyer, receipt.checkoutId), retry(buyer, receipt.checkoutId)].map(req => req.then(response => response));
    try { await blockedBy(barrier.pid, 2); } finally { barrier.release(); await barrier.done; }
    const results = await Promise.all(pending); assert.deepEqual(results.map(row => row.status).sort(), [201, 409]);
    error(results.find(row => row.status === 409)!, 409, "PAYMENT_ATTEMPT_PENDING");
    const current = await effects(buyer);
    assert.deepEqual(current.checkouts[0]!.payments.map(row => row.status).sort(), ["FAILED", "PENDING"]);
    assert.deepEqual(current.cart, beforeCart); assert.equal(current.movements.length, 0); assert.equal(current.orders[0]!.paymentAllocation, null);
  });

  test("success and explicit failure competing for one attempt resolve exactly one outcome", async () => {
    const f = await fixture(), buyer = await actor(), product = await simple(f); await add(buyer, product.id, 2);
    const receipt = await checkout(buyer), before = await effects(buyer);
    const barrier = await hold(tx => tx.$queryRaw`SELECT id FROM "CheckoutOrder" WHERE id = ${receipt.checkoutId}::uuid FOR UPDATE`);
    const success = confirm(buyer, receipt.paymentId).then(response => response);
    const failure = confirm(buyer, receipt.paymentId, "FAILURE").then(response => response);
    try { await blockedBy(barrier.pid, 2); } finally { barrier.release(); await barrier.done; }
    const results = await Promise.all([success, failure]); assert.deepEqual(results.map(row => row.status).sort(), [200, 409]);
    error(results.find(row => row.status === 409)!, 409, "STATUS_CONFLICT");
    if (results[0]!.status === 200) await assertPaid(buyer, receipt, 1);
    else {
      const current = await effects(buyer);
      assert.equal(current.checkouts[0]!.payments[0]!.status, "FAILED"); assert.equal(current.checkouts[0]!.status, "PENDING_PAYMENT");
      assert.equal(current.checkouts[0]!.successfulPaymentId, null); assert.equal(current.orders[0]!.paymentAllocation, null);
      assert.deepEqual(current.cart, before.cart); assert.deepEqual(current.products, before.products);
      assert.equal(current.movements.length, 0); assert.deepEqual(current.orders, before.orders);
      assert.equal(current.notifications.filter(row => row.type === "PAYMENT_FAILED").length, 1);
    }
  });

  test("price increases and decreases with an equal checkout total both require renewed agreement", async () => {
    const f = await fixture(), buyer = await actor(), a = await simple(f, { priceMinor: 100n }), b = await simple(f, { priceMinor: 200n });
    const ca = await add(buyer, a.id), cb = await add(buyer, b.id), quote = await preview(buyer), key = randomUUID();
    await db.product.update({ where: { id: a.id }, data: { priceMinor: 110n } });
    await db.product.update({ where: { id: b.id }, data: { priceMinor: 190n } });
    const response = await create(buyer, quote, key); error(response, 409, "PRICE_CHANGED");
    const details = response.body.error.details.priceChanges;
    assert.equal(details.length, 2); assert.deepEqual(details.map((row: { sourceCartItemId: string }) => row.sourceCartItemId).sort(), [ca.itemId, cb.itemId].sort());
    assert.deepEqual(details.find((row: { sourceCartItemId: string }) => row.sourceCartItemId === ca.itemId), {
      sourceCartItemId: ca.itemId, oldRegularUnitPriceMinor: "100", newRegularUnitPriceMinor: "110", oldUnitPriceMinor: "100", newUnitPriceMinor: "110",
    });
    assert.equal(details.find((row: { sourceCartItemId: string }) => row.sourceCartItemId === cb.itemId).newUnitPriceMinor, "190");
    assert.equal(await db.checkoutOrder.count({ where: { buyerId: buyer.id } }), 0);
    await db.product.update({ where: { id: a.id }, data: { priceMinor: 100n } });
    await db.product.update({ where: { id: b.id }, data: { priceMinor: 200n } });
    assert.deepEqual((await create(buyer, quote, key)).body, response.body, "Terminal safe details replay exactly after prices recover");
    const receipt = await checkout(buyer); const before = await effects(buyer);
    await db.product.update({ where: { id: a.id }, data: { priceMinor: 90n } });
    await db.product.update({ where: { id: b.id }, data: { priceMinor: 210n } });
    const drifted = await effects(buyer), payment = await confirm(buyer, receipt.paymentId);
    error(payment, 409, "PRICE_CHANGED"); assert.equal(payment.body.error.details.priceChanges.length, 2);
    assert.ok(payment.body.error.details.priceChanges.every((row: object) => "orderItemId" in row && !("sourceCartItemId" in row)));
    assert.deepEqual(await effects(buyer), drifted); assert.equal(before.checkouts[0]!.totalAmountMinor, 300n);
  });

  test("display and commission drift stale a quote, stock growth does not, and capture preserves agreed snapshots", async () => {
    const f = await fixture(), buyer = await actor(), target = await variants(f); await add(buyer, target.product.id, 1, target.variants[0]!.id);
    const old = await preview(buyer);
    await db.productOptionValue.update({ where: { id: target.option.values[0]!.id }, data: { label: "Новий публічний розмір" } });
    error(await create(buyer, old), 409, "CHECKOUT_QUOTE_STALE");
    const quoted = await preview(buyer);
    await db.platformSetting.update({ where: { id: settingId! }, data: { value: 600, version: { increment: 1 } } });
    error(await create(buyer, quoted), 409, "CHECKOUT_QUOTE_STALE");
    const agreed = await preview(buyer);
    await db.productVariant.update({ where: { id: target.variants[0]!.id }, data: { stockQuantity: { increment: 1 } } });
    const receipt = (await create(buyer, agreed).expect(201)).body.data as CheckoutCreatedReceipt;
    const order = await db.storeOrder.findFirstOrThrow({ where: { checkoutOrderId: receipt.checkoutId }, include: { items: true } });
    assert.deepEqual(order.items[0]!.selectedOptions, { schemaVersion: 1, options: [{ optionName: "Розмір", valueName: "Новий публічний розмір" }] });
    await db.product.update({ where: { id: target.product.id }, data: { name: "Later public product name" } });
    await db.store.update({ where: { id: f.store.id }, data: { name: "Later public store name" } });
    await db.productOptionValue.update({ where: { id: target.option.values[0]!.id }, data: { label: "Later option label" } });
    await db.platformSetting.update({ where: { id: settingId! }, data: { value: 500, version: { increment: 1 } } });
    await confirm(buyer, receipt.paymentId).expect(200); await assertPaid(buyer, receipt, 1);
    const saved = (await get(`/orders/${order.id}`, buyer).expect(200)).body.data;
    assert.equal(saved.store.name, agreed.stores[0]!.storeName); assert.equal(saved.items[0].productName, agreed.stores[0]!.items[0]!.productName);
    assert.deepEqual(saved.items[0].selectedOptions, agreed.stores[0]!.items[0]!.selectedOptions);
    assert.equal((await db.paymentAllocation.findUniqueOrThrow({ where: { storeOrderId: order.id } })).commissionRateBps, 600);
  });

  test("shortage on the later sorted product leaves every store, stock target, attempt and cart unchanged", async () => {
    const f = await fixture(), g = await fixture(), buyer = await actor();
    const targets = [await simple(f), await simple(g)].sort((a, b) => a.id.localeCompare(b.id));
    for (const product of targets) await add(buyer, product.id, 2);
    const receipt = await checkout(buyer);
    await db.product.update({ where: { id: targets[1]!.id }, data: { stockQuantity: 1 } });
    const before = await effects(buyer), key = randomUUID();
    error(await confirm(buyer, receipt.paymentId, "SUCCESS", key), 409, "INSUFFICIENT_STOCK");
    assert.deepEqual(await effects(buyer), before);
    await db.product.update({ where: { id: targets[1]!.id }, data: { stockQuantity: 2 } });
    error(await confirm(buyer, receipt.paymentId, "SUCCESS", key), 409, "INSUFFICIENT_STOCK");
    await confirm(buyer, receipt.paymentId).expect(200); await assertPaid(buyer, receipt, 2, 2);
  });

  test("a late critical buyer-notification write failure rolls back the complete multi-store sale", async () => {
    const f = await fixture(), g = await fixture(), buyer = await actor(), a = await simple(f), b = await simple(g);
    await add(buyer, a.id, 2); await add(buyer, b.id, 3); const receipt = await checkout(buyer), key = randomUUID();
    // Fault injection through an existing unique constraint, scoped to this exact
    // fixture checkout. Notification payloads are immutable, so retain this row.
    await db.notification.create({ data: { recipientUserId: buyer.id, type: "FIXTURE_COLLISION", context: "BUYER",
      title: "Fixture collision", body: "Tests atomic rollback only", entityType: "CHECKOUT_ORDER", entityId: receipt.checkoutId,
      actionUrl: `/checkout/${receipt.checkoutId}`, deduplicationKey: `CHECKOUT_PAID:${receipt.checkoutId}:${buyer.id}` } });
    const before = await effects(buyer);
    const failed = await confirm(buyer, receipt.paymentId, "SUCCESS", key); assert.equal(failed.status, 500, JSON.stringify(failed.body));
    assert.deepEqual(await effects(buyer), before, "Stock, product versions, financial parents, allocations, histories, seller notices and cart all roll back");
    const record = await db.idempotencyRecord.findFirstOrThrow({ where: { actorUserId: buyer.id, key } });
    assert.equal(record.status, "PROCESSING"); assert.equal(record.responseBody, null);
    error(await confirm(buyer, receipt.paymentId, "SUCCESS", key), 409, "IDEMPOTENCY_IN_PROGRESS");
  });

  test("cart-version exhaustion at final cleanup rolls back capture and a repaired fresh command commits once", async () => {
    const f = await fixture(), buyer = await actor(), product = await simple(f); await add(buyer, product.id, 2);
    const receipt = await checkout(buyer), oldCart = await cart(buyer), key = randomUUID();
    await db.cart.update({ where: { id: oldCart.id }, data: { version: 2147483647 } });
    const before = await effects(buyer);
    error(await confirm(buyer, receipt.paymentId, "SUCCESS", key), 409, "CART_VERSION_LIMIT_REACHED");
    assert.deepEqual(await effects(buyer), before);
    await db.cart.update({ where: { id: oldCart.id }, data: { version: oldCart.version } });
    error(await confirm(buyer, receipt.paymentId, "SUCCESS", key), 409, "CART_VERSION_LIMIT_REACHED");
    await confirm(buyer, receipt.paymentId).expect(200); await assertPaid(buyer, receipt, 1);
    assert.equal((await cart(buyer)).version, oldCart.version + 1);
  });

  test("cleanup follows source row identity across add, deselect, lower quantity and remove/re-add", async () => {
    const f = await fixture(), buyer = await actor(), targets = [await simple(f), await simple(f), await simple(f), await simple(f), await simple(f)];
    const sources = [];
    for (const product of targets) sources.push(await add(buyer, product.id, 2));
    await send("patch", "/cart/selection", buyer, { expectedVersion: (await cart(buyer)).version, cartItemIds: [sources[4]!.itemId], isSelected: false }).expect(200);
    const receipt = await checkout(buyer);
    await send("post", "/cart/items", buyer, { productId: targets[0]!.id, variantId: null, quantity: 3 }).expect(200);
    await send("patch", "/cart/selection", buyer, { expectedVersion: (await cart(buyer)).version, cartItemIds: [sources[0]!.itemId], isSelected: false }).expect(200);
    await send("delete", `/cart/items/${sources[1]!.itemId}`, buyer, { expectedVersion: (await cart(buyer)).version }).expect(200);
    const readded = await add(buyer, targets[1]!.id, 4); assert.notEqual(readded.itemId, sources[1]!.itemId);
    await send("patch", `/cart/items/${sources[2]!.itemId}`, buyer, { expectedVersion: (await cart(buyer)).version, quantity: 1 }).expect(200);
    await send("delete", `/cart/items/${sources[3]!.itemId}`, buyer, { expectedVersion: (await cart(buyer)).version }).expect(200);
    const before = await cart(buyer), response = await confirm(buyer, receipt.paymentId).expect(200), afterCart = await cart(buyer);
    assert.equal(response.body.data.cart.changed, true); assert.equal(afterCart.version, before.version + 1);
    assert.equal(afterCart.items.length, 3);
    const kept = afterCart.items.find(row => row.id === sources[0]!.itemId)!;
    assert.equal(kept.quantity, 3); assert.equal(kept.isSelected, false);
    for (const field of ["id", "itemKey", "addedAt", "displaySnapshot", "addedUnitPriceMinor"] as const)
      assert.deepEqual(kept[field], before.items.find(row => row.id === kept.id)![field]);
    assert.deepEqual(afterCart.items.find(row => row.id === readded.itemId), before.items.find(row => row.id === readded.itemId));
    assert.deepEqual(afterCart.items.find(row => row.id === sources[4]!.itemId), before.items.find(row => row.id === sources[4]!.itemId));
    const current = await assertPaid(buyer, receipt, 4);
    assert.ok(current.orders[0]!.items.every(row => row.quantity === 2));
    assert.deepEqual(current.orders[0]!.items.map(row => row.sourceCartItemId).sort(), sources.slice(0, 4).map(row => row.itemId).sort());
  });

  test("if every source row is gone, remove/re-add survives capture without a cart version change", async () => {
    const f = await fixture(), buyer = await actor(), product = await simple(f), source = await add(buyer, product.id, 2), receipt = await checkout(buyer);
    await send("delete", `/cart/items/${source.itemId}`, buyer, { expectedVersion: (await cart(buyer)).version }).expect(200);
    const replacement = await add(buyer, product.id, 4), before = await cart(buyer);
    const response = await confirm(buyer, receipt.paymentId).expect(200);
    assert.deepEqual(response.body.data.cart, { cartId: before.id, version: before.version, changed: false });
    assert.deepEqual(await cart(buyer), before); assert.notEqual(replacement.itemId, source.itemId);
    await assertPaid(buyer, receipt, 1);
  });

  for (const first of ["add", "capture"] as const) {
    test(`cart add and capture serialize with ${first} reaching the buyer lock first`, async () => {
      const f = await fixture(), buyer = await actor(), product = await simple(f); await add(buyer, product.id, 2);
      const receipt = await checkout(buyer), before = await cart(buyer);
      const barrier = await hold(tx => tx.$queryRaw`SELECT id FROM "User" WHERE id = ${buyer.id}::uuid FOR NO KEY UPDATE`);
      const adding = () => send("post", "/cart/items", buyer, { productId: product.id, variantId: null, quantity: 3 }).then(response => response);
      const paying = () => confirm(buyer, receipt.paymentId).then(response => response);
      const firstRequest = first === "add" ? adding() : paying(); let secondRequest!: Promise<Response>;
      try {
        await blockedBy(barrier.pid);
        secondRequest = first === "add" ? paying() : adding();
        await blockedBy(barrier.pid, 2);
      } finally { barrier.release(); await barrier.done; }
      const [one, two] = await Promise.all([firstRequest, secondRequest]);
      assert.equal((first === "capture" ? one : two).status, 200);
      assert.equal((first === "add" ? one : two).status, first === "add" ? 200 : 201);
      const current = await cart(buyer);
      assert.equal(current.version, before.version + 2); assert.equal(current.items.length, 1); assert.equal(current.items[0]!.quantity, 3);
      if (first === "add") assert.equal(current.items[0]!.id, before.items[0]!.id);
      else assert.notEqual(current.items[0]!.id, before.items[0]!.id);
      await assertPaid(buyer, receipt, 1);
    });
  }

  test("a capture blocked at an actual variant already holds its parent product lock", async () => {
    const f = await fixture(), buyer = await actor(), target = await variants(f);
    for (const variant of [...target.variants].reverse()) await add(buyer, target.product.id, 1, variant.id);
    const receipt = await checkout(buyer);
    const barrier = await hold(tx => tx.$queryRaw`SELECT id FROM "ProductVariant" WHERE id = ${target.variants[0]!.id}::uuid FOR UPDATE`);
    const capture = confirm(buyer, receipt.paymentId).then(response => response); let editing!: Promise<unknown>;
    try {
      const [capturePid] = await blockedBy(barrier.pid);
      editing = db.product.update({ where: { id: target.product.id }, data: { name: "Public name after capture" } }).then(row => row);
      await blockedBy(capturePid!);
    } finally { barrier.release(); await barrier.done; }
    assert.equal((await capture).status, 200); await editing; await assertPaid(buyer, receipt, 2);
    assert.deepEqual((await db.productVariant.findMany({ where: { productId: target.product.id } })).map(row => row.stockQuantity), [9, 9]);
  });

  test("expiry equality is inclusive under the parent lock and repeated expiry never duplicates effects", async () => {
    const f = await fixture(), buyer = await actor(), product = await simple(f); await add(buyer, product.id);
    const receipt = await checkout(buyer), row = await db.checkoutOrder.findUniqueOrThrow({ where: { id: receipt.checkoutId } });
    assert.equal(row.expiresAt.getTime() - row.createdAt.getTime(), 1_800_000);
    assert.equal(await expireCheckoutIfDue(receipt.checkoutId), false);
    const before = await effects(buyer);
    await db.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM "CheckoutOrder" WHERE id = ${receipt.checkoutId}::uuid FOR UPDATE`;
      const persisted = await tx.checkoutOrder.findUniqueOrThrow({ where: { id: receipt.checkoutId } });
      assert.equal(await expireLocked(tx, persisted, new Date(persisted.expiresAt.getTime() - 1)), false);
      assert.equal(await expireLocked(tx, persisted, persisted.expiresAt), true, "now === expiresAt must expire");
    });
    const expired = await effects(buyer);
    assert.equal(expired.checkouts[0]!.status, "EXPIRED"); assert.equal(expired.checkouts[0]!.payments[0]!.status, "CANCELLED");
    assert.deepEqual(expired.cart, before.cart); assert.deepEqual(expired.products, before.products); assert.equal(expired.movements.length, 0);
    assert.equal(expired.orders[0]!.paymentAllocation, null);
    assert.equal(expired.orders[0]!.statusHistory.filter(row => row.toStatus === "EXPIRED" && row.actorType === "SYSTEM").length, 1);
    assert.equal(expired.notifications.filter(row => row.type === "CHECKOUT_EXPIRED").length, 1);
    await expireCheckoutIfDue(receipt.checkoutId); await expireCheckoutIfDue(receipt.checkoutId);
    error(await confirm(buyer, receipt.paymentId), 409, "CHECKOUT_EXPIRED");
    error(await retry(buyer, receipt.checkoutId), 409, "CHECKOUT_EXPIRED");
    assert.deepEqual(await effects(buyer), expired);
  });

  test("a confirm queued at the parent sees a newly due deadline and commits expiry together with its replayable rejection", async () => {
    const f = await fixture(), buyer = await actor(), product = await simple(f); await add(buyer, product.id);
    const receipt = await checkout(buyer), before = await effects(buyer), key = randomUUID();
    const barrier = await hold(tx => tx.$queryRaw`SELECT id FROM "CheckoutOrder" WHERE id = ${receipt.checkoutId}::uuid FOR UPDATE`,
      tx => tx.$executeRaw`UPDATE "CheckoutOrder" SET "createdAt" = clock_timestamp() - interval '30 minutes',
        "expiresAt" = clock_timestamp() WHERE "id" = ${receipt.checkoutId}::uuid`);
    const pending = confirm(buyer, receipt.paymentId, "SUCCESS", key).then(response => response);
    try { await blockedBy(barrier.pid); } finally { barrier.release(); await barrier.done; }
    const response = await pending; error(response, 409, "CHECKOUT_EXPIRED");
    const expired = await effects(buyer), record = await db.idempotencyRecord.findFirstOrThrow({ where: { actorUserId: buyer.id, key } });
    assert.equal(expired.checkouts[0]!.status, "EXPIRED"); assert.equal(record.status, "FAILED"); assert.equal(record.errorCode, "CHECKOUT_EXPIRED");
    assert.deepEqual(record.responseBody, response.body); assert.deepEqual(expired.cart, before.cart); assert.deepEqual(expired.products, before.products);
    assert.equal(expired.movements.length, 0); assert.equal(expired.orders[0]!.paymentAllocation, null);
    assert.deepEqual((await confirm(buyer, receipt.paymentId, "SUCCESS", key)).body, response.body);
    assert.deepEqual(await effects(buyer), expired);
  });

  test("a checkout becoming due while capture waits for catalog stock expires after that wait", async () => {
    const f = await fixture(), buyer = await actor(), product = await simple(f); await add(buyer, product.id);
    const receipt = await checkout(buyer);
    const barrier = await hold(tx => tx.$queryRaw`SELECT id FROM "Product" WHERE id = ${product.id}::uuid FOR UPDATE`);
    await db.$executeRaw`UPDATE "CheckoutOrder" SET "createdAt" = clock_timestamp() - interval '30 minutes',
      "expiresAt" = clock_timestamp() + interval '2 seconds' WHERE "id" = ${receipt.checkoutId}::uuid`;
    const before = await effects(buyer), pending = confirm(buyer, receipt.paymentId).then(response => response);
    try {
      await blockedBy(barrier.pid);
      const tick = () => db.$queryRaw<{ due: boolean }[]>`SELECT clock_timestamp() >= "expiresAt" AS due FROM "CheckoutOrder" WHERE id = ${receipt.checkoutId}::uuid`;
      assert.equal((await tick())[0]!.due, false, "The capture must demonstrably reach its stock wait before expiry");
      const deadline = Date.now() + 5_000;
      while (!(await tick())[0]!.due) { assert.ok(Date.now() < deadline); await yieldTurn(); }
    } finally { barrier.release(); await barrier.done; }
    error(await pending, 409, "CHECKOUT_EXPIRED");
    const expired = await effects(buyer);
    assert.equal(expired.checkouts[0]!.status, "EXPIRED"); assert.equal(expired.checkouts[0]!.payments[0]!.status, "CANCELLED");
    assert.deepEqual(expired.cart, before.cart); assert.deepEqual(expired.products, before.products);
    assert.equal(expired.movements.length, 0); assert.equal(expired.orders[0]!.paymentAllocation, null);
    assert.equal(expired.notifications.filter(row => row.type === "CHECKOUT_EXPIRED").length, 1);
  });

  test("expiry work winning before confirm gives CHECKOUT_EXPIRED even after the attempt becomes CANCELLED", async () => {
    const f = await fixture(), buyer = await actor(), product = await simple(f); await add(buyer, product.id);
    const receipt = await checkout(buyer); await confirm(buyer, receipt.paymentId, "FAILURE").expect(200);
    const next = (await retry(buyer, receipt.checkoutId).expect(201)).body.data;
    await due(receipt.checkoutId);
    const barrier = await hold(async tx => {
      await tx.$queryRaw`SELECT id FROM "CheckoutOrder" WHERE id = ${receipt.checkoutId}::uuid FOR UPDATE`;
      const current = await tx.checkoutOrder.findUniqueOrThrow({ where: { id: receipt.checkoutId } });
      await expireLocked(tx, current);
    });
    const pending = confirm(buyer, next.paymentId).then(response => response);
    try { await blockedBy(barrier.pid); } finally { barrier.release(); await barrier.done; }
    error(await pending, 409, "CHECKOUT_EXPIRED"); error(await confirm(buyer, receipt.paymentId), 409, "CHECKOUT_EXPIRED");
    const current = await effects(buyer);
    assert.equal(current.checkouts[0]!.payments.find(row => row.id === receipt.paymentId)!.status, "FAILED");
    assert.equal(current.checkouts[0]!.payments.find(row => row.id === next.paymentId)!.status, "CANCELLED");
    assert.equal(current.notifications.filter(row => row.type === "CHECKOUT_EXPIRED").length, 1);
    assert.equal(current.orders[0]!.statusHistory.filter(row => row.toStatus === "EXPIRED").length, 1);
  });

  test("queued capture rechecks session revocation and never mutates money, stock or cart", async () => {
    const f = await fixture(), buyer = await actor(), product = await simple(f); await add(buyer, product.id);
    const receipt = await checkout(buyer), before = await effects(buyer);
    const barrier = await hold(tx => tx.$queryRaw`SELECT id FROM "User" WHERE id = ${buyer.id}::uuid FOR NO KEY UPDATE`,
      tx => tx.authSession.update({ where: { id: buyer.sessionId }, data: { revokedAt: new Date() } }));
    const pending = confirm(buyer, receipt.paymentId).then(response => response);
    try { await blockedBy(barrier.pid); } finally { barrier.release(); await barrier.done; }
    error(await pending, 401, "SESSION_EXPIRED"); assert.deepEqual(await effects(buyer), before);
  });

  test("foreign resources and quote tokens are opaque even to ADMIN, while blocked buyers can read only paid history", async () => {
    const f = await fixture(), buyer = await actor(), foreign = await actor(), admin = await actor("ADMIN"), product = await simple(f);
    await add(buyer, product.id); const quote = await preview(buyer), receipt = (await create(buyer, quote).expect(201)).body.data as CheckoutCreatedReceipt;
    const order = await db.storeOrder.findFirstOrThrow({ where: { checkoutOrderId: receipt.checkoutId } });
    for (const as of [foreign, admin]) {
      error(await create(as, quote), 404, "RESOURCE_NOT_FOUND");
      for (const path of [`/checkouts/${receipt.checkoutId}`, `/payments/${receipt.paymentId}`, `/orders/${order.id}`]) {
        const response = await get(path, as); error(response, 404, "RESOURCE_NOT_FOUND");
        assert.ok(!JSON.stringify(response.body).includes(delivery.recipientEmail));
      }
      error(await confirm(as, receipt.paymentId), 404, "RESOURCE_NOT_FOUND");
      error(await retry(as, receipt.checkoutId), 404, "RESOURCE_NOT_FOUND");
      assert.equal((await get("/orders", as).expect(200)).body.data.total, 0);
    }
    const forged = { ...quote, quoteToken: "A".repeat(43) }; error(await create(buyer, forged), 404, "RESOURCE_NOT_FOUND");
    await confirm(buyer, receipt.paymentId).expect(200);
    await add(buyer, product.id); const unpaid = await checkout(buyer);
    await db.user.update({ where: { id: buyer.id }, data: { status: "BLOCKED", blockedAt: new Date(), blockedReason: "Fixture blocked buyer" } });
    for (const path of [`/checkouts/${receipt.checkoutId}`, `/payments/${receipt.paymentId}`, `/orders/${order.id}`]) await get(path, buyer).expect(200);
    error(await get(`/checkouts/${unpaid.checkoutId}`, buyer), 403, "ACCOUNT_BLOCKED");
    error(await get(`/payments/${unpaid.paymentId}`, buyer), 403, "ACCOUNT_BLOCKED");
    error(await confirm(buyer, unpaid.paymentId), 403, "ACCOUNT_BLOCKED");
    assert.deepEqual((await get("/orders", buyer).expect(200)).body.data.items.map((row: { id: string }) => row.id), [order.id]);
  });

  test("unavailable targets do not leak later private prices or labels, and paid details retain historical snapshots", async () => {
    const f = await fixture(), buyer = await actor(), product = await simple(f); await add(buyer, product.id);
    const receipt = await checkout(buyer), before = await effects(buyer);
    await db.product.update({ where: { id: product.id }, data: { publicationStatus: "ARCHIVED", name: "PRIVATE product", priceMinor: 987654321n } });
    const rejected = await confirm(buyer, receipt.paymentId); error(rejected, 409, "CHECKOUT_ITEMS_UNAVAILABLE");
    assert.deepEqual(Object.keys(rejected.body.error.details), ["unavailableItems"]);
    assert.ok(!JSON.stringify(rejected.body).includes("987654321")); assert.ok(!JSON.stringify(rejected.body).includes("PRIVATE"));
    await db.product.update({ where: { id: product.id }, data: { publicationStatus: "ACTIVE", name: product.name, priceMinor: product.priceMinor } });
    await confirm(buyer, receipt.paymentId).expect(200);
    await db.store.update({ where: { id: f.store.id }, data: { status: "BLOCKED", name: "PRIVATE renamed store" } });
    await db.product.update({ where: { id: product.id }, data: { publicationStatus: "ARCHIVED", name: "PRIVATE renamed product", priceMinor: 987654321n } });
    const historical = (await get(`/orders/${before.orders[0]!.id}`, buyer).expect(200)).body.data;
    assert.equal(historical.store.name, f.store.name); assert.equal(historical.store.href, null);
    assert.equal(historical.items[0].productName, product.name); assert.equal(historical.items[0].unitPriceMinor, "100");
    assert.equal(historical.items[0].imageUrl, null); assert.deepEqual(historical.delivery, delivery);
    assert.ok(!JSON.stringify(historical).includes("PRIVATE")); assert.ok(!JSON.stringify(historical).includes("987654321"));
  });

  test("reciprocal store owners capture in sorted user order and an owner may purchase their own store", async () => {
    const pair = [await fixture(), await fixture()].sort((a, b) => a.owner.id.localeCompare(b.owner.id));
    const low = pair[0]!, high = pair[1]!, a = await simple(low), b = await simple(high);
    await add(low.owner, b.id); await add(high.owner, a.id);
    const forwardReceipt = await checkout(low.owner), reverseReceipt = await checkout(high.owner);
    const barrier = await hold(tx => tx.$queryRaw`SELECT id FROM "User" WHERE id = ${high.owner.id}::uuid FOR NO KEY UPDATE`);
    const forward = confirm(low.owner, forwardReceipt.paymentId).then(response => response); let reverse!: Promise<Response>;
    try {
      const [firstPid] = await blockedBy(barrier.pid);
      reverse = confirm(high.owner, reverseReceipt.paymentId).then(response => response);
      await blockedBy(firstPid!);
    } finally { barrier.release(); await barrier.done; }
    assert.equal((await forward).status, 200); assert.equal((await reverse).status, 200);
    await assertPaid(low.owner, forwardReceipt, 1); await assertPaid(high.owner, reverseReceipt, 1);
    await add(low.owner, a.id); const own = await checkout(low.owner); await confirm(low.owner, own.paymentId).expect(200);
    await assertPaid(low.owner, own, 1);
  });

  test("missing or malformed global commission never creates a quote or pending commerce rows", async () => {
    const f = await fixture(), buyer = await actor(), product = await simple(f); await add(buyer, product.id);
    const current = await cart(buyer), initialQuotes = await db.checkoutQuote.count({ where: { buyerId: buyer.id } });
    const valid = await db.platformSetting.findUniqueOrThrow({ where: { id: settingId! } });
    try {
      for (const value of ["500", 1.5, -1, 10001, { rateBps: 500 }]) {
        await db.platformSetting.update({ where: { id: settingId! }, data: { value } });
        error(await send("post", "/checkout/preview", buyer, { expectedCartVersion: current.version, delivery }), 503, "COMMISSION_NOT_CONFIGURED");
      }
      await db.platformSetting.update({ where: { id: settingId! }, data: { key: `${prefix}-temporarily-absent` } });
      error(await send("post", "/checkout/preview", buyer, { expectedCartVersion: current.version, delivery }), 503, "COMMISSION_NOT_CONFIGURED");
      assert.equal(await db.checkoutQuote.count({ where: { buyerId: buyer.id } }), initialQuotes);
      assert.equal(await db.checkoutOrder.count({ where: { buyerId: buyer.id } }), 0); assert.deepEqual(await cart(buyer), current);
    } finally { await db.platformSetting.update({ where: { id: settingId! }, data: { key: valid.key, value: valid.value as Prisma.InputJsonValue, version: valid.version } }); }
  });

  test("database guards protect quote, source lineage, store snapshot and a single open attempt before payment", async () => {
    const f = await fixture(), buyer = await actor(), other = await actor(), product = await simple(f); await add(buyer, product.id); await add(other, product.id);
    const quote = await preview(buyer), receipt = (await create(buyer, quote).expect(201)).body.data as CheckoutCreatedReceipt;
    const order = await db.storeOrder.findFirstOrThrow({ where: { checkoutOrderId: receipt.checkoutId }, include: { items: true } });
    const before = await effects(buyer), foreignCart = await cart(other);
    for (const attempt of [
      () => db.checkoutQuote.update({ where: { id: quote.quoteId }, data: { cartVersion: quote.cartVersion + 1 } }),
      () => db.checkoutQuote.update({ where: { id: quote.quoteId }, data: { snapshot: { schemaVersion: 1 } } }),
      () => db.checkoutOrder.update({ where: { id: receipt.checkoutId }, data: { sourceCartId: foreignCart.id } }),
      () => db.checkoutOrder.update({ where: { id: receipt.checkoutId }, data: { quoteId: null } }),
      () => db.storeOrder.update({ where: { id: order.id }, data: { storeNameSnapshot: "Changed agreed store" } }),
      () => db.orderItem.update({ where: { id: order.items[0]!.id }, data: { sourceCartItemId: randomUUID() } }),
      () => db.payment.create({ data: { checkoutOrderId: receipt.checkoutId, totalAmountMinor: 100n, idempotencyKey: randomUUID() } }),
    ]) await assert.rejects(attempt);
    assert.deepEqual(await effects(buyer), before);
    await send("delete", `/cart/items/${order.items[0]!.sourceCartItemId}`, buyer, { expectedVersion: before.cart.version }).expect(200);
    assert.equal((await cart(buyer)).items.length, 0, "Immutable lineage deliberately has no CartItem foreign key");
  });
});

