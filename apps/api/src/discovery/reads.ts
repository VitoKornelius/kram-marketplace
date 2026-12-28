import type { BuyerOverviewDTO, BuyerOverviewOrderDTO, BuyerReviewOpportunityDTO, OverviewBucket, PublicStoreDirectoryDTO } from "@marketplace/shared";
import { Prisma } from "../generated/prisma/client.js";
import { db } from "../db.js";
import { dbNow, identity, type IdentityContext, type Tx } from "../checkout/locks.js";
import { activeReturnStatuses, fulfillmentInclude, receiptCapability } from "../fulfillment/state.js";
import type { StoreDirectoryQuery } from "./validation.js";

const SAMPLE_LIMIT = 6;
function count(value: bigint | number): number {
  const result = Number(value);
  if (!Number.isSafeInteger(result) || result < 0) throw new Error("Discovery count exceeds the safe DTO range");
  return result;
}
function snapshot<T>(read: (tx: Tx) => Promise<T>): Promise<T> {
  return db.$transaction(async tx => {
    await tx.$executeRaw`SET TRANSACTION READ ONLY`;
    return read(tx);
  }, { isolationLevel: "RepeatableRead", maxWait: 2000, timeout: 10000 });
}

type StoreRow = {
  id: string; name: string; slug: string; shortDescription: string;
  categoryId: string | null; categoryName: string | null; categoryPath: string | null; logoId: string | null;
  rating: number | null; reviewCount: bigint; completedOrderCount: bigint; productCount: bigint;
};

/** Page first, then aggregate each domain as a set. No private Store/owner DTO or per-card queries. */
export function getStoreDirectory(input: StoreDirectoryQuery): Promise<PublicStoreDirectoryDTO> {
  return snapshot(async tx => {
    const asOf = await dbNow(tx);
    const nameMatch = input.q ? Prisma.sql`strpos(lower(s."name"), ${input.q}) > 0` : Prisma.sql`TRUE`;
    const totals = await tx.$queryRaw<{ total: bigint }[]>`SELECT COUNT(*) AS "total"
      FROM "Store" s JOIN "User" owner ON owner."id" = s."ownerId"
      WHERE s."status" = 'ACTIVE' AND owner."status" = 'ACTIVE' AND ${nameMatch}`;
    // This is the same active-root/ancestor/leaf visibility predicate used by catalog/query.ts.
    // A store's optional primary category need not be a leaf, but inactive ancestry is never projected.
    const rows = await tx.$queryRaw<StoreRow[]>(Prisma.sql`WITH RECURSIVE visible_categories AS (
      SELECT c."id", c."name", c."path", ARRAY[c."id"] AS "ancestorIds"
      FROM "Category" c WHERE c."parentId" IS NULL AND c."status" = 'ACTIVE'
      UNION ALL
      SELECT child."id", child."name", child."path", parent."ancestorIds" || child."id"
      FROM "Category" child JOIN visible_categories parent ON parent."id" = child."parentId"
      WHERE child."status" = 'ACTIVE' AND NOT child."id" = ANY(parent."ancestorIds")
    ), selected_stores AS MATERIALIZED (
      SELECT s."id", s."ownerId", s."name", s."slug", s."shortDescription", s."primaryCategoryId", s."logoUrl", s."activePublishedDesignId"
      FROM "Store" s JOIN "User" owner ON owner."id" = s."ownerId" AND owner."status" = 'ACTIVE'
      WHERE s."status" = 'ACTIVE' AND ${nameMatch} ORDER BY s."name" ASC, s."id" ASC
      LIMIT ${input.pageSize} OFFSET ${(input.page - 1) * input.pageSize}
    ), products AS (
      SELECT p."storeId", COUNT(*) AS "productCount" FROM "Product" p
      JOIN selected_stores s ON s."id" = p."storeId"
      JOIN visible_categories c ON c."id" = p."categoryId"
      WHERE p."publicationStatus" = 'ACTIVE'
        AND NOT EXISTS (SELECT 1 FROM "Category" child WHERE child."parentId" = p."categoryId")
      GROUP BY p."storeId"
    ), reviews AS (
      SELECT r."storeId", ROUND(AVG(r."overallRating"), 2)::double precision AS "rating", COUNT(*) AS "reviewCount"
      FROM "StoreReview" r JOIN selected_stores s ON s."id" = r."storeId"
      WHERE r."status" = 'PUBLISHED' GROUP BY r."storeId"
    ), completed AS (
      SELECT o."storeId", COUNT(*) AS "completedOrderCount" FROM "StoreOrder" o
      JOIN selected_stores s ON s."id" = o."storeId"
      WHERE o."status" = 'COMPLETED' GROUP BY o."storeId"
    ) SELECT s."id", s."name", s."slug", s."shortDescription", category."id" AS "categoryId",
      category."name" AS "categoryName", category."path" AS "categoryPath", COALESCE(current_logo."id", media."id") AS "logoId",
      reviews."rating", COALESCE(reviews."reviewCount", 0) AS "reviewCount",
      COALESCE(completed."completedOrderCount", 0) AS "completedOrderCount", COALESCE(products."productCount", 0) AS "productCount"
    FROM selected_stores s
    LEFT JOIN visible_categories category ON category."id" = s."primaryCategoryId"
    LEFT JOIN "StorefrontMedia" current_logo ON s."logoUrl" = '/api/v1/store-media/' || current_logo."id"::text
      AND current_logo."storeId" = s."id" AND current_logo."ownerUserId" = s."ownerId" AND current_logo."deletedAt" IS NULL
    LEFT JOIN "StoreDesignVersion" design ON design."id" = s."activePublishedDesignId"
      AND design."storeId" = s."id" AND design."status" = 'PUBLISHED'
    LEFT JOIN "StoreDesignMedia" media_ref ON media_ref."designVersionId" = design."id"
      AND media_ref."isPublic" AND media_ref."mediaId"::text = (design."globalConfig"->>'logoMediaId')
    LEFT JOIN "StorefrontMedia" media ON media."id" = media_ref."mediaId" AND media."storeId" = s."id"
      AND media."ownerUserId" = s."ownerId" AND media."deletedAt" IS NULL
    LEFT JOIN reviews ON reviews."storeId" = s."id"
    LEFT JOIN completed ON completed."storeId" = s."id"
    LEFT JOIN products ON products."storeId" = s."id"
    ORDER BY s."name" ASC, s."id" ASC`);
    return { page: input.page, pageSize: input.pageSize, total: count(totals[0]!.total), asOf: asOf.toISOString(), items: rows.map(row => ({
      id: row.id, name: row.name, slug: row.slug, href: `/store/${encodeURIComponent(row.slug)}`, shortDescription: row.shortDescription,
      logo: row.logoId ? { url: `/api/v1/store-media/${row.logoId}`, altText: row.name } : null,
      primaryCategory: row.categoryId ? { id: row.categoryId, name: row.categoryName!, href: `/catalog/${row.categoryPath!}` } : null,
      rating: row.rating, reviewCount: count(row.reviewCount), completedOrderCount: count(row.completedOrderCount), productCount: count(row.productCount),
    })) };
  });
}

