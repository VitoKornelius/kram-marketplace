import assert from "node:assert/strict";
import test from "node:test";
import type { Snapshot } from "../src/seller-analytics/context.js";
import { productsInput } from "../src/seller-analytics/validation.js";

// Reader mapping tests use a fake transaction and cannot connect to any database.
process.env.DATABASE_URL = "postgresql://test:test@127.0.0.1:1/seller_behavior_test";
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "seller-behavior-unit-fixture-only-secret-".repeat(4);
const { readBehavior, readCollectionCoverage } = await import("../src/seller-analytics/behavior.js");

const first = { date: "2024-03-15", fromInclusive: "2024-03-14T22:00:00.000Z", toExclusive: "2024-03-31T21:00:00.000Z" };
const second = { date: "2024-04-01", fromInclusive: first.toExclusive, toExclusive: "2024-04-02T21:00:00.000Z" };
function snapshot(...results: unknown[]): Snapshot {
  return { tx: { $queryRaw: async () => {
    assert.ok(results.length, "Unexpected extra query");
    return results.shift();
  } }, store: { id: "00000000-0000-0000-0000-000000000001" },
  range: { from: first.date, to: "2024-04-02", fromInclusive: first.fromInclusive, toExclusive: second.toExclusive, granularity: "MONTH" },
  } as unknown as Snapshot;
}

test("collection coverage uses the deployment marker with a strict start boundary", async () => {
  for (const [startedAt, partialPeriod] of [[first.fromInclusive, false], ["2024-03-14T22:00:00.001Z", true], ["2024-03-14T21:59:59.999Z", false]] as const) {
    assert.deepEqual(await readCollectionCoverage(snapshot([{ startedAt: new Date(startedAt) }])), { collectionStartedAt: startedAt, partialPeriod });
  }
  for (const rows of [[], [{ startedAt: new Date(NaN) }]]) {
    await assert.rejects(readCollectionCoverage(snapshot(rows)), { status: 503, code: "ANALYTICS_COLLECTION_UNAVAILABLE" });
  }
});

test("behavior preserves clipped DST calendar, zero-fills missing buckets, and retains ratios over 100 percent", async () => {
  const result = await readBehavior(snapshot([{ startedAt: new Date(first.fromInclusive) }], [
    { date: first.date, storeViews: 7n, productViews: 2n, cartAdds: 4n, checkoutStarts: 3n },
  ]), 3, 1, [first, second]);
  assert.equal(result.conversionPercent, 150);
  assert.equal(result.viewToCartPercent, 200);
  assert.equal(result.cartToPaidPercent, 75);
  assert.ok(Math.abs(result.paidToCompletedPercent! - 100 / 3) < 1e-12);
  assert.equal(result.completedPaidOrders, 1);
  assert.deepEqual(result.series, [
    { ...first, storeViews: 7, productViews: 2, cartAdds: 4, checkoutStarts: 3 },
    { ...second, storeViews: 0, productViews: 0, cartAdds: 0, checkoutStarts: 0 },
  ]);
});

test("empty activity has defined counts but undefined zero-denominator ratios", async () => {
  const result = await readBehavior(snapshot([{ startedAt: new Date(first.fromInclusive) }], []), 0, 0, [first]);
  for (const name of ["storeViews", "productViews", "cartAdds", "checkoutStarts", "paidOrders", "completedPaidOrders"] as const) assert.equal(result[name], 0);
  for (const name of ["conversionPercent", "viewToCartPercent", "cartToPaidPercent", "paidToCompletedPercent"] as const) assert.equal(result[name], null);
  assert.equal(result.available, true);
});

test("behavior totals reject precision overflow even when each bucket is individually safe", async () => {
  await assert.rejects(readBehavior(snapshot([{ startedAt: new Date(first.fromInclusive) }], [
    { date: first.date, storeViews: BigInt(Number.MAX_SAFE_INTEGER), productViews: 0n, cartAdds: 0n, checkoutStarts: 0n },
    { date: second.date, storeViews: 1n, productViews: 0n, cartAdds: 0n, checkoutStarts: 0n },
  ]), 0, 0, [first, second]), { status: 503, code: "FINANCE_DATA_INCONSISTENT" });
});

test("all behavior product sorts are accepted while unsupported sort and caller scope remain forbidden", () => {
  for (const sort of ["VIEWS", "CART_ADDS", "CONVERSION"] as const) assert.equal(productsInput.parse({ sort }).sort, sort);
  for (const value of [{ sort: "CONVERSION_ASC" }, { sort: "VIEWS", storeId: "other-store" }]) assert.throws(() => productsInput.parse(value));
});
