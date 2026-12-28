import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, describe, test } from "node:test";
import request from "supertest";
import type { SellerAnalyticsOverviewDTO, SellerAnalyticsProductsDTO, SellerFinanceDTO,
  SellerFinanceTransactionsDTO, SellerFinancialMetrics } from "@marketplace/shared";
import { createUserStore, poolForTests } from "./helpers/db-fixtures.js";
import { seedFulfillment } from "./helpers/fulfillment-fixtures.js";
import { deactivateFixtureCategories } from "./helpers/fixture-cleanup.js";
import { dates, historicalFixture, sameSeller } from "./helpers/seller-analytics-fixtures.js";
import { resolutionFixtures } from "./helpers/resolution-fixtures.js";

const testDatabase = process.env.DATABASE_TEST_URL;
if (testDatabase) assert.match(new URL(testDatabase).pathname, /(?:^|[_/-])test(?:ing)?(?:$|[_-])/i);
process.env.DATABASE_URL = testDatabase ?? "postgresql://test:test@127.0.0.1:1/seller_analytics_test";
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "seller-analytics-fixture-only-secret-".repeat(4);
process.env.APP_ORIGIN = "http://localhost:8088";
process.env.LOG_LEVEL = "silent";
const { createApp } = await import("../src/app.js");
const { db } = await import("../src/db.js");
const { signAccess } = await import("../src/auth/crypto.js");
const app = createApp({ credentialLimit: 1000, mailer: async () => {} }), pool = poolForTests();
const users = new Set<string>(), categories = new Set<string>();
const paths = ["/seller/analytics/overview", "/seller/analytics/products", "/seller/finance", "/seller/finance/transactions"];
type Actor = { id: string; sessionId: string; bearer: string };
async function actor(id?: string, role: "USER" | "ADMIN" = "USER"): Promise<Actor> {
  if (!id) id = (await db.user.create({ data: { email: `analytics-${randomUUID()}@example.invalid`, role,
    firstName: "Analytics", lastName: "Fixture", passwordHash: "fixture-only" } })).id;
  users.add(id);
  const session = await db.authSession.create({ data: { userId: id, refreshTokenHash: randomUUID() + randomUUID(),
    expiresAt: new Date(Date.now() + 3_600_000) } });
  return { id, sessionId: session.id, bearer: `Bearer ${await signAccess(id, session.id)}` };
}
async function fixture(options: Parameters<typeof seedFulfillment>[1] = {}) {
  const f = await seedFulfillment(pool!, { stage: "PAID", ...options });
  for (const order of f.orders) { users.add(order.userId); categories.add(order.categoryId); }
  return { ...f, buyer: await actor(f.buyerId) };
}
async function emptyStore() {
  const client = await pool!.connect();
  try { const f = await createUserStore(client); return { ...f, owner: await actor(f.userId) }; }
  finally { client.release(); }
}
function get(path: string, as: Actor) { return request(app).get(`/api/v1${path}`).set("Authorization", as.bearer); }
function post(path: string, as: Actor, body: object) {
  return request(app).post(`/api/v1${path}`).set("Authorization", as.bearer).set("Origin", process.env.APP_ORIGIN!)
    .set("Idempotency-Key", randomUUID()).send(body);
}
function custom(from: string, to = from) { return `period=CUSTOM&from=${from}&to=${to}`; }
async function finance(as: Actor, range = custom("2026-03-29")): Promise<SellerFinanceDTO> {
  return (await get(`/seller/finance?${range}`, as).expect(200)).body.data;
}
async function overview(as: Actor, range = custom("2026-03-29")): Promise<SellerAnalyticsOverviewDTO> {
  return (await get(`/seller/analytics/overview?${range}`, as).expect(200)).body.data;
}
async function transactions(as: Actor, query: string): Promise<SellerFinanceTransactionsDTO> {
  return (await get(`/seller/finance/transactions?${query}`, as).expect(200)).body.data;
}
const zeroMetrics: SellerFinancialMetrics = { paidOrders: 0, grossPaidMinor: "0", grossPaidUnits: 0, refundedMinor: "0",
  netSalesMinor: "0", releasedSellerMinor: "0", earnedPlatformFeeMinor: "0", completedUnits: 0, completedAmountMinor: "0" };
function allKeys(value: unknown): string[] {
  return value === null || typeof value !== "object" ? [] : Object.entries(value).flatMap(([key, nested]) => [key, ...allKeys(nested)]);
}