const overviewOrderInclude = { ...fulfillmentInclude, items: { select: { quantity: true } },
  store: { select: { id: true, slug: true, status: true, owner: { select: { status: true } } } },
} satisfies Prisma.StoreOrderInclude;
type OverviewOrder = Prisma.StoreOrderGetPayload<{ include: typeof overviewOrderInclude }>;
function overviewOrder(order: OverviewOrder): BuyerOverviewOrderDTO {
  const visibleStore = order.store.status === "ACTIVE" && order.store.owner.status === "ACTIVE";
  return { id: order.id, publicNumber: order.publicNumber, checkoutId: order.checkoutOrderId,
    href: `/orders/${order.id}`, store: { id: order.storeId, name: order.storeNameSnapshot ?? "Магазин замовлення",
      href: visibleStore ? `/store/${encodeURIComponent(order.store.slug)}` : null },
    status: order.status, currency: "UAH", itemsSubtotalMinor: order.itemsSubtotalMinor.toString(),
    lineCount: order.items.length, unitCount: order.items.reduce((sum, item) => sum + item.quantity, 0),
    createdAt: order.createdAt.toISOString(), ...receiptCapability(order) };
}
async function orderBucket(tx: Tx, where: Prisma.StoreOrderWhereInput): Promise<OverviewBucket<BuyerOverviewOrderDTO>> {
  const total = await tx.storeOrder.count({ where });
  const items = await tx.storeOrder.findMany({ where, include: overviewOrderInclude,
    orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: SAMPLE_LIMIT });
  return { total, items: items.map(overviewOrder) };
}

