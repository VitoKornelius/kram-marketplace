import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { setImmediate as yieldTurn } from "node:timers/promises";
import { after, before, describe, test, type TestContext } from "node:test";
import { Client } from "pg";
import type { CheckoutQuote, Prisma } from "../src/generated/prisma/client.js";

// This worker scans the WHOLE database. Never point it at the shared integration
// database, even with the usual advisory fixture lock. Provision a fresh disposable
// database, apply the existing migrations without seeds, then run ONLY this file:
//   CHECKOUT_EXPIRY_TEST_DATABASE_URL=postgresql://.../checkout_expiry_test_<suffix>
//   CHECKOUT_EXPIRY_ISOLATED=1
//   npx tsx --test --test-concurrency=1 test/checkout-expiry.test.ts
// Run from apps/api and drop the dedicated database afterward. Immutable financial,
// history and notification fixtures are intentionally retained; there is no cleanup
// bypass, trigger replacement, migration change or production fault-injection hook.
const testDatabase = process.env.CHECKOUT_EXPIRY_TEST_DATABASE_URL;
const isolated = process.env.CHECKOUT_EXPIRY_ISOLATED === "1";
if (testDatabase || isolated) {
  assert.ok(testDatabase && isolated, "Expiry tests require both the dedicated database URL and CHECKOUT_EXPIRY_ISOLATED=1");
  const parsed = new URL(testDatabase);
  assert.ok(["postgres:", "postgresql:"].includes(parsed.protocol));
  assert.match(decodeURIComponent(parsed.pathname.slice(1)), /^checkout_expiry_test_[a-z0-9_]+$/,
    "The global expiry worker requires a freshly provisioned checkout_expiry_test_<suffix> database");
}
process.env.DATABASE_URL = testDatabase ?? "postgresql://test:test@127.0.0.1:1/checkout_expiry_test_disabled";
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "checkout-expiry-isolated-fixture-secret-".repeat(4);
process.env.APP_ORIGIN = "http://localhost:8088";
process.env.COOKIE_SECURE = "false";
process.env.LOG_LEVEL = "silent";
const { db } = await import("../src/db.js");
const { sweepCheckoutExpiry, startCheckoutSweep, stopCheckoutSweep } = await import("../src/checkout/expiry.js");
const prefix = `expiry-${randomUUID()}`;
const minute = 60_000, hour = 60 * minute;
let exclusive: Client | undefined;
let catalog: { storeId: string; productId: string; productSlug: string; settingId: string };

