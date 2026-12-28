import type { AdminReviewPage, AdminReviewReply, PrivateReviewPage, ProductReviewPage, ReviewEligibility, ReviewReference,
  ReviewStatus, ReviewType, StoreReviewPage } from "@marketplace/shared";
import { Prisma } from "../generated/prisma/client.js";
import { db } from "../db.js";
import type { IdentityContext, Tx } from "../checkout/locks.js";
import { visibleProductIdsStatement } from "../catalog/query.js";
import { readProductReviewSummary, readStoreReviewSummary } from "./aggregates.js";
import { authorName, privateReply, privateReview, publicProduct, publicStore, reference, reviewColumns, reviewSource, type ReviewRow, type Scope } from "./data.js";
import { missing, reviewIdentity } from "./locks.js";
import type { AdminListInput, PageInput, ReviewListInput } from "./validation.js";

const snapshot = <T>(run: (tx: Tx) => Promise<T>) => db.$transaction(run,
  { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, maxWait: 5000, timeout: 30000 });
const pagination = (input: PageInput, total: number) => ({ page: input.page, pageSize: input.pageSize, totalItems: total, totalPages: Math.ceil(total / input.pageSize) });
function page(query: Prisma.Sql, input: PageInput, reply = false) {
  return Prisma.sql`${query} ORDER BY ${reply ? Prisma.sql`"replyCreatedAt" DESC, "replyId" ASC` : Prisma.sql`r."createdAt" DESC, r."id" ASC`}
    LIMIT ${input.pageSize} OFFSET ${(input.page - 1) * input.pageSize}`;
}
export function getProductReviews(productId: string, input: PageInput): Promise<ProductReviewPage> {
  return snapshot(async tx => {
    const product = await tx.product.findUnique({ where: { id: productId }, select: { id: true, name: true, storeId: true } });
    if (!product || !(await tx.$queryRaw<{ id: string }[]>(visibleProductIdsStatement(product.storeId, [productId]))).length) throw missing();
    const summary = await readProductReviewSummary(tx, productId);
    const rows = await tx.$queryRaw<ReviewRow[]>(page(Prisma.sql`SELECT ${reviewColumns("PRODUCT_REVIEW")} FROM ${reviewSource("PRODUCT_REVIEW")}
      WHERE r."productId" = ${productId}::uuid AND r."status" = 'PUBLISHED'`, input));
    return { product: { id: product.id, name: product.name }, summary, items: rows.map(publicProduct), pagination: pagination(input, summary.reviewCount) };
  });
}
export function getStoreReviews(slug: string, input: PageInput): Promise<StoreReviewPage> {
  return snapshot(async tx => {
    const store = await tx.store.findFirst({ where: { slug, status: "ACTIVE", owner: { status: "ACTIVE" } }, select: { id: true, name: true, slug: true } });
    if (!store) throw missing();
    const summary = await readStoreReviewSummary(tx, store.id);
    const rows = await tx.$queryRaw<ReviewRow[]>(page(Prisma.sql`SELECT ${reviewColumns("STORE_REVIEW")} FROM ${reviewSource("STORE_REVIEW")}
      WHERE r."storeId" = ${store.id}::uuid AND r."status" = 'PUBLISHED'`, input));
    return { store, summary, items: rows.map(publicStore), pagination: pagination(input, summary.reviewCount) };
  });
}
export function getPrivateReviews(context: IdentityContext, scope: Scope, input: ReviewListInput): Promise<PrivateReviewPage> {
  return snapshot(async tx => {
    const actor = await reviewIdentity(tx, context, scope, false);
    const parts: Prisma.Sql[] = [];
    if (scope === "BUYER") parts.push(Prisma.sql`r."userId" = ${context.actorId}::uuid`);
    if (scope === "SELLER") {
      const store = await tx.store.findUnique({ where: { ownerId: context.actorId }, select: { id: true } });
      if (!store) throw missing();
      parts.push(Prisma.sql`s."id" = ${store.id}::uuid`);
    }
    if (input.status) parts.push(Prisma.sql`r."status" = ${input.status}::"ReviewStatus"`);
    if (input.reply) parts.push(input.reply === "PRESENT" ? Prisma.sql`reply."id" IS NOT NULL` : Prisma.sql`reply."id" IS NULL`);
    if (input.reviewId) parts.push(Prisma.sql`r."id" = ${input.reviewId}::uuid`);
    const where = parts.length ? Prisma.join(parts, " AND ") : Prisma.sql`TRUE`;
    const source = Prisma.sql`FROM ${reviewSource(input.type)} WHERE ${where}`;
    const totals = await tx.$queryRaw<{ total: bigint }[]>(Prisma.sql`SELECT COUNT(*) AS "total" ${source}`);
    if (input.reviewId && totals[0]!.total === 0n) throw missing();
    const rows = await tx.$queryRaw<ReviewRow[]>(page(Prisma.sql`SELECT ${reviewColumns(input.type)} ${source}`, input));
    return { items: rows.map(row => privateReview(row, scope, actor.status === "ACTIVE")),
      pagination: pagination({ page: input.page, pageSize: input.pageSize }, Number(totals[0]!.total)) };
  });
}
export async function getAdminReviews(context: IdentityContext, input: AdminListInput): Promise<AdminReviewPage> {
  if (input.type !== "REVIEW_REPLY") return getPrivateReviews(context, "ADMIN", { ...input, type: input.type });
  return snapshot(async tx => {
    await reviewIdentity(tx, context, "ADMIN");
    const relation = Prisma.sql`(
      SELECT ${reviewColumns("PRODUCT_REVIEW")} FROM ${reviewSource("PRODUCT_REVIEW")} WHERE reply."id" IS NOT NULL
      UNION ALL
      SELECT ${reviewColumns("STORE_REVIEW")} FROM ${reviewSource("STORE_REVIEW")} WHERE reply."id" IS NOT NULL
    ) r WHERE ${input.status ? Prisma.sql`r."replyStatus"::text = ${input.status}` : Prisma.sql`TRUE`}
      AND ${input.reviewId ? Prisma.sql`r."replyId" = ${input.reviewId}::uuid` : Prisma.sql`TRUE`}`;
    const totals = await tx.$queryRaw<{ total: bigint }[]>(Prisma.sql`SELECT COUNT(*) AS "total" FROM ${relation}`);
    if (input.reviewId && totals[0]!.total === 0n) throw missing();
    const rows = await tx.$queryRaw<ReviewRow[]>(page(Prisma.sql`SELECT * FROM ${relation}`, input, true));
    const items: AdminReviewReply[] = rows.map(row => ({ ...privateReply(row, "ADMIN", true)!, type: "REVIEW_REPLY", parent: reference(row),
      store: { id: row.storeId, name: row.storeName, slug: row.storeSlug }, product: row.productId ? { id: row.productId, name: row.productName! } : null,
      author: { id: row.repliedByUserId!, name: authorName({ displayName: row.replyDisplayName, firstName: row.replyFirstName }) } }));
    return { items, pagination: pagination({ page: input.page, pageSize: input.pageSize }, Number(totals[0]!.total)) };
  });
}
type EligibilityRow = { productId: string; productName: string; verifiedOrderItemId: string; reviewId: string | null; reviewStatus: ReviewStatus | null; reviewVersion: number | null };
function existing(type: ReviewType, id: string | null, status: ReviewStatus | null, version: number | null): ReviewReference | null {
  return id ? { type, id, status: status!, version: version! } : null;
}
function eligibility(active: boolean, eligibleStatus: boolean, review: ReviewReference | null, product: boolean) {
  const reason = review ? review.status === "USER_DELETED" ? "USER_DELETED" : "ALREADY_EXISTS"
    : !active ? "ACCOUNT_BLOCKED" : !eligibleStatus ? product ? "ORDER_NOT_COMPLETED" : "ORDER_NOT_ELIGIBLE" : null;
  return { eligible: reason === null, reason, existing: review };
}
/** Owned immutable basis, one set query for distinct products and their lifetime slots. */
export function getReviewEligibility(context: IdentityContext, storeOrderId: string): Promise<ReviewEligibility> {
  return snapshot(async tx => {
    const user = await reviewIdentity(tx, context, "BUYER", false);
    const order = await tx.storeOrder.findFirst({ where: { id: storeOrderId, buyerId: context.actorId },
      select: { id: true, status: true, storeId: true, store: { select: { name: true } } } });
    if (!order) throw missing();
    const rows = await tx.$queryRaw<EligibilityRow[]>`SELECT DISTINCT ON (i."productId") i."productId", i."productName", i."id" AS "verifiedOrderItemId",
      r."id" AS "reviewId", r."status" AS "reviewStatus", r."version" AS "reviewVersion"
      FROM "OrderItem" i LEFT JOIN "ProductReview" r ON r."productId" = i."productId" AND r."userId" = ${context.actorId}::uuid
      WHERE i."storeOrderId" = ${order.id}::uuid ORDER BY i."productId" ASC, i."id" ASC LIMIT 200`;
    const storeReview = (await tx.$queryRaw<{ id: string; status: ReviewStatus; version: number }[]>`
      SELECT "id", "status", "version" FROM "StoreReview" WHERE "storeOrderId" = ${order.id}::uuid AND "userId" = ${context.actorId}::uuid`)[0];
    return { storeOrderId: order.id, orderStatus: order.status,
      products: rows.map(row => ({ productId: row.productId, productName: row.productName, verifiedOrderItemId: row.verifiedOrderItemId,
        ...eligibility(user.status === "ACTIVE", order.status === "COMPLETED", existing("PRODUCT_REVIEW", row.reviewId, row.reviewStatus, row.reviewVersion), true) })),
      store: { storeId: order.storeId, storeName: order.store.name,
        ...eligibility(user.status === "ACTIVE", ["COMPLETED", "REFUNDED"].includes(order.status),
          storeReview ? { ...storeReview, type: "STORE_REVIEW" } : null, false) } };
  });
}
