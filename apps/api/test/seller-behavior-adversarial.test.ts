import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, describe, test } from "node:test";
import request from "supertest";
import type { SellerAnalyticsOverviewDTO, SellerAnalyticsProductsDTO, SellerFinanceDTO } from "@marketplace/shared";
import { poolForTests } from "./helpers/db-fixtures.js";
import { analyticsFixtures, isolatedAnalyticsDatabase, seedAnalyticsEvent, type AnalyticsActor } from "./helpers/analytics-events-fixtures.js";
import { historicalFixture } from "./helpers/seller-analytics-fixtures.js";
import { resolutionFixtures } from "./helpers/resolution-fixtures.js";

const testDatabase = isolatedAnalyticsDatabase();
process.env.DATABASE_URL = testDatabase ?? "postgresql://test:test@127.0.0.1:1/seller_behavior_test";
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "independent-seller-behavior-secret-".repeat(4);
process.env.APP_ORIGIN = "http://localhost:8088";
process.env.COOKIE_SECURE = "false";
process.env.LOG_LEVEL = "silent";
const { createApp } = await import("../src/app.js");
const { db } = await import("../src/db.js");
const { signAccess } = await import("../src/auth/crypto.js");
const app = createApp({ credentialLimit: 1000, mailer: async () => {} }), pool = poolForTests(), f = analyticsFixtures(db, signAccess);
const custom = (from: string, to = from) => `period=CUSTOM&from=${from}&to=${to}`;
function get(path: string, as: AnalyticsActor) { return request(app).get(`/api/v1${path}`).set("Authorization", as.bearer); }
async function overview(as: AnalyticsActor, range = custom("2026-03-29")): Promise<SellerAnalyticsOverviewDTO> {
  const result = await get(`/seller/analytics/overview?${range}`, as).expect(200);
  assert.equal(result.headers["cache-control"], "no-store"); return result.body.data;
}
async function products(as: AnalyticsActor, query = custom("2026-03-29")): Promise<SellerAnalyticsProductsDTO> {
  const result = await get(`/seller/analytics/products?${query}`, as).expect(200);
  assert.equal(result.headers["cache-control"], "no-store"); return result.body.data;
}
async function finance(as: AnalyticsActor, query = custom("2026-03-29")): Promise<SellerFinanceDTO> {
  return (await get(`/seller/finance?${query}`, as).expect(200)).body.data;
}
function keys(value: unknown): string[] {
  return value === null || typeof value !== "object" ? [] : Object.entries(value).flatMap(([key, nested]) => [key, ...keys(nested)]);
}
function counts(value: { storeViews: number; productViews: number; cartAdds: number; checkoutStarts: number }) {
  return { storeViews: value.storeViews, productViews: value.productViews, cartAdds: value.cartAdds, checkoutStarts: value.checkoutStarts };
}
function near(actual: number | null, expected: number) { assert.ok(actual !== null); assert.ok(Math.abs(actual - expected) < 1e-10, `${actual} != ${expected}`); }