type OpportunityRow = BuyerReviewOpportunityDTO & { occurredAt: Date };
/** Review rights follow historical purchase snapshots even if the current Product/Store is unavailable. */
async function reviewOpportunities(tx: Tx, actorId: string): Promise<OverviewBucket<BuyerReviewOpportunityDTO>> {
  const source = Prisma.sql`WITH eligible_orders AS (
    SELECT o.* FROM "StoreOrder" o JOIN "CheckoutOrder" checkout ON checkout."id" = o."checkoutOrderId"
    WHERE o."buyerId" = ${actorId}::uuid AND checkout."buyerId" = ${actorId}::uuid AND checkout."paidAt" IS NOT NULL
      AND o."status" IN ('COMPLETED', 'REFUNDED')
  ), product_slots AS (
    SELECT DISTINCT ON (item."productId") 'PRODUCT_REVIEW' AS "type", item."productId" AS "targetId", item."productName" AS "targetName",
      o."id" AS "storeOrderId", o."publicNumber" AS "orderPublicNumber", o."completedAt" AS "occurredAt"
    FROM eligible_orders o JOIN "OrderItem" item ON item."storeOrderId" = o."id"
    WHERE o."status" = 'COMPLETED' AND NOT EXISTS (
      SELECT 1 FROM "ProductReview" review WHERE review."userId" = ${actorId}::uuid AND review."productId" = item."productId")
    ORDER BY item."productId", o."completedAt" DESC NULLS LAST, o."id" DESC, item."id" ASC
  ), opportunities AS (
    SELECT * FROM product_slots
    UNION ALL
    SELECT 'STORE_REVIEW', o."storeId", COALESCE(o."storeNameSnapshot", 'Магазин замовлення'), o."id", o."publicNumber",
      COALESCE(o."completedAt", o."refundedAt", o."createdAt")
    FROM eligible_orders o WHERE NOT EXISTS (
      SELECT 1 FROM "StoreReview" review WHERE review."userId" = ${actorId}::uuid AND review."storeOrderId" = o."id")
  )`;
  const totals = await tx.$queryRaw<{ total: bigint }[]>(Prisma.sql`${source} SELECT COUNT(*) AS "total" FROM opportunities`);
  const rows = await tx.$queryRaw<OpportunityRow[]>(Prisma.sql`${source} SELECT * FROM opportunities
    ORDER BY "occurredAt" DESC NULLS LAST, "type" ASC, "targetId" ASC, "storeOrderId" ASC LIMIT ${SAMPLE_LIMIT}`);
  return { total: count(totals[0]!.total), items: rows.map(row => ({ type: row.type, targetId: row.targetId,
    targetName: row.targetName, storeOrderId: row.storeOrderId, orderPublicNumber: row.orderPublicNumber,
    href: `/orders/${row.storeOrderId}` })) };
}

/** Read-only snapshot: an overview must never expire checkouts or otherwise mutate commerce state. */
export function getBuyerOverview(context: IdentityContext): Promise<BuyerOverviewDTO> {
  return snapshot(async tx => {
    const actor = await identity(tx, context, false), asOf = await dbNow(tx);
    const readable: Prisma.StoreOrderWhereInput = { buyerId: context.actorId,
      checkoutOrder: { buyerId: context.actorId, ...(actor.status === "BLOCKED" ? { paidAt: { not: null } } : {}) },
      // Due pending rows disappear until the expiry worker records their final state.
      OR: [{ status: { not: "PENDING_PAYMENT" } }, { checkoutOrder: { status: "PENDING_PAYMENT", expiresAt: { gt: asOf } } }],
    };
    const recentOrders = await orderBucket(tx, readable);
    const activeOrders = await orderBucket(tx, { AND: [readable, { status: { in: ["PENDING_PAYMENT", "PAID", "CONFIRMED", "PROCESSING", "SHIPPED", "DISPUTED"] } }] });
    const shippedOrders = await orderBucket(tx, { AND: [readable, { status: "SHIPPED" }] });
    const paidOwnedOrder = { buyerId: context.actorId, checkoutOrder: { buyerId: context.actorId, paidAt: { not: null } } };
    const returnWhere: Prisma.ReturnRequestWhereInput = { buyerId: context.actorId, storeOrder: paidOwnedOrder, status: { in: [...activeReturnStatuses] } };
    const returns = await tx.returnRequest.findMany({ where: returnWhere, take: SAMPLE_LIMIT,
      orderBy: [{ requestedAt: "desc" }, { id: "desc" }], select: { id: true, publicNumber: true, storeOrderId: true,
        status: true, requestedAt: true, storeOrder: { select: { publicNumber: true } } } });
    const disputeWhere: Prisma.DisputeWhereInput = { buyerId: context.actorId, storeOrder: paidOwnedOrder, status: { in: ["OPEN", "UNDER_REVIEW"] } };
    const disputes = await tx.dispute.findMany({ where: disputeWhere, take: SAMPLE_LIMIT,
      orderBy: [{ openedAt: "desc" }, { id: "desc" }], select: { id: true, publicNumber: true, storeOrderId: true,
        status: true, openedAt: true, storeOrder: { select: { publicNumber: true } } } });
    return { asOf: asOf.toISOString(), accountStatus: actor.status, sampleLimit: SAMPLE_LIMIT, activeOrders, recentOrders, shippedOrders,
      activeReturns: { total: await tx.returnRequest.count({ where: returnWhere }), items: returns.map(row => ({ id: row.id,
        publicNumber: row.publicNumber.toString(), storeOrderId: row.storeOrderId, orderPublicNumber: row.storeOrder.publicNumber,
        status: row.status, requestedAt: row.requestedAt.toISOString(), href: `/returns/${row.id}` })) },
      openDisputes: { total: await tx.dispute.count({ where: disputeWhere }), items: disputes.map(row => ({ id: row.id,
        publicNumber: row.publicNumber.toString(), storeOrderId: row.storeOrderId, orderPublicNumber: row.storeOrder.publicNumber,
        status: row.status, openedAt: row.openedAt.toISOString(), href: `/disputes/${row.id}` })) },
      eligibleReviews: actor.status === "ACTIVE" ? await reviewOpportunities(tx, context.actorId) : { total: 0, items: [] },
    };
  });
}
