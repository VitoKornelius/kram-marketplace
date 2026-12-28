import type { SellerAnalyticsOverviewDTO, SellerAnalyticsStock, SellerAttentionItem, SellerAnalyticsOrder } from "@marketplace/shared";
import { Prisma } from "../generated/prisma/client.js";
import { safeCount, inconsistentFinance } from "../admin-operations/finance.js";
import { readStoreReviewSummary } from "../reviews/aggregates.js";
import { within, type Snapshot } from "./context.js";

export async function readFulfillment({ tx, store, range }: Snapshot) {
  type Status = keyof SellerAnalyticsOverviewDTO["fulfillment"];
  const fulfillment: SellerAnalyticsOverviewDTO["fulfillment"] = { PAID: 0, CONFIRMED: 0, PROCESSING: 0, SHIPPED: 0, COMPLETED: 0, CANCELLED: 0, DISPUTED: 0, REFUNDED: 0 };
  const rows = await tx.$queryRaw<{ status: Status; count: bigint; seller: bigint; buyer: bigint }[]>(Prisma.sql`
    SELECT o.status, count(*) AS count, count(*) FILTER (WHERE o.status = 'CANCELLED' AND c."initiatedByType" = 'STORE') AS seller,
      count(*) FILTER (WHERE o.status = 'CANCELLED' AND c."initiatedByType" = 'BUYER') AS buyer
    FROM "StoreOrder" o JOIN "PaymentAllocation" a ON a."storeOrderId" = o.id JOIN "Payment" p ON p.id = a."paymentId"
      LEFT JOIN "OrderCancellation" c ON c."storeOrderId" = o.id WHERE o."storeId" = ${store.id}::uuid
      AND ${within(Prisma.sql`p."paidAt"`, range)} GROUP BY o.status`);
  let count = 0n, seller = 0n, buyer = 0n;
  for (const row of rows) { fulfillment[row.status] = safeCount(row.count); count += row.count; seller += row.seller; buyer += row.buyer; }
  const [processing] = await tx.$queryRaw<{ count: bigint; average: number | null; invalid: boolean | null }[]>(Prisma.sql`
    SELECT count(*) AS count, avg(EXTRACT(EPOCH FROM o."shippedAt" - p."paidAt"))::double precision AS average,
      bool_or(o."shippedAt" < p."paidAt") AS invalid
    FROM "StoreOrder" o JOIN "PaymentAllocation" a ON a."storeOrderId" = o.id JOIN "Payment" p ON p.id = a."paymentId"
    WHERE o."storeId" = ${store.id}::uuid AND ${within(Prisma.sql`o."shippedAt"`, range)}`);
  if (processing!.invalid || processing!.average !== null && (!Number.isFinite(processing!.average) || processing!.average < 0)) inconsistentFinance();
  const paidOrderCount = safeCount(count), sellerCount = safeCount(seller), buyerCount = safeCount(buyer);
  return { fulfillment, cancellation: { sellerCount, buyerCount, paidOrderCount, sellerRatePercent: paidOrderCount ? sellerCount / paidOrderCount * 100 : null },
    processing: { shippedCount: safeCount(processing!.count), averageSeconds: processing!.average } };
}
export async function readRatings({ tx, store, range }: Snapshot) {
  const summary = await readStoreReviewSummary(tx, store.id);
  const [row] = await tx.$queryRaw<{ new: bigint; awaiting: bigint }[]>(Prisma.sql`SELECT
    count(*) FILTER (WHERE ${within(Prisma.sql`r."createdAt"`, range)}) AS new,
    count(*) FILTER (WHERE NOT EXISTS (SELECT 1 FROM "ReviewReply" reply WHERE reply."storeReviewId" = r.id)) AS awaiting
    FROM "StoreReview" r WHERE r."storeId" = ${store.id}::uuid AND r.status = 'PUBLISHED'`);
  return { ...summary, newReviews: safeCount(row!.new), awaitingReply: safeCount(row!.awaiting) };
}
export async function readResolutions({ tx, store, range }: Snapshot): Promise<SellerAnalyticsOverviewDTO["resolutions"]> {
  const [disputes] = await tx.$queryRaw<{ count: bigint; buyer: bigint; store: bigint; open: bigint; review: bigint }[]>(Prisma.sql`
    SELECT count(*) AS count, count(*) FILTER (WHERE status = 'RESOLVED' AND decision = 'BUYER') AS buyer,
      count(*) FILTER (WHERE status = 'RESOLVED' AND decision = 'STORE') AS store,
      count(*) FILTER (WHERE status = 'OPEN') AS open, count(*) FILTER (WHERE status = 'UNDER_REVIEW') AS review
    FROM "Dispute" WHERE "storeId" = ${store.id}::uuid AND ${within(Prisma.sql`"createdAt"`, range)}`);
  const returns = await tx.$queryRaw<{ status: string; count: bigint }[]>(Prisma.sql`SELECT status, count(*) AS count FROM "ReturnRequest"
    WHERE "storeId" = ${store.id}::uuid AND ${within(Prisma.sql`"createdAt"`, range)} GROUP BY status`);
  const returnsByStatus: Record<string, number> = { REQUESTED: 0, APPROVED: 0, REJECTED: 0, RETURN_SHIPPED: 0, RETURN_RECEIVED: 0, REFUNDED: 0, CANCELLED: 0 };
  let total = 0n;
  for (const row of returns) { returnsByStatus[row.status] = safeCount(row.count); total += row.count; }
  return { disputes: safeCount(disputes!.count), resolvedForBuyer: safeCount(disputes!.buyer), resolvedForStore: safeCount(disputes!.store),
    open: safeCount(disputes!.open), underReview: safeCount(disputes!.review), returns: safeCount(total), returnsByStatus };
}
export async function readStock({ tx, store, threshold }: Snapshot): Promise<SellerAnalyticsOverviewDTO["stock"]> {
  const units = Prisma.sql`
    SELECT p.id AS "productId", NULL::uuid AS "variantId", p.name, NULL::text AS "variantName", s.sku,
      p."stockQuantity" AS quantity, p."publicationStatus"::text AS "publicationStatus"
    FROM "Product" p JOIN "SkuRegistry" s ON s."productId" = p.id WHERE p."storeId" = ${store.id}::uuid AND NOT p."hasVariants"
    UNION ALL
    SELECT p.id, v.id, p.name,
      (SELECT string_agg(po.name || ': ' || ov.label, ', ' ORDER BY po.position, po.id)
       FROM "ProductVariantOptionValue" vv JOIN "ProductOptionValue" ov ON ov.id = vv."optionValueId"
       JOIN "ProductOption" po ON po.id = vv."productOptionId" WHERE vv."variantId" = v.id),
      s.sku, v."stockQuantity", p."publicationStatus"::text
    FROM "ProductVariant" v JOIN "Product" p ON p.id = v."productId" JOIN "SkuRegistry" s ON s."variantId" = v.id
    WHERE v."storeId" = ${store.id}::uuid AND v."isActive"`;
  const [counts] = await tx.$queryRaw<{ risk: bigint; low: bigint; out: bigint }[]>(Prisma.sql`SELECT
    count(*) FILTER (WHERE quantity <= ${threshold}) AS risk,
    count(*) FILTER (WHERE quantity > 0 AND quantity <= ${threshold}) AS low,
    count(*) FILTER (WHERE quantity = 0) AS out FROM (${units}) u`);
  const items = await tx.$queryRaw<Omit<SellerAnalyticsStock, "threshold">[]>(Prisma.sql`SELECT * FROM (${units}) u
    WHERE quantity <= ${threshold} ORDER BY quantity, name, "productId", "variantId" NULLS FIRST LIMIT 10`);
  return { atRisk: safeCount(counts!.risk), positiveLow: safeCount(counts!.low), out: safeCount(counts!.out), items: items.map(row => ({ ...row, threshold })) };
}
export async function readAttention({ tx, store }: Snapshot) {
  const rows = await tx.$queryRaw<{ kind: string; status: string; count: bigint }[]>(Prisma.sql`
    SELECT 'order' AS kind, status::text, count(*) AS count FROM "StoreOrder" WHERE "storeId" = ${store.id}::uuid AND status IN ('PAID','CONFIRMED','PROCESSING','SHIPPED') GROUP BY status
    UNION ALL SELECT 'dispute', status::text, count(*) FROM "Dispute" WHERE "storeId" = ${store.id}::uuid AND status IN ('OPEN','UNDER_REVIEW') GROUP BY status
    UNION ALL SELECT 'return', status::text, count(*) FROM "ReturnRequest" WHERE "storeId" = ${store.id}::uuid AND status IN ('REQUESTED','APPROVED','RETURN_SHIPPED','RETURN_RECEIVED') GROUP BY status`);
  const counts = new Map(rows.map(row => [`${row.kind}_${row.status}`, safeCount(row.count)]));
  const specs = [
    ["order", "PAID", "Оплачені: підтвердити", "orders"], ["order", "CONFIRMED", "Підтверджені: підготувати", "orders"],
    ["order", "PROCESSING", "Готуються: відправити", "orders"], ["order", "SHIPPED", "Відправлені", "orders"],
    ["dispute", "OPEN", "Активні спори: відкриті", "disputes"], ["dispute", "UNDER_REVIEW", "Активні спори: на розгляді", "disputes"],
    ["return", "REQUESTED", "Активні повернення: запитано · потрібна дія продавця", "returns"],
    ["return", "APPROVED", "Активні повернення: погоджено", "returns"],
    ["return", "RETURN_SHIPPED", "Активні повернення: відправлено · потрібна дія продавця", "returns"],
    ["return", "RETURN_RECEIVED", "Активні повернення: отримано", "returns"],
  ] as const;
  const attention: SellerAttentionItem[] = specs.map(([kind, status, label, path]) => ({ key: `${kind}_${status}`, label,
    count: counts.get(`${kind}_${status}`) ?? 0, href: `/seller/${path}?status=${status}` }));
  const [unread] = await tx.$queryRaw<{ count: bigint }[]>(Prisma.sql`SELECT count(*) AS count
    FROM "Conversation" c JOIN "Message" m ON m."conversationId" = c.id
    LEFT JOIN "ConversationReadState" r ON r."conversationId" = c.id AND r."readerType" = 'STORE'
    LEFT JOIN "Message" seen ON seen.id = r."lastReadMessageId" AND seen."conversationId" = c.id
    WHERE c."storeId" = ${store.id}::uuid AND m."senderType" <> 'STORE'
      AND (seen.id IS NULL OR (m."createdAt",m.id) > (seen."createdAt",seen.id))`);
  const unreadChat = safeCount(unread!.count);
  attention.push({ key: "unreadChat", label: "Непрочитані повідомлення магазину", count: unreadChat, href: "/seller/messages" });
  return { attention, unreadChat };
}
export async function readLatest({ tx, store }: Snapshot): Promise<SellerAnalyticsOrder[]> {
  const rows = await tx.$queryRaw<(Omit<SellerAnalyticsOrder, "paidAt"> & { paidAt: Date })[]>(Prisma.sql`
    SELECT o.id, o."publicNumber", COALESCE(NULLIF(b."displayName",''), NULLIF(b."firstName",''), 'Покупець') AS "buyerName",
      o.status, a."grossAmountMinor"::text AS "grossAmountMinor", p."paidAt"
    FROM "StoreOrder" o JOIN "User" b ON b.id = o."buyerId" JOIN "PaymentAllocation" a ON a."storeOrderId" = o.id
    JOIN "Payment" p ON p.id = a."paymentId" WHERE o."storeId" = ${store.id}::uuid ORDER BY p."paidAt" DESC, o.id DESC LIMIT 10`);
  return rows.map(row => ({ ...row, paidAt: row.paidAt.toISOString() }));
}