async function clock() {
  return (await db.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() AS now`)[0]!.now;
}

async function user(role: "USER" | "ADMIN" = "USER") {
  return db.user.create({ data: { email: `${prefix}-${randomUUID()}@example.invalid`, role,
    firstName: "Expiry", lastName: "Isolated fixture", passwordHash: "unused-expiry-fixture-password" } });
}

// Seed a complete, internally consistent pending checkout directly. These tests
// target the background worker; HTTP agreement/capture behavior has its own suite.
async function pending(dueAgoMs: number, quoteExpiresAgoMs?: number) {
  const now = await clock(), buyer = await user();
  const expiresAt = new Date(now.getTime() - dueAgoMs);
  const createdAt = new Date(expiresAt.getTime() - 30 * minute);
  const quoteExpiresAt = quoteExpiresAgoMs === undefined
    ? new Date(createdAt.getTime() + 4 * minute)
    : new Date(now.getTime() - quoteExpiresAgoMs);
  return db.$transaction(async tx => {
    const cart = await tx.cart.create({ data: { userId: buyer.id } });
    const source = await tx.cartItem.create({ data: { cartId: cart.id, productId: catalog.productId,
      itemKey: `product:${catalog.productId}`, quantity: 1, addedUnitPriceMinor: 100n } });
    const delivery = { recipientFirstName: "Олена", recipientLastName: "Тестова", recipientPhone: "+380501234567",
      recipientEmail: "expiry-fixture@example.invalid", city: "Київ", deliveryMethod: "BRANCH" as const,
      requestedCarrier: "Тестовий перевізник", branchNumber: "12", addressLine: null, postalCode: null, deliveryNote: null };
    const snapshot = { schemaVersion: 1, delivery,
      commission: { settingId: catalog.settingId, version: 1, rateBps: 500 }, totalAmountMinor: "100",
      stores: [{ storeId: catalog.storeId, storeName: "Expiry fixture store", itemsSubtotalMinor: "100",
        platformFeeMinor: "5", sellerAmountMinor: "95", items: [{ sourceCartItemId: source.id,
          productId: catalog.productId, variantId: null, productName: "Expiry fixture product", productSlug: catalog.productSlug,
          variantName: null, selectedOptions: [], sku: "EXPIRY-FIXTURE", imageUrl: null, quantity: 1,
          regularUnitPriceMinor: "100", unitPriceMinor: "100", discountMinor: "0", lineTotalMinor: "100", currency: "UAH" }] }] };
    const quote = await tx.checkoutQuote.create({ data: { buyerId: buyer.id, sourceCartId: cart.id, cartVersion: cart.version,
      tokenHash: createHash("sha256").update(randomUUID()).digest("hex"), snapshot,
      createdAt: new Date(quoteExpiresAt.getTime() - 5 * minute), expiresAt: quoteExpiresAt } });
    const checkout = await tx.checkoutOrder.create({ data: { buyerId: buyer.id, sourceCartId: cart.id, quoteId: quote.id,
      totalAmountMinor: 100n, idempotencyKey: randomUUID(), createdAt, expiresAt,
      deliverySnapshot: { create: delivery } } });
    const order = await tx.storeOrder.create({ data: { checkoutOrderId: checkout.id, buyerId: buyer.id, storeId: catalog.storeId,
      storeNameSnapshot: "Expiry fixture store", sequenceNumber: 1, publicNumber: `${checkout.publicNumber}-1`,
      itemsSubtotalMinor: 100n, commissionRateBps: 500, platformFeeMinor: 5n, sellerAmountMinor: 95n,
      items: { create: { productId: catalog.productId, sourceCartItemId: source.id,
        productName: "Expiry fixture product", productSlug: catalog.productSlug, selectedOptions: { schemaVersion: 1, options: [] },
        sku: "EXPIRY-FIXTURE", quantity: 1, regularUnitPriceMinor: 100n, unitPriceMinor: 100n, discountMinor: 0n, lineTotalMinor: 100n } },
      statusHistory: { create: { fromStatus: null, toStatus: "PENDING_PAYMENT", actorType: "BUYER", actorUserId: buyer.id } } } });
    const payment = await tx.payment.create({ data: { checkoutOrderId: checkout.id, totalAmountMinor: 100n, idempotencyKey: randomUUID() } });
    await tx.notification.create({ data: { recipientUserId: buyer.id, type: "CHECKOUT_CREATED", context: "BUYER",
      title: "Fixture created", body: "Isolated pending checkout", entityType: "CHECKOUT_ORDER", entityId: checkout.id,
      actionUrl: `/checkout/${checkout.id}`, deduplicationKey: `CHECKOUT_CREATED:${checkout.id}:${buyer.id}` } });
    return { buyerId: buyer.id, checkoutId: checkout.id, orderId: order.id, paymentId: payment.id, cartId: cart.id, quote };
  });
}
type Fixture = Awaited<ReturnType<typeof pending>>;

async function effects(f: Fixture) {
  return {
    checkout: await db.checkoutOrder.findUniqueOrThrow({ where: { id: f.checkoutId }, include: { deliverySnapshot: true,
      payments: { orderBy: { id: "asc" } }, storeOrders: { orderBy: { id: "asc" }, include: { items: { orderBy: { id: "asc" } },
        statusHistory: { orderBy: { id: "asc" } }, paymentAllocation: true, cancellation: true } } } }),
    cart: await db.cart.findUniqueOrThrow({ where: { id: f.cartId }, include: { items: { orderBy: { id: "asc" } } } }),
    product: await db.product.findUniqueOrThrow({ where: { id: catalog.productId } }),
    movements: await db.inventoryMovement.findMany({ where: { productId: catalog.productId }, orderBy: { id: "asc" } }),
    notifications: await db.notification.findMany({ where: { entityId: { in: [f.checkoutId, f.orderId] } }, orderBy: { id: "asc" } }),
  };
}

async function assertExpiredOnce(f: Fixture, before: Awaited<ReturnType<typeof effects>>) {
  const value = await effects(f), order = value.checkout.storeOrders[0]!;
  assert.equal(value.checkout.status, "EXPIRED");
  assert.equal(value.checkout.version, before.checkout.version + 1);
  assert.equal(value.checkout.successfulPaymentId, null); assert.equal(value.checkout.paidAt, null);
  assert.equal(value.checkout.payments[0]!.status, "CANCELLED");
  assert.equal(value.checkout.payments[0]!.version, before.checkout.payments[0]!.version + 1);
  assert.equal(order.status, "EXPIRED"); assert.equal(order.version, before.checkout.storeOrders[0]!.version + 1);
  assert.equal(order.statusHistory.filter(row => row.toStatus === "EXPIRED" && row.actorType === "SYSTEM").length, 1);
  assert.equal(value.notifications.filter(row => row.type === "CHECKOUT_EXPIRED" && row.recipientUserId === f.buyerId).length, 1);
  assert.equal(order.paymentAllocation, null); assert.equal(order.cancellation, null);
  assert.deepEqual(value.cart, before.cart); assert.deepEqual(value.product, before.product); assert.deepEqual(value.movements, before.movements);
  return value;
}

async function lockRow(table: "CheckoutOrder" | "CheckoutQuote", id: string) {
  const client = new Client({ connectionString: testDatabase });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query(`SELECT id FROM "${table}" WHERE id = $1::uuid FOR UPDATE`, [id]);
    const { rows } = await client.query<{ pid: number }>("SELECT pg_backend_pid()::integer AS pid");
    let released = false;
    return { pid: rows[0]!.pid, release: async () => {
      if (released) return;
      released = true;
      try { await client.query("ROLLBACK"); } finally { await client.end(); }
    } };
  } catch (error) { await client.end(); throw error; }
}

async function blockedBy(pid: number) {
  const deadline = Date.now() + 5_000;
  do {
    const rows = await db.$queryRaw<{ pid: number }[]>`SELECT pid::integer FROM pg_stat_activity
      WHERE datname = current_database() AND ${pid}::integer = ANY(pg_blocking_pids(pid))`;
    if (rows.length) return;
    assert.ok(Date.now() < deadline, "Immediate sweep never reached its real checkout row-lock wait");
    await yieldTurn();
  } while (true);
}

function scheduler(t: TestContext) {
  // Only the timer boundary is controlled. The immediate run, SQL queries,
  // transactions, real PostgreSQL row waits and expiry effects remain real.
  const active = new Map<ReturnType<typeof setInterval>, { callback: () => void; delay: number | undefined; unrefs: number }>();
  const schedule = t.mock.method(globalThis, "setInterval", ((callback: () => void, delay?: number) => {
    const entry = { callback, delay, unrefs: 0 };
    const handle = { unref: () => { entry.unrefs++; return handle; } } as ReturnType<typeof setInterval>;
    active.set(handle, entry);
    return handle;
  }) as typeof setInterval);
  const clear = t.mock.method(globalThis, "clearInterval", ((handle: ReturnType<typeof setInterval>) => {
    active.delete(handle);
  }) as typeof clearInterval);
  return { active, restore: () => { schedule.mock.restore(); clear.mock.restore(); } };
}

describe("global checkout expiry in a dedicated disposable database", { skip: !testDatabase, concurrency: false, timeout: 60_000 }, () => {
  before(async () => {
    exclusive = new Client({ connectionString: testDatabase }); await exclusive.connect();
    const locked = await exclusive.query<{ locked: boolean }>("SELECT pg_try_advisory_lock(42010, 991) AS locked");
    assert.equal(locked.rows[0]!.locked, true, "Another isolated expiry test is already using this database");
    const name = (await db.$queryRaw<{ name: string }[]>`SELECT current_database() AS name`)[0]!.name;
    assert.equal(name, decodeURIComponent(new URL(testDatabase!).pathname.slice(1)));
    const counts = await Promise.all([db.user.count(), db.store.count(), db.product.count(), db.category.count(), db.cart.count(),
      db.checkoutOrder.count(), db.checkoutQuote.count(), db.notification.count()]);
    assert.ok(counts.every(count => count === 0), "Refusing a global sweep against a nonempty database: provision a NEW disposable database");
    const admin = await user("ADMIN"), owner = await user();
    const setting = await db.platformSetting.create({ data: { key: "commissionRateBps", value: 500, updatedByAdminId: admin.id } });
    const category = await db.category.create({ data: { name: "Expiry fixtures", slug: prefix, path: prefix, status: "ACTIVE" } });
    const store = await db.store.create({ data: { ownerId: owner.id, name: "Expiry fixture store", slug: prefix,
      shortDescription: "Dedicated disposable worker fixture", status: "ACTIVE" } });
    const product = await db.$transaction(async tx => {
      // The deferred catalog guard requires the simple product and its sole SKU
      // to exist together at commit, just as in the checkout integration fixtures.
      const row = await tx.product.create({ data: { storeId: store.id, categoryId: category.id,
        name: "Expiry fixture product", slug: prefix, description: "Fixture", priceMinor: 100n, stockQuantity: 1000,
        publicationStatus: "ACTIVE", publishedAt: new Date() } });
      await tx.skuRegistry.create({ data: { storeId: store.id, productId: row.id, sku: "EXPIRY-FIXTURE" } });
      return row;
    });
    catalog = { storeId: store.id, productId: product.id, productSlug: product.slug, settingId: setting.id };
  });

  after(async () => {
    try { await stopCheckoutSweep(); } finally {
      try { await db.$disconnect(); } finally { await exclusive?.end(); }
    }
  });

  test("a late candidate failure rolls back every expiry write, continues later rows and still cleans old quotes", async () => {
    const failed = await pending(10 * minute), later = await pending(5 * minute), last = await pending(minute);
    await db.notification.create({ data: { recipientUserId: failed.buyerId, type: "FIXTURE_COLLISION", context: "BUYER",
      title: "Fixture collision", body: "Final expiry notification insert must fail atomically", entityType: "CHECKOUT_ORDER",
      entityId: failed.checkoutId, actionUrl: `/checkout/${failed.checkoutId}`,
      deduplicationKey: `CHECKOUT_EXPIRED:${failed.checkoutId}:${failed.buyerId}` } });
    const oldQuote = await cloneQuote(failed.quote, new Date((await clock()).getTime() - 25 * hour));
    const beforeFailed = await effects(failed), beforeLater = await effects(later), beforeLast = await effects(last);
    try {
      await assert.rejects(sweepCheckoutExpiry(), (error: unknown) => {
        assert.ok(error instanceof AggregateError); assert.equal(error.errors.length, 1);
        assert.equal((error.errors[0] as { code?: string }).code, "P2002", "The final notification unique constraint must be the failure");
        return true;
      });
      assert.deepEqual(await effects(failed), beforeFailed, "Parent, attempt, child order, history and notification changes must all roll back");
      await assertExpiredOnce(later, beforeLater); await assertExpiredOnce(last, beforeLast);
      assert.equal(await db.checkoutQuote.findUnique({ where: { id: oldQuote.id } }), null,
        "A failed checkout candidate must not prevent the independent quote cleanup pass");
    } finally {
      // Keep the append-only collision, but take only this deliberate bad fixture
      // out of later tests' global candidate set. No financial/history row is erased.
      await db.checkoutOrder.update({ where: { id: failed.checkoutId }, data: { expiresAt: new Date((await clock()).getTime() + 24 * hour) } });
    }
  });

  test("a version-exhausted first candidate cannot starve later due checkouts and can converge after repair", async () => {
    const failed = await pending(10 * minute), later = await pending(minute);
    await db.checkoutOrder.update({ where: { id: failed.checkoutId }, data: { version: 2147483647 } });
    const beforeFailed = await effects(failed), beforeLater = await effects(later);
    try {
      await assert.rejects(sweepCheckoutExpiry(), (error: unknown) => {
        assert.ok(error instanceof AggregateError); assert.equal(error.errors.length, 1);
        assert.equal((error.errors[0] as { code?: string }).code, "VERSION_LIMIT_REACHED"); return true;
      });
      assert.deepEqual(await effects(failed), beforeFailed);
      await assertExpiredOnce(later, beforeLater);
    } finally {
      await db.checkoutOrder.update({ where: { id: failed.checkoutId }, data: { version: 0 } });
    }
    const repaired = await effects(failed);
    await sweepCheckoutExpiry(); const completed = await assertExpiredOnce(failed, repaired);
    await sweepCheckoutExpiry(); assert.deepEqual(await effects(failed), completed);
  });

  test("start catches up immediately, stop drains a real in-flight transaction, and restart expires each checkout once", async t => {
    const timers = scheduler(t), errors: unknown[] = [], first = await pending(minute), beforeFirst = await effects(first);
    const blocker = await lockRow("CheckoutOrder", first.checkoutId);
    let stopping: Promise<void> | undefined;
    try {
      startCheckoutSweep(error => errors.push(error));
      startCheckoutSweep(error => errors.push(error));
      assert.equal(timers.active.size, 1, "Repeated start must keep one scheduled timer");
      const scheduled = [...timers.active.values()][0]!;
      assert.equal(scheduled.delay, 30_000); assert.equal(scheduled.unrefs, 1);
      await blockedBy(blocker.pid); // No timer callback was invoked: this is startup's immediate pass.
      let drained = false;
      stopping = stopCheckoutSweep().then(() => { drained = true; });
      await yieldTurn();
      assert.equal(timers.active.size, 0, "Stop must remove future ticks before awaiting the current pass");
      assert.equal(drained, false, "Stop must wait while the in-flight transaction is blocked");
      await blocker.release(); await stopping;
      const firstExpired = await assertExpiredOnce(first, beforeFirst);
      const second = await pending(minute), beforeSecond = await effects(second);
      assert.equal((await effects(second)).checkout.status, "PENDING_PAYMENT", "The stopped worker has no scheduled work");
      startCheckoutSweep(error => errors.push(error));
      assert.equal(timers.active.size, 1);
      await stopCheckoutSweep(); // Drain the new immediate pass without advancing a timer.
      await assertExpiredOnce(second, beforeSecond);
      assert.deepEqual(await effects(first), firstExpired, "Restart must not append duplicate expiry history or notices");
      await stopCheckoutSweep(); assert.equal(timers.active.size, 0); assert.deepEqual(errors, []);
    } finally {
      await blocker.release();
      try { await stopping; await stopCheckoutSweep(); } finally { timers.restore(); }
    }
  });

  test("quote cleanup removes at most 100 old unconsumed rows and skips consumed, recent, live and locked quotes", async () => {
    const consumed = await pending(26 * hour - 26 * minute, 26 * hour);
    const now = await clock(), eligible: CheckoutQuote[] = [];
    // An older locked row must not consume one of the 100 available cleanup slots.
    const locked = await cloneQuote(consumed.quote, new Date(now.getTime() - 27 * hour));
    for (let index = 0; index < 102; index++) {
      eligible.push(await cloneQuote(consumed.quote, new Date(now.getTime() - 24 * hour - 5 * minute + index)));
    }
    const recent = await cloneQuote(consumed.quote, new Date(now.getTime() - 24 * hour + 5 * minute));
    const live = await cloneQuote(consumed.quote, new Date(now.getTime() + 5 * minute));
    const retained = [consumed.quote, recent, live];
    const blocker = await lockRow("CheckoutQuote", locked.id);
    try {
      await sweepCheckoutExpiry();
      const remaining = await db.checkoutQuote.findMany({ where: { id: { in: eligible.map(row => row.id) } }, orderBy: { expiresAt: "asc" } });
      assert.deepEqual(remaining.map(row => row.id), eligible.slice(100).map(row => row.id),
        "One pass must delete exactly the earliest 100 eligible unlocked quotes");
      assert.deepEqual(await db.checkoutQuote.findUniqueOrThrow({ where: { id: locked.id } }), locked);
      for (const quote of retained) assert.deepEqual(await db.checkoutQuote.findUniqueOrThrow({ where: { id: quote.id } }), quote);
      await sweepCheckoutExpiry();
      assert.equal(await db.checkoutQuote.count({ where: { id: { in: eligible.map(row => row.id) } } }), 0);
      assert.deepEqual(await db.checkoutQuote.findUniqueOrThrow({ where: { id: locked.id } }), locked);
    } finally { await blocker.release(); }
    await sweepCheckoutExpiry();
    assert.equal(await db.checkoutQuote.findUnique({ where: { id: locked.id } }), null, "A released old quote is collected by the next pass");
    for (const quote of retained) assert.deepEqual(await db.checkoutQuote.findUniqueOrThrow({ where: { id: quote.id } }), quote);
  });
});

async function cloneQuote(template: CheckoutQuote, expiresAt: Date) {
  return db.checkoutQuote.create({ data: { buyerId: template.buyerId, sourceCartId: template.sourceCartId,
    cartVersion: template.cartVersion, tokenHash: createHash("sha256").update(randomUUID()).digest("hex"),
    snapshot: template.snapshot as Prisma.InputJsonValue, createdAt: new Date(expiresAt.getTime() - 5 * minute), expiresAt } });
}
