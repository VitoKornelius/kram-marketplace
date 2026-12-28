import type { PaymentAllocationStatus, SellerBalances, SellerFinancialMetrics, SellerAnalyticsSeriesPoint,
  SellerFinanceTransactionsInput, SellerFinanceTransaction } from "@marketplace/shared";
import { Prisma } from "../generated/prisma/client.js";
import { safeCount } from "../admin-operations/finance.js";
import { within, type Snapshot } from "./context.js";

export const allocationStatuses: PaymentAllocationStatus[] = ["HELD", "DISPUTED", "RELEASED", "REFUNDED", "PAID_OUT"];
export async function readBalances({ tx, store }: Snapshot): Promise<SellerBalances> {
  const rows = await tx.$queryRaw<{ status: PaymentAllocationStatus; count: bigint; gross: string; fee: string; seller: string }[]>(Prisma.sql`
    SELECT status, count(*) AS count, sum("grossAmountMinor"::numeric)::text AS gross,
      sum("platformFeeMinor"::numeric)::text AS fee, sum("sellerAmountMinor"::numeric)::text AS seller
    FROM "PaymentAllocation" WHERE "storeId" = ${store.id}::uuid GROUP BY status`);
  const result = Object.fromEntries(allocationStatuses.map(status => [status, { count: 0, grossMinor: "0", feeSnapshotMinor: "0", sellerSnapshotMinor: "0" }])) as SellerBalances;
  for (const row of rows) result[row.status] = { count: safeCount(row.count), grossMinor: row.gross, feeSnapshotMinor: row.fee, sellerSnapshotMinor: row.seller };
  return result;
}
export async function readMetrics({ tx, store, range }: Snapshot): Promise<SellerFinancialMetrics> {
  const paid = within(Prisma.sql`p."paidAt"`, range), refunded = within(Prisma.sql`a."refundedAt"`, range), released = within(Prisma.sql`a."releasedAt"`, range);
  const [row] = await tx.$queryRaw<{ paid: bigint; gross: string; refunded: string; seller: string; fee: string }[]>(Prisma.sql`
    SELECT count(*) FILTER (WHERE ${paid}) AS paid,
      COALESCE(sum(a."grossAmountMinor"::numeric) FILTER (WHERE ${paid}),0)::text AS gross,
      COALESCE(sum(a."grossAmountMinor"::numeric) FILTER (WHERE a.status = 'REFUNDED' AND ${refunded}),0)::text AS refunded,
      COALESCE(sum(a."sellerAmountMinor"::numeric) FILTER (WHERE a.status IN ('RELEASED','PAID_OUT') AND ${released}),0)::text AS seller,
      COALESCE(sum(a."platformFeeMinor"::numeric) FILTER (WHERE a.status IN ('RELEASED','PAID_OUT') AND ${released}),0)::text AS fee
    FROM "PaymentAllocation" a JOIN "Payment" p ON p.id = a."paymentId" WHERE a."storeId" = ${store.id}::uuid`);
  const [units] = await tx.$queryRaw<{ paid: string; completed: string; amount: string }[]>(Prisma.sql`
    SELECT COALESCE(sum(i.quantity::numeric) FILTER (WHERE ${paid}),0)::text AS paid,
      COALESCE(sum(i.quantity::numeric) FILTER (WHERE o.status = 'COMPLETED' AND ${within(Prisma.sql`o."completedAt"`, range)}),0)::text AS completed,
      COALESCE(sum(i."lineTotalMinor"::numeric) FILTER (WHERE o.status = 'COMPLETED' AND ${within(Prisma.sql`o."completedAt"`, range)}),0)::text AS amount
    FROM "StoreOrder" o JOIN "OrderItem" i ON i."storeOrderId" = o.id
    JOIN "PaymentAllocation" a ON a."storeOrderId" = o.id JOIN "Payment" p ON p.id = a."paymentId" WHERE o."storeId" = ${store.id}::uuid`);
  return { paidOrders: safeCount(row!.paid), grossPaidMinor: row!.gross, grossPaidUnits: safeCount(units!.paid), refundedMinor: row!.refunded,
    netSalesMinor: (BigInt(row!.gross) - BigInt(row!.refunded)).toString(), releasedSellerMinor: row!.seller, earnedPlatformFeeMinor: row!.fee,
    completedUnits: safeCount(units!.completed), completedAmountMinor: units!.amount };
}
export async function readSeries({ tx, store, range }: Snapshot): Promise<SellerAnalyticsSeriesPoint[]> {
  const unit = range.granularity === "DAY" ? "day" : "month";
  // Aggregate each source once, then join the bounded calendar. UTC boundaries are derived independently from local dates.
  const rows = await tx.$queryRaw<{ date: string; start: Date; end: Date; paid: bigint; gross: string; refund: string; paidUnits: string; completedUnits: string }[]>(Prisma.sql`
    WITH buckets AS (
      SELECT greatest(d::date, ${range.from}::date) AS f,
        least((d + ${`1 ${unit}`}::interval)::date, ${range.to}::date + 1) AS t, d::date AS key
      FROM generate_series(date_trunc(${unit}, ${range.from}::timestamp), ${range.to}::timestamp, ${`1 ${unit}`}::interval) d),
    paid AS (
      SELECT date_trunc(${unit}, p."paidAt" AT TIME ZONE 'Europe/Kyiv')::date AS key, count(*) AS count,
        sum(a."grossAmountMinor"::numeric) AS gross FROM "PaymentAllocation" a JOIN "Payment" p ON p.id = a."paymentId"
      WHERE a."storeId" = ${store.id}::uuid AND ${within(Prisma.sql`p."paidAt"`, range)} GROUP BY 1),
    refunds AS (
      SELECT date_trunc(${unit}, a."refundedAt" AT TIME ZONE 'Europe/Kyiv')::date AS key, sum(a."grossAmountMinor"::numeric) AS amount
      FROM "PaymentAllocation" a WHERE a."storeId" = ${store.id}::uuid AND a.status = 'REFUNDED' AND ${within(Prisma.sql`a."refundedAt"`, range)} GROUP BY 1),
    paid_units AS (
      SELECT date_trunc(${unit}, p."paidAt" AT TIME ZONE 'Europe/Kyiv')::date AS key, sum(i.quantity::numeric) AS units
      FROM "StoreOrder" o JOIN "OrderItem" i ON i."storeOrderId" = o.id JOIN "PaymentAllocation" a ON a."storeOrderId" = o.id
      JOIN "Payment" p ON p.id = a."paymentId" WHERE o."storeId" = ${store.id}::uuid AND ${within(Prisma.sql`p."paidAt"`, range)} GROUP BY 1),
    completed AS (
      SELECT date_trunc(${unit}, o."completedAt" AT TIME ZONE 'Europe/Kyiv')::date AS key, sum(i.quantity::numeric) AS units
      FROM "StoreOrder" o JOIN "OrderItem" i ON i."storeOrderId" = o.id WHERE o."storeId" = ${store.id}::uuid
        AND o.status = 'COMPLETED' AND ${within(Prisma.sql`o."completedAt"`, range)} GROUP BY 1)
    SELECT b.f::text AS date, b.f::timestamp AT TIME ZONE 'Europe/Kyiv' AS start, b.t::timestamp AT TIME ZONE 'Europe/Kyiv' AS "end",
      COALESCE(p.count,0) AS paid, COALESCE(p.gross,0)::text AS gross, COALESCE(r.amount,0)::text AS refund,
      COALESCE(u.units,0)::text AS "paidUnits", COALESCE(c.units,0)::text AS "completedUnits"
    FROM buckets b LEFT JOIN paid p USING(key) LEFT JOIN refunds r USING(key) LEFT JOIN paid_units u USING(key)
      LEFT JOIN completed c USING(key) ORDER BY b.f`);
  return rows.map(row => ({ date: row.date, fromInclusive: row.start.toISOString(), toExclusive: row.end.toISOString(), paidOrders: safeCount(row.paid),
    grossPaidMinor: row.gross, refundedMinor: row.refund, netSalesMinor: (BigInt(row.gross) - BigInt(row.refund)).toString(),
    grossPaidUnits: safeCount(row.paidUnits), completedUnits: safeCount(row.completedUnits) }));
}
export async function readTransactions({ tx, store, range }: Snapshot, input: SellerFinanceTransactionsInput) {
  const filter = Prisma.sql`a."storeId" = ${store.id}::uuid AND ${within(Prisma.sql`p."paidAt"`, range)}
    AND (${input.status} = 'ALL' OR a.status::text = ${input.status})`;
  const [count] = await tx.$queryRaw<{ total: bigint }[]>(Prisma.sql`SELECT count(*) AS total FROM "PaymentAllocation" a JOIN "Payment" p ON p.id = a."paymentId" WHERE ${filter}`);
  type Row = Omit<SellerFinanceTransaction, "paidAt" | "releasedAt" | "refundedAt" | "paidOutAt"> & { paidAt: Date; releasedAt: Date | null; refundedAt: Date | null; paidOutAt: Date | null };
  const rows = await tx.$queryRaw<Row[]>(Prisma.sql`SELECT a.id, o.id AS "orderId", o."publicNumber" AS "orderPublicNumber", o.status AS "orderStatus",
    a.status, p."paidAt", a."grossAmountMinor"::text, a."platformFeeMinor"::text, a."sellerAmountMinor"::text,
    a."commissionRateBps", a."releasedAt", a."refundedAt", a."paidOutAt"
    FROM "PaymentAllocation" a JOIN "Payment" p ON p.id = a."paymentId" JOIN "StoreOrder" o ON o.id = a."storeOrderId"
    WHERE ${filter} ORDER BY p."paidAt" DESC, a.id DESC LIMIT ${input.pageSize} OFFSET ${(input.page - 1) * input.pageSize}`);
  return { items: rows.map(row => ({ ...row, paidAt: row.paidAt.toISOString(), releasedAt: row.releasedAt?.toISOString() ?? null,
    refundedAt: row.refundedAt?.toISOString() ?? null, paidOutAt: row.paidOutAt?.toISOString() ?? null })), total: safeCount(count!.total) };
}
