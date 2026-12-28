import type { PrivateReview, PrivateReviewReply, PublicProductReview, PublicStoreReview, ReviewAction, ReviewReference,
  ReviewReplyStatus, ReviewStatus, ReviewType, StoreReviewScores } from "@marketplace/shared";
import { Prisma } from "../generated/prisma/client.js";
import type { Tx } from "../checkout/locks.js";

export type Scope = "BUYER" | "SELLER" | "ADMIN";
export type ReviewRow = {
  id: string; type: ReviewType; userId: string; productId: string | null; productName: string | null;
  storeId: string; storeName: string; storeSlug: string; ownerId: string; storeStatus: string;
  storeOrderId: string; verifiedOrderItemId: string | null; rating: number | null;
  overallRating: number | null; communicationRating: number | null; processingSpeedRating: number | null; serviceRating: number | null;
  comment: string; status: ReviewStatus; version: number; createdAt: Date; updatedAt: Date; editedAt: Date | null;
  moderatedAt: Date | null; moderatedByAdminId: string | null; moderationReason: string | null;
  displayName: string | null; firstName: string | null;
  replyId: string | null; replyContent: string | null; replyStatus: ReviewReplyStatus | null; replyVersion: number | null;
  replyCreatedAt: Date | null; replyUpdatedAt: Date | null; replyEditedAt: Date | null; replyModeratedAt: Date | null;
  replyModeratedByAdminId: string | null; replyModerationReason: string | null; repliedByUserId: string | null; replyStoreId: string | null;
  replyDisplayName: string | null; replyFirstName: string | null;
};
export const table = (type: ReviewType) => type === "PRODUCT_REVIEW" ? Prisma.sql`"ProductReview"` : Prisma.sql`"StoreReview"`;
export const replyKey = (type: ReviewType) => type === "PRODUCT_REVIEW" ? Prisma.sql`"productReviewId"` : Prisma.sql`"storeReviewId"`;
/** Fixed joins hydrate one row per review, including the lifetime official reply. */
export function reviewSource(type: ReviewType): Prisma.Sql {
  return Prisma.sql`${table(type)} r
    ${type === "PRODUCT_REVIEW"
      ? Prisma.sql`JOIN "Product" p ON p."id" = r."productId"
        JOIN "OrderItem" item ON item."id" = r."verifiedOrderItemId"
        JOIN "Store" s ON s."id" = p."storeId"`
      : Prisma.sql`JOIN "Store" s ON s."id" = r."storeId"`}
    JOIN "User" u ON u."id" = r."userId"
    LEFT JOIN "ReviewReply" reply ON reply.${replyKey(type)} = r."id"
    LEFT JOIN "User" replyAuthor ON replyAuthor."id" = reply."repliedByUserId"`;
}
export function reviewColumns(type: ReviewType): Prisma.Sql {
  return Prisma.sql`r."id", ${type}::text AS "type", r."userId", r."comment", r."status", r."version", r."createdAt", r."updatedAt",
    r."editedAt", r."moderatedAt", r."moderatedByAdminId", r."moderationReason", u."displayName", u."firstName",
    s."id" AS "storeId", s."name" AS "storeName", s."slug" AS "storeSlug", s."ownerId", s."status"::text AS "storeStatus",
    ${type === "PRODUCT_REVIEW"
      ? Prisma.sql`r."productId", p."name" AS "productName", item."storeOrderId", r."verifiedOrderItemId", r."rating",
          NULL::integer AS "overallRating", NULL::integer AS "communicationRating", NULL::integer AS "processingSpeedRating", NULL::integer AS "serviceRating"`
      : Prisma.sql`NULL::uuid AS "productId", NULL::text AS "productName", r."storeOrderId", NULL::uuid AS "verifiedOrderItemId", NULL::integer AS "rating",
          r."overallRating", r."communicationRating", r."processingSpeedRating", r."serviceRating"`},
    reply."id" AS "replyId", reply."content" AS "replyContent", reply."status" AS "replyStatus", reply."version" AS "replyVersion",
    reply."createdAt" AS "replyCreatedAt", reply."updatedAt" AS "replyUpdatedAt", reply."editedAt" AS "replyEditedAt",
    reply."moderatedAt" AS "replyModeratedAt", reply."moderatedByAdminId" AS "replyModeratedByAdminId",
    reply."moderationReason" AS "replyModerationReason", reply."repliedByUserId", reply."storeId" AS "replyStoreId",
    replyAuthor."displayName" AS "replyDisplayName", replyAuthor."firstName" AS "replyFirstName"`;
}
export async function loadReview(tx: Pick<Tx, "$queryRaw">, type: ReviewType, id: string) {
  return (await tx.$queryRaw<ReviewRow[]>(Prisma.sql`SELECT ${reviewColumns(type)} FROM ${reviewSource(type)} WHERE r."id" = ${id}::uuid`))[0];
}
export function reference(row: ReviewRow): ReviewReference { return { id: row.id, type: row.type, status: row.status, version: row.version }; }
export const authorName = (row: Pick<ReviewRow, "displayName" | "firstName">): string => row.displayName?.trim() || row.firstName?.trim() || "Покупець";
const iso = (date: Date | null) => date?.toISOString() ?? null;
export function storeScores(row: ReviewRow): StoreReviewScores {
  return { overallRating: row.overallRating!, communicationRating: row.communicationRating!, processingSpeedRating: row.processingSpeedRating!, serviceRating: row.serviceRating! };
}
function publicBase(row: ReviewRow) {
  return { id: row.id, author: { name: authorName(row) }, comment: row.comment, verified: true as const,
    createdAt: row.createdAt.toISOString(), editedAt: iso(row.editedAt),
    reply: row.status === "PUBLISHED" && row.replyId && row.replyStatus === "PUBLISHED"
      ? { id: row.replyId, content: row.replyContent!, createdAt: row.replyCreatedAt!.toISOString(), editedAt: iso(row.replyEditedAt) } : null };
}
export function publicProduct(row: ReviewRow): PublicProductReview { return { ...publicBase(row), type: "PRODUCT_REVIEW", rating: row.rating! }; }
export function publicStore(row: ReviewRow): PublicStoreReview { return { ...publicBase(row), ...storeScores(row), type: "STORE_REVIEW" }; }
export function privateReply(row: ReviewRow, scope: Scope, active: boolean): PrivateReviewReply | null {
  if (!row.replyId) return null;
  const actions: PrivateReviewReply["actions"] = [];
  if (active && scope === "SELLER" && row.storeStatus === "ACTIVE" && row.status === "PUBLISHED") actions.push("EDIT");
  if (active && scope === "ADMIN") {
    if (row.replyStatus === "PUBLISHED") actions.push("HIDE");
    else if (row.status === "PUBLISHED") actions.push("RESTORE");
  }
  return { id: row.replyId, content: row.replyContent!, status: row.replyStatus!, version: row.replyVersion!,
    createdAt: row.replyCreatedAt!.toISOString(), editedAt: iso(row.replyEditedAt), moderatedAt: iso(row.replyModeratedAt),
    moderationReason: scope === "BUYER" ? null : row.replyModerationReason, actions,
    ...(scope === "ADMIN" ? { moderatedByAdminId: row.replyModeratedByAdminId } : {}) };
}
export function privateReview(row: ReviewRow, scope: Scope, active: boolean): PrivateReview {
  const actions: ReviewAction[] = [];
  if (active && row.status !== "USER_DELETED") {
    if (scope === "BUYER") actions.push("EDIT", "DELETE");
    if (scope === "SELLER" && row.storeStatus === "ACTIVE" && row.status === "PUBLISHED" && !row.replyId) actions.push("REPLY");
    if (scope === "ADMIN") actions.push(row.status === "PUBLISHED" ? "HIDE" : "RESTORE");
  }
  const tombstone = scope === "SELLER" && row.status === "USER_DELETED";
  return { ...reference(row), author: { name: authorName(row), ...(scope === "ADMIN" ? { id: row.userId } : {}) }, store: { id: row.storeId, name: row.storeName, slug: row.storeSlug },
    product: row.productId ? { id: row.productId, name: row.productName! } : null, storeOrderId: row.storeOrderId,
    verifiedOrderItemId: row.verifiedOrderItemId, verified: true, rating: tombstone ? null : row.rating,
    scores: tombstone || row.type !== "STORE_REVIEW" ? null : storeScores(row), comment: tombstone ? null : row.comment,
    createdAt: row.createdAt.toISOString(), editedAt: iso(row.editedAt), moderatedAt: iso(row.moderatedAt),
    moderationReason: row.moderationReason, actions, ...(scope === "ADMIN" ? { moderatedByAdminId: row.moderatedByAdminId } : {}),
    reply: scope === "BUYER" && (row.status !== "PUBLISHED" || row.replyStatus !== "PUBLISHED") ? null : privateReply(row, scope, active) };
}