describe("seller analytics independent HTTP metrics and isolation", { skip: !testDatabase, concurrency: false }, () => {
  test("all four endpoints reject anonymous, stale sessions, bodies and unscoped/ambiguous queries with no-store", async () => {
    const shop = await emptyStore(), noStore = await actor(), admin = await actor(undefined, "ADMIN");
    for (const path of paths) {
      const anonymous = await request(app).get(`/api/v1${path}`).expect(401);
      assert.equal(anonymous.headers["cache-control"], "no-store");
      const ok = await get(path, shop.owner).expect(200); assert.equal(ok.headers["cache-control"], "no-store");
      for (const as of [noStore, admin]) {
        const missing = await get(path, as).expect(404); assert.equal(missing.headers["cache-control"], "no-store");
      }
      for (const query of ["storeId=" + shop.storeId, "userId=" + shop.userId, "timezone=UTC", "period=TODAY&period=TODAY",
        "period=unknown", "period=TODAY&from=2026-03-29", "period=CUSTOM", "period=CUSTOM&from=2026-02-30&to=2026-03-01",
        "period=CUSTOM&from=2026-03-30&to=2026-03-29", "period=CUSTOM&from=1999-12-31&to=2000-01-01",
        "period=CUSTOM&from=2099-01-01&to=2101-01-01", "period=CUSTOM&from=2000-01-01&to=2011-01-01"]) {
        const invalid = await get(`${path}?${query}`, shop.owner).expect(400);
        assert.equal(invalid.headers["cache-control"], "no-store");
      }
      await get(path, shop.owner).send({ period: "TODAY" }).expect(400);
    }
    for (const path of [paths[1]!, paths[3]!]) for (const query of ["page=0", "page=01", "page=1e2", "page=1&page=2", "pageSize=101", "pageSize=-1"])
      await get(`${path}?${query}`, shop.owner).expect(400);
    await get(`${paths[1]}?sort=ATTRIBUTED_REVENUE`, shop.owner).expect(400);
    await get(`${paths[3]}?status=PAID`, shop.owner).expect(400);
    await db.authSession.update({ where: { id: shop.owner.sessionId }, data: { revokedAt: new Date() } });
    for (const path of paths) {
      const response = await get(path, shop.owner).expect(401); assert.equal(response.headers["cache-control"], "no-store");
    }
    const expired = await actor(shop.userId);
    await db.authSession.update({ where: { id: expired.sessionId }, data: { createdAt: new Date(0), expiresAt: new Date(1000) } });
    for (const path of paths) await get(path, expired).expect(401);
  });

  test("empty draft/rejected/pending stores expose zeros, null ratios and collection coverage", async () => {
    const shop = await emptyStore();
    for (const status of ["DRAFT", "REJECTED", "PENDING_REVIEW"] as const) {
      await db.store.update({ where: { id: shop.storeId }, data: { status } });
      const report = await overview(shop.owner);
      assert.equal(report.store.id, shop.storeId); assert.equal(report.store.status, status);
      assert.deepEqual(report.metrics, zeroMetrics);
      assert.deepEqual(report.cancellation, { sellerCount: 0, buyerCount: 0, paidOrderCount: 0, sellerRatePercent: null });
      assert.deepEqual(report.processing, { shippedCount: 0, averageSeconds: null });
      assert.equal(report.ratings.reviewCount, 0); assert.equal(report.ratings.averageOverallRating, null);
      assert.equal(report.behavior.available, true);
      for (const key of ["storeViews", "productViews", "cartAdds", "checkoutStarts", "paidOrders", "completedPaidOrders"] as const) assert.equal(report.behavior[key], 0);
      for (const key of ["conversionPercent", "viewToCartPercent", "cartToPaidPercent", "paidToCompletedPercent"] as const) assert.equal(report.behavior[key], null);
      assert.ok(Number.isFinite(Date.parse(report.behavior.collectionStartedAt)));
      assert.equal(typeof report.behavior.partialPeriod, "boolean");
      assert.equal(report.behavior.series.length, 1);
      assert.equal(report.series.length, 1); assert.equal(report.series[0]!.grossPaidMinor, "0");
      assert.deepEqual(report.latestOrders, []); assert.deepEqual(report.topProducts.byCompletedUnits, []);
      assert.equal(report.stock.atRisk, 0);
      const money = await finance(shop.owner); assert.deepEqual(money.metrics, zeroMetrics);
      for (const bucket of Object.values(money.balances)) assert.deepEqual(bucket, { count: 0, grossMinor: "0", feeSnapshotMinor: "0", sellerSnapshotMinor: "0" });
      assert.equal(money.provider, "DEMO"); assert.equal(money.hasReservedPaidOut, false);
    }
    const products = (await get(`${paths[1]}?${custom("2026-03-29")}`, shop.owner).expect(200)).body.data as SellerAnalyticsProductsDTO;
    assert.equal(products.total, 0); assert.deepEqual(products.items, []); assert.equal(products.behaviorAvailable, true);
    assert.ok(Number.isFinite(Date.parse(products.collectionStartedAt)));
    const table = await transactions(shop.owner, custom("2026-03-29")); assert.equal(table.total, 0); assert.deepEqual(table.items, []);
  });

  test("shared multi-store payments, price changes, ADMIN and BLOCKED owners never broaden own allocation scope", async () => {
    const f = await fixture({ stores: 2, amount: 101n }), own = f.orders[0]!, other = f.orders[1]!;
    const seller = await actor(own.userId), second = await actor(other.userId);
    await dates(pool!, f, { paidAt: "2026-03-29T09:00:00.000Z" });
    await db.product.update({ where: { id: own.productId }, data: { priceMinor: 999999n } });
    const result = await finance(seller), foreign = await finance(second);
    assert.deepEqual(result.metrics, { ...zeroMetrics, paidOrders: 1, grossPaidUnits: 1, grossPaidMinor: "101", netSalesMinor: "101" });
    assert.deepEqual(result.balances.HELD, { count: 1, grossMinor: "101", feeSnapshotMinor: "5", sellerSnapshotMinor: "96" });
    assert.equal(foreign.metrics.grossPaidMinor, "30");
    const table = await transactions(seller, custom("2026-03-29"));
    assert.equal(table.total, 1); assert.equal(table.items[0]!.id, own.allocationId); assert.equal(table.items[0]!.commissionRateBps, 500);
    const dashboard = await overview(seller);
    assert.deepEqual(dashboard.latestOrders.map(order => order.id), [own.orderId]);
    for (const key of ["email", "phone", "passwordHash", "refreshTokenHash", "recipientEmail", "recipientPhone", "addressLine", "providerPaymentId"])
      assert.equal(allKeys(dashboard).includes(key), false, key);
    await db.user.update({ where: { id: own.userId }, data: { role: "ADMIN", status: "BLOCKED", blockedAt: new Date(), blockedReason: "Historical finance fixture" } });
    await db.store.update({ where: { id: own.storeId }, data: { status: "BLOCKED" } });
    for (const path of paths) {
      const blocked = (await get(`${path}?${custom("2026-03-29")}`, seller).expect(200)).body.data;
      assert.equal(blocked.store.id, own.storeId);
    }
    assert.equal((await finance(seller)).metrics.grossPaidMinor, "101");
  });

  test("payment, refund, release and completion anchors are independent, with negative net and all-time balances", async () => {
    const held = await fixture({ amount: 1000n }), target = held.orders[0]!, seller = await actor(target.userId);
    const refunded = await fixture({ amount: 2000n }), released = await fixture({ amount: 3000n, stage: "SHIPPED" }), cancelled = await fixture({ amount: 4000n }), zero = await fixture({ amount: 0n });
    for (const f of [refunded, released, cancelled, zero]) await sameSeller(pool!, f, target);
    await post(`/orders/${refunded.orders[0]!.orderId}/cancel`, refunded.buyer, { expectedVersion: 0, reason: "BUYER_CHANGED_MIND" }).expect(200);
    await post(`/seller/orders/${cancelled.orders[0]!.orderId}/cancel`, seller, { expectedVersion: 0, reason: "SELLER_OUT_OF_STOCK" }).expect(200);
    await post(`/orders/${released.orders[0]!.orderId}/confirm-receipt`, released.buyer, { expectedVersion: 3, acknowledged: true }).expect(200);
    await dates(pool!, held, { paidAt: "2026-03-28T10:00:00.000Z" });
    await dates(pool!, refunded, { paidAt: "2026-03-27T10:00:00.000Z", refundedAt: "2026-03-29T10:00:00.000Z" });
    await dates(pool!, released, { paidAt: "2026-03-27T10:00:00.000Z", shippedAt: "2026-03-29T10:00:00.000Z",
      releasedAt: "2026-03-29T11:00:00.000Z", completedAt: "2026-03-30T10:00:00.000Z" });
    await dates(pool!, cancelled, { paidAt: "2026-03-29T10:00:00.000Z", refundedAt: "2026-03-30T10:00:00.000Z" });
    await dates(pool!, zero, { paidAt: "2026-03-29T10:00:00.000Z" });
    const expected = { ...zeroMetrics, paidOrders: 2, grossPaidUnits: 2, grossPaidMinor: "4000", refundedMinor: "2000", netSalesMinor: "2000",
      releasedSellerMinor: "2850", earnedPlatformFeeMinor: "150" };
    const report = await overview(seller), money = await finance(seller);
    assert.deepEqual(money.metrics, expected); assert.deepEqual(report.metrics, expected);
    assert.deepEqual(report.cancellation, { sellerCount: 1, buyerCount: 0, paidOrderCount: 2, sellerRatePercent: 50 });
    assert.deepEqual(report.processing, { shippedCount: 1, averageSeconds: 172800 });
    assert.equal(report.fulfillment.CANCELLED, 1); assert.equal(report.fulfillment.PAID, 1); assert.equal(report.fulfillment.COMPLETED, 0);
    assert.deepEqual(money.balances.HELD, { count: 2, grossMinor: "1000", feeSnapshotMinor: "50", sellerSnapshotMinor: "950" });
    assert.deepEqual(money.balances.REFUNDED, { count: 2, grossMinor: "6000", feeSnapshotMinor: "300", sellerSnapshotMinor: "5700" });
    assert.deepEqual(money.balances.RELEASED, { count: 1, grossMinor: "3000", feeSnapshotMinor: "150", sellerSnapshotMinor: "2850" });
    const next = await finance(seller, custom("2026-03-30"));
    assert.deepEqual(next.metrics, { ...zeroMetrics, refundedMinor: "4000", netSalesMinor: "-4000", completedUnits: 1, completedAmountMinor: "3000" });
    assert.deepEqual(next.balances, money.balances);
    const future = await overview(seller, custom("2099-01-01"));
    assert.deepEqual(future.metrics, zeroMetrics); assert.deepEqual(future.balances, money.balances);
    assert.deepEqual(future.attention, report.attention); assert.equal(future.latestOrders.length, 5);
    assert.equal(report.attention.find(item => new URL(item.href, "http://fixture.invalid").searchParams.get("status") === "PAID")?.count, 2);
    const buyerCohort = await overview(seller, custom("2026-03-27"));
    assert.equal(buyerCohort.cancellation.buyerCount, 1); assert.equal(buyerCohort.cancellation.sellerCount, 0);
    const table = await transactions(seller, custom("2026-03-29"));
    assert.equal(table.total, 2); assert.deepEqual(new Set(table.items.map(row => row.id)), new Set([cancelled.orders[0]!.allocationId, zero.orders[0]!.allocationId]));
    assert.equal((await transactions(seller, `${custom("2026-03-30")}&status=REFUNDED`)).total, 0);
    const point = report.series[0]!; assert.equal(point.refundedMinor, "2000"); assert.equal(point.netSalesMinor, "2000");
    const negative = await overview(seller, custom("2026-03-30")); assert.equal(negative.series[0]!.netSalesMinor, "-4000");
  });

  test("Kyiv spring/fall DST boundaries include exact start and exclude next midnight; zero-filled buckets clip monthly edges", async () => {
    for (const spec of [
      { day: "2026-03-29", start: "2026-03-28T22:00:00.000Z", end: "2026-03-29T21:00:00.000Z", hours: 23 },
      { day: "2026-10-25", start: "2026-10-24T21:00:00.000Z", end: "2026-10-25T22:00:00.000Z", hours: 25 },
    ]) {
      const first = await fixture({ amount: 100n }), seller = await actor(first.orders[0]!.userId);
      const before = await fixture({ amount: 200n }), last = await fixture({ amount: 300n }), after = await fixture({ amount: 400n });
      for (const f of [before, last, after]) await sameSeller(pool!, f, first.orders[0]!);
      await dates(pool!, first, { paidAt: spec.start });
      await dates(pool!, before, { paidAt: new Date(Date.parse(spec.start) - 1).toISOString() });
      await dates(pool!, last, { paidAt: new Date(Date.parse(spec.end) - 1).toISOString() });
      await dates(pool!, after, { paidAt: spec.end });
      const report = await overview(seller, custom(spec.day));
      assert.equal(report.range.fromInclusive, spec.start); assert.equal(report.range.toExclusive, spec.end);
      assert.equal(report.range.timezone, "Europe/Kyiv"); assert.equal(report.range.granularity, "DAY");
      assert.equal((Date.parse(report.range.toExclusive) - Date.parse(report.range.fromInclusive)) / 3_600_000, spec.hours);
      assert.equal(report.metrics.grossPaidMinor, "400"); assert.equal(report.metrics.paidOrders, 2);
      assert.equal(report.series.length, 1); assert.equal(report.series[0]!.grossPaidMinor, "400");
    }
    const shop = await emptyStore(), leap = await overview(shop.owner, custom("2024-02-28", "2024-03-01"));
    assert.deepEqual(leap.series.map(point => point.date), ["2024-02-28", "2024-02-29", "2024-03-01"]);
    const daily = await overview(shop.owner, custom("2024-01-01", "2024-12-31"));
    assert.equal(daily.range.granularity, "DAY"); assert.equal(daily.series.length, 366);
    const monthly = await overview(shop.owner, custom("2024-01-15", "2025-02-10"));
    assert.equal(monthly.range.granularity, "MONTH"); assert.equal(monthly.series.length, 14);
    assert.equal(monthly.series[0]!.fromInclusive, "2024-01-14T22:00:00.000Z");
    assert.equal(monthly.series.at(-1)!.toExclusive, "2025-02-10T22:00:00.000Z");
    assert.ok(monthly.series.every(point => point.grossPaidMinor === "0" && point.paidOrders === 0));
  });

  test("aggregation exceeds Int64 exactly and transactions paginate by paidAt then allocation id without fan-out", async () => {
    const huge = 9_000_000_000_000_000_000n, first = await fixture({ amount: huge }), second = await fixture({ amount: huge }), zero = await fixture({ amount: 0n });
    const seller = await actor(first.orders[0]!.userId);
    for (const f of [second, zero]) await sameSeller(pool!, f, first.orders[0]!);
    for (const f of [first, second, zero]) await dates(pool!, f, { paidAt: "2026-03-29T12:00:00.000Z" });
    const result = await finance(seller);
    assert.equal(result.metrics.grossPaidMinor, "18000000000000000000");
    assert.equal(result.metrics.netSalesMinor, "18000000000000000000");
    assert.equal(result.metrics.paidOrders, 3); assert.equal(result.metrics.grossPaidUnits, 3);
    assert.deepEqual(result.balances.HELD, { count: 3, grossMinor: "18000000000000000000", feeSnapshotMinor: "900000000000000000", sellerSnapshotMinor: "17100000000000000000" });
    const expectedIds = [first, second, zero].map(f => f.orders[0]!.allocationId).sort().reverse();
    for (let page = 1; page <= 3; page++) {
      const table = await transactions(seller, `${custom("2026-03-29")}&status=HELD&pageSize=1&page=${page}`);
      assert.equal(table.total, 3); assert.equal(table.pageSize, 1); assert.equal(table.items.length, 1);
      assert.equal(table.items[0]!.id, expectedIds[page - 1]);
    }
    assert.deepEqual((await transactions(seller, `${custom("2026-03-29")}&pageSize=1&page=4`)).items, []);
    assert.equal((await transactions(seller, `${custom("2026-03-29")}&status=DISPUTED`)).total, 0);
  });

  test("real checkout variants collapse by product, count distinct paid orders and keep unsold products with deterministic pagination", async () => {
    const f = resolutionFixtures(db, app, signAccess, testDatabase!);
    await f.setup();
    try {
      const shop = await f.shop(), buyer = await f.actor(), product = await f.product(shop, true, 100n);
      const otherVariant = await db.$transaction(async tx => {
        const option = await tx.productOption.findFirstOrThrow({ where: { productId: product.id } });
        const value = await tx.productOptionValue.create({ data: { productOptionId: option.id, label: "Червоний", value: "red", position: 1 } });
        const variant = await tx.productVariant.create({ data: { productId: product.id, storeId: shop.store.id, combinationKey: value.id, stockQuantity: 20 } });
        await tx.productVariantOptionValue.create({ data: { variantId: variant.id, productOptionId: option.id, optionValueId: value.id } });
        await tx.skuRegistry.create({ data: { storeId: shop.store.id, variantId: variant.id, sku: `AN-${randomUUID().toUpperCase()}` } });
        return variant;
      });
      const first = await f.checkout(buyer, [{ product, quantity: 2 }, { product: { ...product, variantId: otherVariant.id }, quantity: 3 }]);
      const second = await f.checkout(buyer, [{ product, quantity: 1 }]);
      const expensive = await f.product(shop, false, 1000n), third = await f.checkout(buyer, [{ product: expensive }]);
      const unsold = [await f.product(shop), await f.product(shop)];
      for (const checkout of [first, third]) {
        const order = checkout.read.storeOrders[0]!;
        const version = await f.advance(shop.owner, order.id, order.version, "SHIPPED");
        await f.post(`/orders/${order.id}/confirm-receipt`, buyer, { expectedVersion: version, acknowledged: true }).expect(200);
      }
      await historicalFixture(pool!, async client => {
        for (const checkout of [first, second, third]) {
          const orderId = checkout.read.storeOrders[0]!.id;
          await client.query('UPDATE "Payment" SET "paidAt" = $2 WHERE "id" = $1', [checkout.created.paymentId, "2026-03-29T10:00:00.000Z"]);
          await client.query('UPDATE "CheckoutOrder" SET "paidAt" = $2 WHERE "id" = $1', [checkout.created.checkoutId, "2026-03-29T10:00:00.000Z"]);
          await client.query('UPDATE "PaymentAllocation" SET "heldAt" = $2, "releasedAt" = CASE WHEN "status" = \'RELEASED\' THEN $3::timestamptz ELSE NULL END WHERE "storeOrderId" = $1',
            [orderId, "2026-03-29T10:00:00.000Z", "2026-03-29T12:00:00.000Z"]);
          await client.query('UPDATE "StoreOrder" SET "shippedAt" = $2, "completedAt" = $3 WHERE "id" = $1 AND "status" = \'COMPLETED\'',
            [orderId, "2026-03-29T11:00:00.000Z", "2026-03-29T12:00:00.000Z"]);
        }
      });
      await db.product.update({ where: { id: product.id }, data: { priceMinor: 99999n } });
      const settingAdmin = await f.actor("ADMIN");
      await db.platformSetting.update({ where: { key: "commissionRateBps" }, data: { value: 9999, version: { increment: 1 }, updatedByAdminId: settingAdmin.id } });
      const read = async (sort: string, page = 1, pageSize = 20): Promise<SellerAnalyticsProductsDTO> =>
        (await f.get(`/seller/analytics/products?${custom("2026-03-29")}&sort=${sort}&page=${page}&pageSize=${pageSize}`, shop.owner).expect(200)).body.data;
      const result = await read("PAID_ORDERS"), row = result.items.find(item => item.id === product.id)!;
      assert.equal(result.total, 4); assert.equal(row.paidOrders, 2); assert.equal(row.grossPaidUnits, 6);
      assert.equal(row.grossPaidMinor, "600"); assert.equal(row.completedUnits, 5); assert.equal(row.completedAmountMinor, "500");
      assert.equal(row.views, 0); assert.equal(row.cartAdds, 0); assert.equal(row.conversionPercent, null);
      for (const item of unsold) {
        const zero = result.items.find(row => row.id === item.id)!;
        assert.equal(zero.paidOrders, 0); assert.equal(zero.grossPaidMinor, "0"); assert.equal(zero.completedUnits, 0);
      }
      assert.equal((await read("COMPLETED_UNITS")).items[0]!.id, product.id);
      assert.equal((await read("COMPLETED_AMOUNT")).items[0]!.id, expensive.id);
      const pages = [];
      for (let page = 1; page <= 4; page++) {
        const one = await read("PAID_ORDERS", page, 1); assert.equal(one.total, 4); assert.equal(one.items.length, 1);
        pages.push(one.items[0]!.id);
      }
      assert.deepEqual(pages, result.items.map(item => item.id)); assert.equal(new Set(pages).size, 4);
      assert.deepEqual((await read("PAID_ORDERS", 5, 1)).items, []);
      const report = await overview(shop.owner);
      assert.equal(report.topProducts.byCompletedUnits[0]!.id, product.id);
      assert.equal(report.topProducts.byCompletedAmount[0]!.id, expensive.id);
      assert.equal(report.metrics.grossPaidUnits, 7); assert.equal(report.metrics.completedUnits, 6);
      assert.equal(report.metrics.grossPaidMinor, "1600"); assert.equal(report.metrics.completedAmountMinor, "1500");
      assert.equal(report.metrics.earnedPlatformFeeMinor, "75"); assert.equal(report.metrics.releasedSellerMinor, "1425");
      // Inactive variants and publication state exercise the same SKU universe as inventory.
      await db.productVariant.update({ where: { id: product.variantId! }, data: { stockQuantity: 0 } });
      await db.productVariant.update({ where: { id: otherVariant.id }, data: { stockQuantity: 2 } });
      await db.product.update({ where: { id: unsold[0]!.id }, data: { stockQuantity: 0, publicationStatus: "DRAFT" } });
      await db.product.update({ where: { id: unsold[1]!.id }, data: { stockQuantity: 1 } });
      const stock = (await overview(shop.owner, custom("2099-01-01"))).stock;
      assert.equal(stock.out, 2); assert.equal(stock.positiveLow, 2); assert.equal(stock.atRisk, 4);
      assert.equal(stock.items.filter(row => row.productId === product.id).length, 2);
      await db.productVariant.update({ where: { id: otherVariant.id }, data: { isActive: false } });
      const inactive = (await overview(shop.owner)).stock;
      assert.equal(inactive.out, 2); assert.equal(inactive.positiveLow, 1); assert.equal(inactive.atRisk, 3);
      assert.equal(inactive.items.some(row => row.variantId === otherVariant.id), false);
    } finally { await f.retire(); }
  });

  test("ratings ignore hidden reviews and an existing hidden official reply still removes its review from awaiting-reply", async () => {
    const first = await fixture({ stage: "SHIPPED" }), second = await fixture({ stage: "SHIPPED" }), hidden = await fixture({ stage: "SHIPPED" });
    const seller = await actor(first.orders[0]!.userId), admin = await actor(undefined, "ADMIN");
    for (const f of [second, hidden]) await sameSeller(pool!, f, first.orders[0]!);
    for (const f of [first, second, hidden]) await post(`/orders/${f.orders[0]!.orderId}/confirm-receipt`, f.buyer, { expectedVersion: 3, acknowledged: true }).expect(200);
    const reviewIds: string[] = [];
    for (const [index, f] of [first, second, hidden].entries()) {
      const scores = index === 0 ? [5, 4, 3, 2] : index === 1 ? [3, 2, 1, 4] : [1, 1, 1, 1];
      const review = (await post(`/orders/${f.orders[0]!.orderId}/store-review`, f.buyer, { overallRating: scores[0], communicationRating: scores[1], processingSpeedRating: scores[2], serviceRating: scores[3] }).expect(201)).body.data;
      reviewIds.push(review.id);
    }
    const reply = (await post("/seller/review-replies", seller, { storeReviewId: reviewIds[0], content: "Дякуємо за відгук" }).expect(201)).body.data;
    await post(`/admin/review-replies/${reply.id}/hide`, admin, { expectedVersion: 0, reason: "Fixture hidden reply" }).expect(200);
    await post(`/admin/reviews/${reviewIds[2]}/hide`, admin, { type: "STORE_REVIEW", expectedVersion: 0, reason: "Fixture hidden review" }).expect(200);
    await historicalFixture(pool!, async client => {
      for (const [index, id] of reviewIds.entries()) await client.query('UPDATE "StoreReview" SET "createdAt" = $2 WHERE "id" = $1',
        [id, index === 1 ? "2026-03-27T10:00:00.000Z" : "2026-03-29T10:00:00.000Z"]);
    });
    const report = await overview(seller);
    assert.equal(report.ratings.reviewCount, 2); assert.equal(report.ratings.averageOverallRating, 4);
    assert.equal(report.ratings.averageCommunicationRating, 3); assert.equal(report.ratings.averageProcessingSpeedRating, 2);
    assert.equal(report.ratings.averageServiceRating, 3); assert.equal(report.ratings.newReviews, 1); assert.equal(report.ratings.awaitingReply, 1);
    await db.notification.updateMany({ where: { recipientUserId: seller.id }, data: { readAt: new Date() } });
    const future = await overview(seller, custom("2099-01-01"));
    assert.equal(future.ratings.newReviews, 0); assert.equal(future.ratings.awaitingReply, 1); assert.equal(future.ratings.reviewCount, 2);
    assert.deepEqual(future.attention, report.attention);
  });

  test("unread chat follows STORE read cursors, excludes own messages/foreign stores and ignores notification reads or selected period", async () => {
    const own = await fixture(), foreign = await fixture(), seller = await actor(own.orders[0]!.userId), extraBuyer = await actor();
    const create = async (buyer: Actor, storeId: string) => (await post("/conversations", buyer, { storeId }).expect(201)).body.data.id as string;
    const first = await create(own.buyer, own.orders[0]!.storeId), second = await create(extraBuyer, own.orders[0]!.storeId);
    const otherStore = await create(foreign.buyer, foreign.orders[0]!.storeId);
    const send = async (as: Actor, id: string, text: string) => (await post(`/conversations/${id}/messages`, as,
      { text, productId: null, storeOrderId: null, uploadIds: [] }).expect(201)).body.data.id as string;
    const read = (as: Actor, id: string, lastReadMessageId: string) => request(app).put(`/api/v1/conversations/${id}/read`)
      .set("Authorization", as.bearer).set("Origin", process.env.APP_ORIGIN!).send({ lastReadMessageId });
    const outgoing = await send(seller, first, "Власне повідомлення продавця");
    const a = await send(own.buyer, first, "Перше непрочитане"), b = await send(own.buyer, first, "Друге непрочитане");
    await send(extraBuyer, second, "Інша розмова того самого магазину");
    await send(foreign.buyer, otherStore, "Чужий магазин один"); await send(foreign.buyer, otherStore, "Чужий магазин два");
    assert.equal((await overview(seller)).unreadChat, 3);
    await db.notification.updateMany({ where: { recipientUserId: seller.id }, data: { readAt: new Date() } });
    assert.equal((await overview(seller, custom("2099-01-01"))).unreadChat, 3);
    await read(own.buyer, first, outgoing).expect(200);
    assert.equal((await overview(seller)).unreadChat, 3);
    await read(seller, first, a).expect(200);
    assert.equal((await overview(seller)).unreadChat, 2);
    await read(seller, first, b).expect(200);
    assert.equal((await overview(seller)).unreadChat, 1);
    // A stale delivered cursor must never make already-read messages unread again.
    await read(seller, first, a).expect(200);
    assert.equal((await overview(seller)).unreadChat, 1);
  });

  test("created dispute/return cohorts include subsequent resolutions/closures while current action counts span all dates", async () => {
    const base = await fixture({ stage: "SHIPPED", amount: 100n }), seller = await actor(base.orders[0]!.userId), admin = await actor(undefined, "ADMIN");
    const disputeFlows = [base];
    for (const amount of [200n, 300n, 400n, 500n]) {
      const next = await fixture({ stage: "SHIPPED", amount }); await sameSeller(pool!, next, base.orders[0]!); disputeFlows.push(next);
    }
    const disputeIds: string[] = [];
    for (const [index, flow] of disputeFlows.entries()) {
      const opened = (await post(`/orders/${flow.orders[0]!.orderId}/disputes`, flow.buyer,
        { expectedVersion: 3, reason: "NOT_RECEIVED", description: "Незалежний сценарій аналітики спорів" }).expect(201)).body.data;
      disputeIds.push(opened.disputeId);
      if (index === 1 || index === 2) await post(`/admin/disputes/${opened.disputeId}/resolve`, admin,
        { expectedVersion: opened.version, decision: index === 1 ? "STORE" : "BUYER", returnRequired: false,
          decisionReason: "Рішення для історичного cohort" }).expect(200);
      if (index === 3) await post(`/admin/disputes/${opened.disputeId}/take`, admin,
        { expectedVersion: opened.version, reason: "Поточна перевірка давнього спору" }).expect(200);
      await dates(pool!, flow, { paidAt: "2026-03-27T09:00:00.000Z", shippedAt: "2026-03-27T10:00:00.000Z",
        ...(index === 1 ? { releasedAt: "2026-03-30T10:00:00.000Z", completedAt: "2026-03-30T10:00:00.000Z" } : {}),
        ...(index === 2 ? { refundedAt: "2026-03-30T10:00:00.000Z" } : {}) });
    }
    const returnIds: string[] = [];
    for (let index = 0; index < 5; index++) {
      const flow = await fixture({ stage: "SHIPPED", amount: 600n }); await sameSeller(pool!, flow, base.orders[0]!);
      const created = (await post(`/orders/${flow.orders[0]!.orderId}/returns`, flow.buyer,
        { expectedVersion: 3, reason: "WRONG_ITEM", comment: "Незалежний сценарій аналітики повернень" }).expect(201)).body.data;
      returnIds.push(created.returnId);
      if (index === 1 || index === 2) {
        const approved = (await post(`/seller/returns/${created.returnId}/approve`, seller,
          { expectedVersion: created.version, decisionReason: "Погоджено повернення" }).expect(200)).body.data;
        if (index === 2) await post(`/returns/${created.returnId}/ship`, flow.buyer,
          { expectedVersion: approved.version, returnCarrier: "Fixture Carrier", returnTrackingNumber: randomUUID() }).expect(200);
      }
      if (index === 3) await post(`/seller/returns/${created.returnId}/reject`, seller,
        { expectedVersion: created.version, decisionReason: "Відхилений запит лишається у created cohort" }).expect(200);
      if (index === 4) await post(`/returns/${created.returnId}/cancel`, flow.buyer,
        { expectedVersion: created.version, reason: "Покупець скасував давній запит" }).expect(200);
      await dates(pool!, flow, { paidAt: "2026-03-27T09:00:00.000Z", shippedAt: "2026-03-27T10:00:00.000Z" });
    }
    await historicalFixture(pool!, async client => {
      for (const [index, id] of disputeIds.entries()) await client.query('UPDATE "Dispute" SET "createdAt" = $2 WHERE "id" = $1',
        [id, index <= 2 ? "2026-03-29T10:00:00.000Z" : "2026-03-27T10:00:00.000Z"]);
      for (const [index, id] of returnIds.entries()) await client.query('UPDATE "ReturnRequest" SET "createdAt" = $2, "requestedAt" = $2 WHERE "id" = $1',
        [id, [0, 2, 3].includes(index) ? "2026-03-29T10:00:00.000Z" : "2026-03-27T10:00:00.000Z"]);
    });
    const report = await overview(seller), resolved = report.resolutions;
    assert.equal(resolved.disputes, 3); assert.equal(resolved.resolvedForStore, 1); assert.equal(resolved.resolvedForBuyer, 1);
    assert.equal(resolved.open, 1); assert.equal(resolved.underReview, 0);
    assert.equal(resolved.returns, 3); assert.equal(resolved.returnsByStatus.REQUESTED, 1);
    assert.equal(resolved.returnsByStatus.RETURN_SHIPPED, 1); assert.equal(resolved.returnsByStatus.REJECTED, 1);
    assert.equal(resolved.returnsByStatus.APPROVED ?? 0, 0); assert.equal(resolved.returnsByStatus.CANCELLED ?? 0, 0);
    assert.equal(report.metrics.refundedMinor, "0"); assert.equal(report.metrics.releasedSellerMinor, "0");
    assert.equal((await finance(seller, custom("2026-03-30"))).metrics.refundedMinor, "300");
    const currentCount = (pathname: string, status: string) => report.attention.find(item => {
      const url = new URL(item.href, "http://fixture.invalid"); return url.pathname === pathname && url.searchParams.get("status") === status;
    })?.count;
    assert.equal(currentCount("/seller/disputes", "OPEN"), 2); assert.equal(currentCount("/seller/disputes", "UNDER_REVIEW"), 1);
    assert.equal(currentCount("/seller/returns", "REQUESTED"), 1); assert.equal(currentCount("/seller/returns", "APPROVED"), 1);
    assert.equal(currentCount("/seller/returns", "RETURN_SHIPPED"), 1);
    await db.notification.updateMany({ where: { recipientUserId: seller.id }, data: { readAt: new Date() } });
    const future = await overview(seller, custom("2099-01-01"));
    assert.equal(future.resolutions.disputes, 0); assert.equal(future.resolutions.returns, 0);
    assert.deepEqual(future.attention, report.attention);
    const previous = await overview(seller, custom("2026-03-27"));
    assert.equal(previous.resolutions.disputes, 2); assert.equal(previous.resolutions.underReview, 1); assert.equal(previous.resolutions.open, 1);
    assert.equal(previous.resolutions.returns, 2); assert.equal(previous.resolutions.returnsByStatus.APPROVED, 1);
    assert.equal(previous.resolutions.returnsByStatus.CANCELLED, 1);
  });

  test("own corrupt lineage fails closed while an unrelated corrupted store cannot disable a valid seller", async () => {
    const good = await fixture({ amount: 101n }), bad = await fixture({ amount: 203n });
    const seller = await actor(good.orders[0]!.userId), corrupted = await actor(bad.orders[0]!.userId);
    for (const f of [good, bad]) await dates(pool!, f, { paidAt: "2026-03-29T09:00:00.000Z" });
    await historicalFixture(pool!, async client => {
      await client.query('UPDATE "PaymentAllocation" SET "status" = \'DISPUTED\' WHERE "id" = $1', [bad.orders[0]!.allocationId]);
    });
    try {
      for (const path of paths) {
        await get(`${path}?${custom("2026-03-29")}`, seller).expect(200);
        const failed = await get(`${path}?${custom("2026-03-29")}`, corrupted).expect(503);
        assert.equal(failed.headers["cache-control"], "no-store"); assert.equal(failed.body.data, undefined);
      }
      assert.equal((await finance(seller)).metrics.grossPaidMinor, "101");
    } finally {
      await historicalFixture(pool!, async client => {
        await client.query('UPDATE "PaymentAllocation" SET "status" = \'HELD\' WHERE "id" = $1', [bad.orders[0]!.allocationId]);
      });
    }
    assert.equal((await finance(corrupted)).metrics.grossPaidMinor, "203");
  });
});

after(async () => {
  try {
    if (testDatabase) {
      await deactivateFixtureCategories(db, [...categories]);
      await db.authSession.updateMany({ where: { userId: { in: [...users] } }, data: { revokedAt: new Date() } });
      await db.user.updateMany({ where: { id: { in: [...users] } }, data: { status: "BLOCKED", blockedAt: new Date(), blockedReason: "Completed seller analytics fixture" } });
    }
  } finally { await pool?.end(); await db.$disconnect(); }
});
