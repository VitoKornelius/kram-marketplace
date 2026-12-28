import type { SellerAnalyticsSeriesPoint, SellerBehaviorMetrics, SellerBehaviorSeriesPoint } from "@marketplace/shared";
import { Prisma } from "../generated/prisma/client.js";
import { ApiError } from "../errors.js";
import { safeCount } from "../admin-operations/finance.js";
import { within, type Snapshot } from "./context.js";

export async function readCollectionCoverage({ tx, range }: Snapshot) {
  const [row] = await tx.$queryRaw<{ startedAt: Date }[]>(Prisma.sql`
    SELECT "startedAt" FROM "AnalyticsCollectionState" WHERE id = 1`);
  if (!row || !(row.startedAt instanceof Date) || !Number.isFinite(row.startedAt.getTime())) {
    throw new ApiError(503, "ANALYTICS_COLLECTION_UNAVAILABLE", "Інформація про початок збору аналітики недоступна.");
  }
  return { collectionStartedAt: row.startedAt.toISOString(), partialPeriod: Date.parse(range.fromInclusive) < row.startedAt.getTime() };
}

/** Activity ratios intentionally retain values above 100%; zero denominator has no defined ratio. */
export const activityPercent = (numerator: number, denominator: number): number | null => denominator ? numerator / denominator * 100 : null;

export async function readBehavior(s: Snapshot, paidOrders: number, completedPaidOrders: number,
  calendar: Pick<SellerAnalyticsSeriesPoint, "date" | "fromInclusive" | "toExclusive">[]): Promise<SellerBehaviorMetrics> {
  const { tx, store, range } = s;
  const coverage = await readCollectionCoverage(s);
  const unit = range.granularity === "DAY" ? "day" : "month";
  type Counts = { storeViews: bigint; productViews: bigint; cartAdds: bigint; checkoutStarts: bigint };
  const rows = await tx.$queryRaw<({ date: string } & Counts)[]>(Prisma.sql`
    SELECT greatest(date_trunc(${unit}, e."occurredAt" AT TIME ZONE 'Europe/Kyiv')::date, ${range.from}::date)::text AS date,
      count(*) FILTER (WHERE e."eventType" = 'STORE_VIEW') AS "storeViews",
      count(*) FILTER (WHERE e."eventType" = 'PRODUCT_VIEW') AS "productViews",
      count(*) FILTER (WHERE e."eventType" = 'ADD_TO_CART') AS "cartAdds",
      count(*) FILTER (WHERE e."eventType" = 'CHECKOUT_STARTED') AS "checkoutStarts"
    FROM "AnalyticsEvent" e WHERE e."storeId" = ${store.id}::uuid AND ${within(Prisma.sql`e."occurredAt"`, range)} GROUP BY 1`);
  const zero = { storeViews: 0n, productViews: 0n, cartAdds: 0n, checkoutStarts: 0n };
  const totals = { ...zero };
  const counts = (row: Counts) => ({ storeViews: safeCount(row.storeViews), productViews: safeCount(row.productViews),
    cartAdds: safeCount(row.cartAdds), checkoutStarts: safeCount(row.checkoutStarts) });
  const byDate = new Map(rows.map(row => {
    totals.storeViews += row.storeViews; totals.productViews += row.productViews;
    totals.cartAdds += row.cartAdds; totals.checkoutStarts += row.checkoutStarts;
    return [row.date, counts(row)];
  }));
  // Reuse the financial calendar verbatim, including clipped monthly edges and DST boundaries.
  const series: SellerBehaviorSeriesPoint[] = calendar.map(({ date, fromInclusive, toExclusive }) => ({
    date, fromInclusive, toExclusive, ...(byDate.get(date) ?? counts(zero)),
  }));
  const events = counts(totals);
  return { available: true, ...coverage, ...events, paidOrders, completedPaidOrders,
    conversionPercent: activityPercent(paidOrders, events.productViews),
    viewToCartPercent: activityPercent(events.cartAdds, events.productViews),
    cartToPaidPercent: activityPercent(paidOrders, events.cartAdds),
    paidToCompletedPercent: activityPercent(completedPaidOrders, paidOrders), series };
}