describe("seller behavior independent HTTP aggregation and financial invariance", { skip: !testDatabase, concurrency: false }, () => {
  test("known events count accepted records across buckets, variants collapse, paid orders are distinct and finance remains exact", async () => {
    const flow = resolutionFixtures(db, app, signAccess, testDatabase!); await flow.setup();
    try {
      const shop = await flow.shop(), buyer = await flow.actor(), variant = await flow.product(shop, true, 100n);
      const secondVariant = await db.$transaction(async tx => {
        const option = await tx.productOption.findFirstOrThrow({ where: { productId: variant.id } });
        const value = await tx.productOptionValue.create({ data: { productOptionId: option.id, label: "Second", value: "second", position: 1 } });
        const row = await tx.productVariant.create({ data: { productId: variant.id, storeId: shop.store.id, combinationKey: value.id, stockQuantity: 20,
          optionValues: { create: { productOptionId: option.id, optionValueId: value.id } } } });
        await tx.skuRegistry.create({ data: { storeId: shop.store.id, variantId: row.id, sku: `BEHAVIOR-${row.id.toUpperCase()}` } });
        return row;
      });
      const paidNoViews = await flow.product(shop, false, 100n), viewedUnsold = await flow.product(shop, false, 100n);
      const unsold = [await flow.product(shop), await flow.product(shop)];
      const first = await flow.checkout(buyer, [{ product: variant, quantity: 2 }, { product: { ...variant, variantId: secondVariant.id }, quantity: 3 }]);
      const second = await flow.checkout(buyer, [{ product: variant }]);
      const third = await flow.checkout(buyer, [{ product: paidNoViews, quantity: 3 }]);
      const order = first.read.storeOrders[0]!;
      const shipped = await flow.advance(shop.owner, order.id, order.version, "SHIPPED");
      await flow.post(`/orders/${order.id}/confirm-receipt`, buyer, { expectedVersion: shipped, acknowledged: true }).expect(200);
      // Business lifecycle is real. Only dates are moved, scoped to these exact fresh IDs.
      await historicalFixture(pool!, async client => {
        for (const checkout of [first, second, third]) {
          await client.query('UPDATE "Payment" SET "paidAt" = $2 WHERE id = $1', [checkout.created.paymentId, "2026-03-29T10:00:00.000Z"]);
          await client.query('UPDATE "CheckoutOrder" SET "paidAt" = $2 WHERE id = $1', [checkout.created.checkoutId, "2026-03-29T10:00:00.000Z"]);
          await client.query(`UPDATE "PaymentAllocation" SET "heldAt" = $2,
            "releasedAt" = CASE WHEN status = 'RELEASED' THEN $3::timestamptz ELSE NULL END WHERE "storeOrderId" = $1`,
            [checkout.read.storeOrders[0]!.id, "2026-03-29T10:00:00.000Z", "2026-03-30T10:00:00.000Z"]);
        }
        await client.query('UPDATE "StoreOrder" SET "shippedAt" = $2, "completedAt" = $3 WHERE id = $1',
          [order.id, "2026-03-29T12:00:00.000Z", "2026-03-30T10:00:00.000Z"]);
      });
      const beforeFinance = await finance(shop.owner), beforeBusiness = await Promise.all([first, second, third].map(row => flow.businessState(row.created.checkoutId)));
      const session = randomUUID();
      await seedAnalyticsEvent(pool!, { storeId: shop.store.id, productId: variant.id, variantId: secondVariant.id,
        sessionId: session, type: "PRODUCT_VIEW", at: "2026-03-29T10:00:00.000Z" });
      // Same session in three accepted half-hour buckets is three events for a daily report.
      for (const at of ["2026-03-29T10:00:00.000Z", "2026-03-29T10:30:00.000Z", "2026-03-29T11:00:00.000Z"])
        await seedAnalyticsEvent(pool!, { storeId: shop.store.id, productId: viewedUnsold.id, sessionId: session, type: "PRODUCT_VIEW", at });
      for (let index = 0; index < 4; index++) await seedAnalyticsEvent(pool!, { storeId: shop.store.id, productId: variant.id,
        variantId: index % 2 ? variant.variantId! : secondVariant.id, type: "ADD_TO_CART", at: "2026-03-29T10:15:00.000Z",
        metadata: { operationId: randomUUID(), cartItemId: randomUUID(), quantity: 7 } });
      await seedAnalyticsEvent(pool!, { storeId: shop.store.id, productId: viewedUnsold.id, type: "ADD_TO_CART", at: "2026-03-29T10:15:00.000Z",
        metadata: { operationId: randomUUID(), cartItemId: randomUUID(), quantity: 9 } });
      for (const type of ["STORE_VIEW", "STORE_VIEW", "CHECKOUT_STARTED", "CHECKOUT_STARTED"] as const)
        await seedAnalyticsEvent(pool!, { storeId: shop.store.id, type, at: "2026-03-29T11:15:00.000Z" });
      // Real public traffic has no authority over any payment, inventory or financial read model.
      await request(app).post("/api/v1/analytics/views").set("Origin", process.env.APP_ORIGIN!)
        .send({ eventType: "PRODUCT_VIEW", productId: variant.id }).expect(200);
      const afterFinance = await finance(shop.owner);
      assert.deepEqual(afterFinance.metrics, beforeFinance.metrics); assert.deepEqual(afterFinance.balances, beforeFinance.balances);
      assert.deepEqual(afterFinance.series, beforeFinance.series);
      assert.deepEqual(await Promise.all([first, second, third].map(row => flow.businessState(row.created.checkoutId))), beforeBusiness);
      const report = await overview(shop.owner), rows = await products(shop.owner);
      assert.deepEqual(counts(report.behavior), { storeViews: 2, productViews: 4, cartAdds: 5, checkoutStarts: 2 });
      assert.equal(report.behavior.paidOrders, 3); assert.equal(report.behavior.completedPaidOrders, 1);
      assert.equal(report.behavior.conversionPercent, 75); assert.equal(report.behavior.viewToCartPercent, 125);
      assert.equal(report.behavior.cartToPaidPercent, 60); near(report.behavior.paidToCompletedPercent, 100 / 3);
      assert.equal(report.metrics.paidOrders, 3); assert.equal(report.metrics.grossPaidUnits, 9); assert.equal(report.metrics.grossPaidMinor, "900");
      assert.equal(report.metrics.completedUnits, 0); // Completed next day, but still in today's paid cohort.
      assert.equal((await overview(shop.owner, custom("2026-03-30"))).metrics.completedUnits, 5);
      assert.equal(rows.total, 5);
      const byId = new Map(rows.items.map(row => [row.id, row]));
      const v = byId.get(variant.id)!;
      assert.equal(v.views, 1); assert.equal(v.cartAdds, 4); assert.equal(v.paidOrders, 2);
      assert.equal(v.grossPaidUnits, 6); assert.equal(v.grossPaidMinor, "600"); assert.equal(v.conversionPercent, 200);
      assert.equal(byId.get(paidNoViews.id)!.paidOrders, 1); assert.equal(byId.get(paidNoViews.id)!.views, 0);
      assert.equal(byId.get(paidNoViews.id)!.conversionPercent, null);
      assert.equal(byId.get(viewedUnsold.id)!.conversionPercent, 0); assert.equal(byId.get(viewedUnsold.id)!.cartAdds, 1);
      for (const product of unsold) {
        const row = byId.get(product.id)!;
        assert.equal(row.views, 0); assert.equal(row.cartAdds, 0); assert.equal(row.paidOrders, 0); assert.equal(row.conversionPercent, null);
      }
      const nulls = [paidNoViews.id, ...unsold.map(row => row.id)].sort();
      const expectations = { VIEWS: [viewedUnsold.id, variant.id, ...nulls], CART_ADDS: [variant.id, viewedUnsold.id, ...nulls],
        CONVERSION: [variant.id, viewedUnsold.id, ...nulls] };
      for (const [sort, expected] of Object.entries(expectations)) {
        const result = await products(shop.owner, `${custom("2026-03-29")}&sort=${sort}`);
        assert.deepEqual(result.items.map(row => row.id), expected);
        const pages: string[] = [];
        for (let page = 1; page <= 5; page++) {
          const single = await products(shop.owner, `${custom("2026-03-29")}&sort=${sort}&pageSize=1&page=${page}`);
          assert.equal(single.total, 5); assert.equal(single.items.length, 1); pages.push(single.items[0]!.id);
        }
        assert.deepEqual(pages, expected);
      }
      assert.deepEqual(counts(report.behavior.series[0]!), counts(report.behavior));
      for (const key of ["userId", "sessionId", "metadata", "deduplicationKey", "email", "ip", "refreshTokenHash"])
        assert.equal(keys([report, rows]).includes(key), false, `Private event data leaked: ${key}`);
    } finally { await flow.retire(); }
  });

  test("store scope cannot be overridden and another seller's activity does not affect own zeros or ratios", async () => {
    const first = await f.shop(), second = await f.shop(), product = await f.product(first), otherProduct = await f.product(second);
    await seedAnalyticsEvent(pool!, { storeId: first.store.id, productId: product.id, type: "PRODUCT_VIEW", at: "2026-03-29T10:00:00.000Z" });
    for (let index = 0; index < 4; index++) await seedAnalyticsEvent(pool!, { storeId: second.store.id, productId: otherProduct.id,
      type: "ADD_TO_CART", at: "2026-03-29T10:00:00.000Z", metadata: { quantity: 10 } });
    const own = await overview(first.owner), foreign = await overview(second.owner);
    assert.deepEqual(counts(own.behavior), { storeViews: 0, productViews: 1, cartAdds: 0, checkoutStarts: 0 });
    assert.equal(own.behavior.conversionPercent, 0); assert.equal(own.behavior.viewToCartPercent, 0);
    assert.equal(own.behavior.cartToPaidPercent, null); assert.equal(own.behavior.paidToCompletedPercent, null);
    assert.deepEqual(counts(foreign.behavior), { storeViews: 0, productViews: 0, cartAdds: 4, checkoutStarts: 0 });
    assert.equal(foreign.behavior.conversionPercent, null); assert.equal(foreign.behavior.viewToCartPercent, null);
    assert.equal(foreign.behavior.cartToPaidPercent, 0);
    assert.deepEqual((await products(first.owner)).items.map(row => row.id), [product.id]);
    for (const path of ["/seller/analytics/overview", "/seller/analytics/products"]) {
      for (const query of [`storeId=${second.store.id}`, `userId=${second.owner.id}`, "sessionId=" + randomUUID()]) {
        const rejected = await get(`${path}?${query}`, first.owner).expect(400); assert.equal(rejected.headers["cache-control"], "no-store");
      }
      const denied = await request(app).get(`/api/v1${path}`).expect(401); assert.equal(denied.headers["cache-control"], "no-store");
    }
    await db.user.update({ where: { id: first.owner.id }, data: { role: "ADMIN", status: "BLOCKED", blockedAt: new Date(), blockedReason: "Fixture" } });
    assert.deepEqual(counts((await overview(first.owner)).behavior), counts(own.behavior));
    assert.deepEqual((await products(first.owner)).items.map(row => row.id), [product.id]);
  });

  test("daily event boundaries use Kyiv's 23/25-hour days and the same clipped calendar as finance", async () => {
    for (const spec of [
      { day: "2026-03-29", start: "2026-03-28T22:00:00.000Z", end: "2026-03-29T21:00:00.000Z", hours: 23,
        repeated: ["2026-03-29T00:30:00.000Z", "2026-03-29T01:30:00.000Z"] },
      { day: "2026-10-25", start: "2026-10-24T21:00:00.000Z", end: "2026-10-25T22:00:00.000Z", hours: 25,
        repeated: ["2026-10-25T00:30:00.000Z", "2026-10-25T01:30:00.000Z"] },
    ]) {
      const shop = await f.shop(), product = await f.product(shop), sessionId = randomUUID();
      for (const at of [new Date(Date.parse(spec.start) - 1).toISOString(), spec.start,
        ...spec.repeated, new Date(Date.parse(spec.end) - 1).toISOString(), spec.end])
        await seedAnalyticsEvent(pool!, { storeId: shop.store.id, productId: product.id, sessionId, type: "PRODUCT_VIEW", at });
      const report = await overview(shop.owner, custom(spec.day));
      assert.equal(report.range.fromInclusive, spec.start); assert.equal(report.range.toExclusive, spec.end);
      assert.equal((Date.parse(spec.end) - Date.parse(spec.start)) / 3_600_000, spec.hours);
      assert.equal(report.behavior.productViews, 4); assert.equal(report.behavior.series.length, 1);
      assert.deepEqual(report.behavior.series.map(({ date, fromInclusive, toExclusive }) => ({ date, fromInclusive, toExclusive })),
        report.series.map(({ date, fromInclusive, toExclusive }) => ({ date, fromInclusive, toExclusive })));
      assert.equal(report.behavior.series[0]!.productViews, 4);
      assert.equal((await products(shop.owner, custom(spec.day))).items[0]!.views, 4);
    }
  });

  test("monthly buckets clip first/last days, include zero months and neither omit nor double-count boundary events", async () => {
    const shop = await f.shop(), product = await f.product(shop), range = custom("2024-01-15", "2025-02-10");
    const instants = ["2024-01-14T21:59:59.999Z", "2024-01-14T22:00:00.000Z", "2024-01-31T21:59:59.999Z",
      "2024-01-31T22:00:00.000Z", "2024-02-29T21:59:59.999Z", "2024-02-29T22:00:00.000Z",
      "2025-02-10T21:59:59.999Z", "2025-02-10T22:00:00.000Z"];
    for (const at of instants) await seedAnalyticsEvent(pool!, { storeId: shop.store.id, productId: product.id, type: "PRODUCT_VIEW", at });
    const report = await overview(shop.owner, range), series = report.behavior.series;
    assert.equal(report.range.granularity, "MONTH"); assert.equal(series.length, 14); assert.equal(report.behavior.productViews, 6);
    assert.equal(series[0]!.date, "2024-01-15"); assert.equal(series[0]!.fromInclusive, "2024-01-14T22:00:00.000Z");
    assert.equal(series.at(-1)!.toExclusive, "2025-02-10T22:00:00.000Z");
    assert.deepEqual(series.map(row => row.productViews), [2, 2, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]);
    assert.equal(series.reduce((sum, row) => sum + row.productViews, 0), report.behavior.productViews);
    for (let index = 1; index < series.length; index++) assert.equal(series[index - 1]!.toExclusive, series[index]!.fromInclusive);
    assert.deepEqual(series.map(({ date, fromInclusive, toExclusive }) => ({ date, fromInclusive, toExclusive })),
      report.series.map(({ date, fromInclusive, toExclusive }) => ({ date, fromInclusive, toExclusive })));
    assert.equal((await products(shop.owner, range)).items[0]!.views, 6);
  });

  test("coverage is installation metadata even with no events, immutable, and marks incomplete history without inventing views", async () => {
    const shop = await f.shop(), product = await f.product(shop);
    const marker = await db.analyticsCollectionState.findUniqueOrThrow({ where: { id: 1 } });
    const past = await overview(shop.owner, custom("2000-01-01")), future = await overview(shop.owner, custom("2099-01-01"));
    for (const report of [past, future]) {
      assert.equal(report.behavior.collectionStartedAt, marker.startedAt.toISOString());
      assert.equal(report.behavior.partialPeriod, Date.parse(report.range.fromInclusive) < marker.startedAt.getTime());
      assert.deepEqual(counts(report.behavior), { storeViews: 0, productViews: 0, cartAdds: 0, checkoutStarts: 0 });
      for (const key of ["conversionPercent", "viewToCartPercent", "cartToPaidPercent", "paidToCompletedPercent"] as const)
        assert.equal(report.behavior[key], null);
    }
    assert.equal(past.behavior.partialPeriod, true); assert.equal(future.behavior.partialPeriod, false);
    const report = await products(shop.owner, custom("2000-01-01"));
    assert.equal(report.collectionStartedAt, marker.startedAt.toISOString()); assert.equal(report.partialPeriod, true);
    assert.equal(report.items[0]!.id, product.id); assert.equal(report.items[0]!.views, 0); assert.equal(report.items[0]!.conversionPercent, null);
    await assert.rejects(pool!.query('UPDATE "AnalyticsCollectionState" SET "startedAt" = $1 WHERE id = 1', ["2000-01-01T00:00:00Z"]));
    await assert.rejects(pool!.query('DELETE FROM "AnalyticsCollectionState" WHERE id = 1'));
    assert.deepEqual(await db.analyticsCollectionState.findUniqueOrThrow({ where: { id: 1 } }), marker);
  });
});

after(async () => {
  try { if (testDatabase) await f.cleanup(); }
  finally { await pool?.end(); await db.$disconnect(); }
});
