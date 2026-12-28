import type { SellerAnalyticsProduct, SellerProductSort } from "@marketplace/shared";
import { Prisma } from "../generated/prisma/client.js";
import { safeCount } from "../admin-operations/finance.js";
import { within, type Snapshot } from "./context.js";
import { activityPercent } from "./behavior.js";

export async function readProducts({ tx, store, range }: Snapshot, sort: SellerProductSort, limit: number, offset = 0): Promise<SellerAnalyticsProduct[]> {
  const order = { COMPLETED_UNITS: Prisma.sql`report."completedUnits"`, COMPLETED_AMOUNT: Prisma.sql`report."completedAmount"`,
    PAID_ORDERS: Prisma.sql`report."paidOrders"`, VIEWS: Prisma.sql`report.views`, CART_ADDS: Prisma.sql`report."cartAdds"`,
    CONVERSION: Prisma.sql`report.conversion` }[sort];
  type Row = { id: string; name: string; slug: string; status: string; paidOrders: bigint; grossUnits: string; gross: string;
    completedUnits: string; completedAmount: string; views: bigint; cartAdds: bigint };
  const rows = await tx.$queryRaw<Row[]>(Prisma.sql`
    WITH paid AS (
      SELECT i."productId", count(DISTINCT o.id) AS orders, sum(i.quantity::numeric) AS units, sum(i."lineTotalMinor"::numeric) AS amount
      FROM "StoreOrder" o JOIN "OrderItem" i ON i."storeOrderId" = o.id JOIN "PaymentAllocation" a ON a."storeOrderId" = o.id
      JOIN "Payment" p ON p.id = a."paymentId" WHERE o."storeId" = ${store.id}::uuid AND ${within(Prisma.sql`p."paidAt"`, range)} GROUP BY i."productId"),
    completed AS (
      SELECT i."productId", sum(i.quantity::numeric) AS units, sum(i."lineTotalMinor"::numeric) AS amount
      FROM "StoreOrder" o JOIN "OrderItem" i ON i."storeOrderId" = o.id WHERE o."storeId" = ${store.id}::uuid
        AND o.status = 'COMPLETED' AND ${within(Prisma.sql`o."completedAt"`, range)} GROUP BY i."productId"),
    events AS (
      SELECT e."productId", count(*) FILTER (WHERE e."eventType" = 'PRODUCT_VIEW') AS views,
        count(*) FILTER (WHERE e."eventType" = 'ADD_TO_CART') AS adds
      FROM "AnalyticsEvent" e WHERE e."storeId" = ${store.id}::uuid AND e."productId" IS NOT NULL
        AND e."eventType" IN ('PRODUCT_VIEW', 'ADD_TO_CART') AND ${within(Prisma.sql`e."occurredAt"`, range)} GROUP BY e."productId"),
    report AS (
      SELECT p.id, p.name, p.slug, p."publicationStatus"::text AS status, COALESCE(a.orders,0) AS "paidOrders",
        COALESCE(a.units,0) AS "grossUnits", COALESCE(a.amount,0) AS gross,
        COALESCE(c.units,0) AS "completedUnits", COALESCE(c.amount,0) AS "completedAmount",
        COALESCE(e.views,0) AS views, COALESCE(e.adds,0) AS "cartAdds",
        COALESCE(a.orders,0)::numeric * 100 / NULLIF(e.views,0) AS conversion
      FROM "Product" p LEFT JOIN paid a ON a."productId" = p.id LEFT JOIN completed c ON c."productId" = p.id
        LEFT JOIN events e ON e."productId" = p.id WHERE p."storeId" = ${store.id}::uuid)
    SELECT id, name, slug, status, "paidOrders", "grossUnits"::text, gross::text, "completedUnits"::text, "completedAmount"::text, views, "cartAdds"
    FROM report ORDER BY ${order} DESC NULLS LAST, id ASC LIMIT ${limit} OFFSET ${offset}`);
  return rows.map(row => ({ id: row.id, name: row.name, slug: row.slug, status: row.status, paidOrders: safeCount(row.paidOrders),
    grossPaidUnits: safeCount(row.grossUnits), grossPaidMinor: row.gross, completedUnits: safeCount(row.completedUnits), completedAmountMinor: row.completedAmount,
    views: safeCount(row.views), cartAdds: safeCount(row.cartAdds), conversionPercent: activityPercent(safeCount(row.paidOrders), safeCount(row.views)) }));
}
export async function productTotal({ tx, store }: Snapshot) {
  const [row] = await tx.$queryRaw<{ count: bigint }[]>(Prisma.sql`SELECT count(*) AS count FROM "Product" WHERE "storeId" = ${store.id}::uuid`);
  return safeCount(row!.count);
}
