import type { SellerAnalyticsPeriodInput, SellerAnalyticsRange, SellerAnalyticsStore } from "@marketplace/shared";
import { Prisma } from "../generated/prisma/client.js";
import { db } from "../db.js";
import { ApiError } from "../errors.js";
import { identity, dbNow, type IdentityContext, type Tx } from "../checkout/locks.js";
import { assertSellerFinanceLineage } from "./lineage.js";

export type Snapshot = { tx: Tx; store: SellerAnalyticsStore; range: SellerAnalyticsRange; asOf: string; threshold: number };
export async function readRange(tx: Tx, input: SellerAnalyticsPeriodInput, now: Date): Promise<SellerAnalyticsRange> {
  const [row] = await tx.$queryRaw<{ from: string; to: string; start: Date; end: Date; days: number }[]>(Prisma.sql`
    WITH today AS (SELECT (${now}::timestamptz AT TIME ZONE 'Europe/Kyiv')::date AS d), dates AS (
      SELECT CASE ${input.period} WHEN 'CUSTOM' THEN ${input.from ?? null}::date WHEN 'TODAY' THEN d
        WHEN 'LAST_7_DAYS' THEN d - 6 WHEN 'THIS_MONTH' THEN date_trunc('month', d)::date ELSE d - 29 END AS f,
        CASE WHEN ${input.period} = 'CUSTOM' THEN ${input.to ?? null}::date ELSE d END AS t FROM today)
    SELECT f::text AS "from", t::text AS "to", f::timestamp AT TIME ZONE 'Europe/Kyiv' AS start,
      (t + 1)::timestamp AT TIME ZONE 'Europe/Kyiv' AS "end", t - f + 1 AS days FROM dates`);
  if (!row) throw new ApiError(503, "ANALYTICS_UNAVAILABLE", "Аналітика тимчасово недоступна.");
  return { period: input.period, from: row.from, to: row.to, fromInclusive: row.start.toISOString(), toExclusive: row.end.toISOString(),
    timezone: "Europe/Kyiv", granularity: row.days <= 366 ? "DAY" : "MONTH" };
}
export function snapshot<T>(context: IdentityContext, input: SellerAnalyticsPeriodInput, read: (snapshot: Snapshot) => Promise<T>): Promise<T> {
  return db.$transaction(async tx => {
    await tx.$executeRaw`SET TRANSACTION READ ONLY`;
    await identity(tx, context, false);
    const own = await tx.store.findUnique({ where: { ownerId: context.actorId }, select: { id: true, name: true, slug: true, status: true, lowStockThreshold: true } });
    if (!own) throw new ApiError(404, "STORE_NOT_FOUND", "Створіть магазин, щоб переглядати його аналітику.");
    const { lowStockThreshold: threshold, ...store } = own;
    const now = await dbNow(tx), range = await readRange(tx, input, now);
    await assertSellerFinanceLineage(tx, store.id);
    return read({ tx, store, range, asOf: now.toISOString(), threshold });
  }, { isolationLevel: "RepeatableRead", maxWait: 2000, timeout: 20000 });
}
export const within = (column: Prisma.Sql, range: SellerAnalyticsRange) => Prisma.sql`${column} >= ${range.fromInclusive}::timestamptz AND ${column} < ${range.toExclusive}::timestamptz`;
export const base = ({ asOf, store, range }: Snapshot) => ({ asOf, store, range, currency: "UAH" as const });
