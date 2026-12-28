import type { ReportTargetType, ReportTarget, ReviewType } from "@marketplace/shared";
import { Prisma } from "../generated/prisma/client.js";
import { ApiError } from "../errors.js";
import { identity, lockIds, type IdentityContext, type OperationContext, type Tx } from "../checkout/locks.js";
import { visibleProductIdsStatement } from "../catalog/query.js";
import { loadReview, table, type ReviewRow } from "../reviews/data.js";
import { lockReview, replyReference } from "../reviews/locks.js";
import { lockStoreModeration, applyStoreModeration } from "../stores/service.js";
import { lockProductModeration, applyProductModeration } from "../products/service.js";
import { applyReviewModeration, applyReplyModeration } from "../reviews/service.js";

export const missing = () => new ApiError(404, "RESOURCE_NOT_FOUND", "Скаргу або її ціль не знайдено.");
export const targetColumn = { PRODUCT: "productId", STORE: "storeId", PRODUCT_REVIEW: "productReviewId",
  STORE_REVIEW: "storeReviewId", REVIEW_REPLY: "reviewReplyId", MESSAGE: "messageId" } as const;
export type TargetReference = { type: ReportTargetType; id: string; storeId: string; ownerId: string; authorId: string;
  users: string[]; productId: string | null; review: ReviewRow | null; status: string; version: number;
  label: string; url: string; publicVisible: boolean; sellerVisible: boolean; privateVisible?: boolean; conversationId?: string };

/** Read only discovery. None of these mutable facts may be checked before replay. */
export async function loadTarget(tx: Tx, type: ReportTargetType, id: string, actorId: string): Promise<TargetReference | null> {
  if (type === "MESSAGE") {
    // Never select text, attachments or sender profile for generic report summaries.
    const message = await tx.message.findUnique({ where: { id }, select: {
      id: true, type: true, senderType: true, senderUserId: true, conversationId: true,
      conversation: { select: { buyerId: true, storeId: true, store: { select: { ownerId: true } } } },
    } });
    if (!message || message.type !== "USER_CONTENT" || !message.senderUserId) return null;
    const { buyerId, storeId, store: { ownerId } } = message.conversation;
    if (buyerId === ownerId || (message.senderType !== "BUYER" && message.senderType !== "STORE")
      || message.senderUserId !== (message.senderType === "BUYER" ? buyerId : ownerId)) return null;
    const privateVisible = actorId === buyerId || actorId === ownerId;
    return { type, id, storeId, ownerId, authorId: message.senderUserId, users: [buyerId, ownerId],
      productId: null, review: null, status: "USER_CONTENT", version: 0,
      label: "Повідомлення в діалозі", url: `${actorId === ownerId ? "/seller" : ""}/messages/${message.conversationId}`,
      publicVisible: false, sellerVisible: false, privateVisible, conversationId: message.conversationId };
  }
  let review: ReviewRow | null = null, productId: string | null = type === "PRODUCT" ? id : null, storeId = type === "STORE" ? id : null;
  if (type === "PRODUCT_REVIEW" || type === "STORE_REVIEW" || type === "REVIEW_REPLY") {
    let parent: { type: ReviewType; id: string };
    if (type === "REVIEW_REPLY") {
      const reply = await tx.reviewReply.findUnique({ where: { id }, select: { productReviewId: true, storeReviewId: true } });
      if (!reply) return null;
      parent = reply.productReviewId ? { type: "PRODUCT_REVIEW", id: reply.productReviewId } : { type: "STORE_REVIEW", id: reply.storeReviewId! };
    } else parent = { type, id };
    review = await loadReview(tx, parent.type, parent.id) ?? null;
    if (!review || (type === "REVIEW_REPLY" && review.replyId !== id)) return null;
    productId = review.productId; storeId = review.storeId;
  }
  const product = productId ? await tx.product.findUnique({ where: { id: productId },
    select: { id: true, storeId: true, name: true, version: true, publicationStatus: true } }) : null;
  if (productId && !product) return null;
  storeId ??= product!.storeId;
  const store = await tx.store.findUnique({ where: { id: storeId },
    select: { id: true, ownerId: true, name: true, slug: true, status: true, version: true, owner: { select: { status: true } } } });
  if (!store) return null;
  let publicVisible = store.status === "ACTIVE" && store.owner.status === "ACTIVE";
  if (productId && publicVisible) publicVisible = (await tx.$queryRaw<{ id: string }[]>(visibleProductIdsStatement(store.id, [productId]))).length === 1;
  const publishedReview = !review || (review.status === "PUBLISHED" && (type !== "REVIEW_REPLY" || review.replyStatus === "PUBLISHED"));
  const sellerVisible = !!review && publishedReview && store.ownerId === actorId && store.status === "ACTIVE" && store.owner.status === "ACTIVE";
  publicVisible &&= publishedReview;
  const authorId = review ? type === "REVIEW_REPLY" ? review.repliedByUserId! : review.userId : store.ownerId;
  const users = [store.ownerId, ...(review ? [review.userId, ...(review.repliedByUserId ? [review.repliedByUserId] : [])] : [])];
  return { type, id, storeId: store.id, ownerId: store.ownerId, authorId, users, productId, review,
    status: review ? type === "REVIEW_REPLY" ? review.replyStatus! : review.status : product ? product.publicationStatus : store.status,
    version: review ? type === "REVIEW_REPLY" ? review.replyVersion! : review.version : product ? product.version : store.version,
    label: review ? type === "REVIEW_REPLY" ? "Відповідь магазину на відгук" : type === "PRODUCT_REVIEW" ? "Відгук про товар" : "Відгук про магазин" : product?.name ?? store.name,
    url: sellerVisible ? `/seller/reviews?type=${review!.type}&reviewId=${review!.id}` : productId ? `/products/${productId}` : `/store/${store.slug}${review ? "/reviews" : ""}`,
    publicVisible, sellerVisible };
}
export function targetDTO(type: ReportTargetType, id: string, ref: TargetReference | null, admin = false, reportId?: string): ReportTarget {
  const available = !!ref && (admin || ref.publicVisible || ref.sellerVisible || ref.privateVisible === true);
  if (type === "MESSAGE") return { type, id, available, label: available ? ref!.label : "Об’єкт скарги недоступний",
    url: !available ? null : admin ? reportId && ref!.conversationId
      ? `/admin/conversations/${ref!.conversationId}?reportId=${reportId}` : null : ref!.url };
  return { type, id, available, label: available ? ref!.label : "Об’єкт скарги недоступний", url: available ? admin
    ? type === "PRODUCT" ? `/admin/products/${id}` : type === "STORE" ? `/admin/stores/${id}`
      : `/admin/reviews?type=${type}&reviewId=${id}` : ref!.url : null };
}
export function canModerate(ref: TargetReference | null) {
  return !!ref && ref.status === (ref.type === "MESSAGE" ? "USER_CONTENT" : ref.review ? "PUBLISHED" : "ACTIVE");
}

