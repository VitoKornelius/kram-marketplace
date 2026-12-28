import type { ReviewType } from "@marketplace/shared";
import { Prisma } from "../generated/prisma/client.js";
import { db } from "../db.js";
import { ApiError } from "../errors.js";
import { identity, lockIds, type IdentityContext, type Tx } from "../checkout/locks.js";
import { loadReview, table, type ReviewRow, type Scope } from "./data.js";

export const missing = () => new ApiError(404, "RESOURCE_NOT_FOUND", "Відгук, відповідь або замовлення не знайдено.");
export const conflict = (code: string, message: string): never => { throw new ApiError(409, code, message); };
export async function reviewIdentity(tx: Pick<Tx, "user" | "authSession" | "$queryRaw">, context: IdentityContext, scope: Scope, active = true) {
  const user = await identity(tx, context, active || scope === "ADMIN");
  if (scope === "ADMIN") {
    const role = await tx.user.findUnique({ where: { id: context.actorId }, select: { role: true } });
    if (role?.role !== "ADMIN") throw new ApiError(403, "FORBIDDEN", "Недостатньо прав для цієї дії.");
  }
  return user;
}
export function visible(row: ReviewRow | undefined, context: IdentityContext, scope: Scope, authoring = true): ReviewRow {
  if (!row || (scope === "BUYER" && row.userId !== context.actorId) || (scope === "SELLER" && row.ownerId !== context.actorId)) throw missing();
  if (authoring && scope === "SELLER" && row.storeStatus !== "ACTIVE")
    throw new ApiError(403, "STORE_NOT_ACTIVE", "Відповідати можна лише від активного магазину.");
  return row;
}
/** Replay preflight deliberately excludes mutable status and version. */
export async function preflightReview(context: IdentityContext, type: ReviewType, id: string, scope: Scope) {
  await reviewIdentity(db, context, scope);
  return visible(await loadReview(db, type, id), context, scope);
}
export async function replyReference(tx: Pick<Tx, "$queryRaw">, id: string) {
  const row = (await tx.$queryRaw<{ productReviewId: string | null; storeReviewId: string | null }[]>`
    SELECT "productReviewId", "storeReviewId" FROM "ReviewReply" WHERE "id" = ${id}::uuid`)[0];
  if (!row) throw missing();
  return row.productReviewId ? { type: "PRODUCT_REVIEW" as const, id: row.productReviewId }
    : { type: "STORE_REVIEW" as const, id: row.storeReviewId! };
}
export async function preflightReply(context: IdentityContext, id: string, scope: Scope) {
  await reviewIdentity(db, context, scope);
  const ref = await replyReference(db, id);
  visible(await loadReview(db, ref.type, ref.id), context, scope);
  return ref;
}
export async function lockReview(tx: Tx, context: IdentityContext, type: ReviewType, id: string, scope: Scope, replyId?: string) {
  const ref = visible(await loadReview(tx, type, id), context, scope);
  await lockIds(tx, "User", [context.actorId, ref.userId, ref.ownerId, ...(ref.repliedByUserId ? [ref.repliedByUserId] : [])], "NO KEY UPDATE");
  await reviewIdentity(tx, context, scope);
  await lockIds(tx, "Store", [ref.storeId], "SHARE");
  if (ref.productId) await lockIds(tx, "Product", [ref.productId], "SHARE");
  await tx.$queryRaw(Prisma.sql`SELECT "id" FROM ${table(type)} WHERE "id" = ${id}::uuid FOR UPDATE`);
  if (replyId) await tx.$queryRaw`SELECT "id" FROM "ReviewReply" WHERE "id" = ${replyId}::uuid FOR UPDATE`;
  const row = visible(await loadReview(tx, type, id), context, scope);
  if (row.userId !== ref.userId || row.ownerId !== ref.ownerId || row.storeId !== ref.storeId || row.productId !== ref.productId)
    throw new Error("Review immutable identity changed");
  if (replyId && (row.replyId !== replyId || row.replyStoreId !== row.storeId)) throw missing();
  await reviewIdentity(tx, context, scope);
  return row;
}
export type CreationReference = { storeOrderId: string; buyerId: string; storeId: string; ownerId: string;
  orderStatus: string; productId: string | null; verifiedOrderItemId: string | null };
export type CreationTarget = { type: "PRODUCT_REVIEW"; productId: string; verifiedOrderItemId: string }
  | { type: "STORE_REVIEW"; storeOrderId: string };
async function creationReference(tx: Pick<Tx, "$queryRaw">, context: IdentityContext, target: CreationTarget): Promise<CreationReference> {
  const rows = target.type === "PRODUCT_REVIEW"
    ? await tx.$queryRaw<CreationReference[]>`SELECT o."id" AS "storeOrderId", o."buyerId", o."storeId", s."ownerId",
        o."status"::text AS "orderStatus", i."productId", i."id" AS "verifiedOrderItemId"
        FROM "OrderItem" i JOIN "StoreOrder" o ON o."id" = i."storeOrderId"
        JOIN "Store" s ON s."id" = o."storeId" JOIN "Product" p ON p."id" = i."productId" AND p."storeId" = o."storeId"
        WHERE i."id" = ${target.verifiedOrderItemId}::uuid AND i."productId" = ${target.productId}::uuid AND o."buyerId" = ${context.actorId}::uuid`
    : await tx.$queryRaw<CreationReference[]>`SELECT o."id" AS "storeOrderId", o."buyerId", o."storeId", s."ownerId",
        o."status"::text AS "orderStatus", NULL::uuid AS "productId", NULL::uuid AS "verifiedOrderItemId"
        FROM "StoreOrder" o JOIN "Store" s ON s."id" = o."storeId"
        WHERE o."id" = ${target.storeOrderId}::uuid AND o."buyerId" = ${context.actorId}::uuid`;
  if (!rows[0]) throw missing();
  return rows[0];
}
export async function preflightCreation(context: IdentityContext, target: CreationTarget) {
  await reviewIdentity(db, context, "BUYER");
  return creationReference(db, context, target);
}
export async function lockCreation(tx: Tx, context: IdentityContext, target: CreationTarget) {
  const ref = await creationReference(tx, context, target);
  await lockIds(tx, "User", [context.actorId, ref.buyerId, ref.ownerId], "NO KEY UPDATE");
  await reviewIdentity(tx, context, "BUYER");
  await lockIds(tx, "StoreOrder", [ref.storeOrderId], "SHARE");
  await lockIds(tx, "Store", [ref.storeId], "SHARE");
  if (ref.productId) await lockIds(tx, "Product", [ref.productId], "SHARE");
  const current = await creationReference(tx, context, target);
  if (current.storeOrderId !== ref.storeOrderId || current.buyerId !== ref.buyerId || current.storeId !== ref.storeId
    || current.ownerId !== ref.ownerId || current.productId !== ref.productId) throw new Error("Review creation identity changed");
  await reviewIdentity(tx, context, "BUYER");
  if (target.type === "PRODUCT_REVIEW" ? current.orderStatus !== "COMPLETED" : !["COMPLETED", "REFUNDED"].includes(current.orderStatus))
    conflict("REVIEW_NOT_ELIGIBLE", "Статус замовлення ще не дозволяє залишити цей відгук.");
  return current;
}