/** Visibility checks serialize with content, store, owner and category changes. */
export async function lockCreationTarget(tx: Tx, context: IdentityContext, type: ReportTargetType, id: string) {
  const ref = await loadTarget(tx, type, id, context.actorId);
  if (!ref) throw missing();
  await lockIds(tx, "User", [context.actorId, ...ref.users], "NO KEY UPDATE");
  await identity(tx, context);
  await lockIds(tx, "Store", [ref.storeId], "SHARE");
  if (ref.productId) {
    await tx.$queryRaw`SELECT "id" FROM "Category" ORDER BY "id" FOR SHARE`;
    await lockIds(tx, "Product", [ref.productId], "SHARE");
  }
  if (ref.review) await tx.$queryRaw(Prisma.sql`SELECT "id" FROM ${table(ref.review.type)} WHERE "id" = ${ref.review.id}::uuid FOR SHARE`);
  if (type === "REVIEW_REPLY") await tx.$queryRaw`SELECT "id" FROM "ReviewReply" WHERE "id" = ${id}::uuid FOR SHARE`;
  await identity(tx, context);
  const current = await loadTarget(tx, type, id, context.actorId);
  if (!current || current.storeId !== ref.storeId || current.authorId !== ref.authorId || current.ownerId !== ref.ownerId
    || current.conversationId !== ref.conversationId) throw missing();
  return current;
}

/** Returns an apply closure with all target locks already held, before Report is locked. */
export async function lockModerationTarget(tx: Tx, context: OperationContext, ref: TargetReference) {
  if (ref.type === "MESSAGE") {
    // Caller already holds the complete sorted User lock set. Message is immutable;
    // Store SHARE freezes the ownership used by the subsequent target recheck.
    await lockIds(tx, "Store", [ref.storeId], "SHARE");
    return async (input: { expectedVersion: number; reason: string }) => {
      if (input.expectedVersion !== 0) throw new ApiError(409, "VERSION_CONFLICT", "Повідомлення має незмінну версію 0.");
      const audit = await tx.adminAuditLog.create({ data: { adminId: context.actorId, entityType: "MESSAGE", entityId: ref.id,
        action: "MESSAGE_VIOLATION_RECORDED", reason: input.reason, requestId: context.requestId,
        metadata: { schemaVersion: 1, conversationId: ref.conversationId!, messageId: ref.id } } });
      return { auditId: audit.id, version: 0 };
    };
  }
  if (ref.type === "STORE") {
    const locked = await lockStoreModeration(tx, context.actorId, ref.id);
    return (input: { expectedVersion: number; reason: string }) => applyStoreModeration(tx, context.actorId, locked, "block", input, context.requestId);
  }
  if (ref.type === "PRODUCT") {
    const locked = await lockProductModeration(tx, context, ref.id);
    return (input: { expectedVersion: number; reason: string }) => applyProductModeration(tx, context, locked, "block", input);
  }
  const parent = ref.type === "REVIEW_REPLY" ? await replyReference(tx, ref.id) : { type: ref.type, id: ref.id };
  const row = await lockReview(tx, context, parent.type, parent.id, "ADMIN", ref.type === "REVIEW_REPLY" ? ref.id : undefined);
  return (input: { expectedVersion: number; reason: string }) => ref.type === "REVIEW_REPLY"
    ? applyReplyModeration(tx, context, row, input, "HIDE") : applyReviewModeration(tx, context, row, input, "HIDE");
}
