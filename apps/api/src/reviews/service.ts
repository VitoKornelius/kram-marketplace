import { randomUUID } from "node:crypto";
import type { CreateProductReviewInput, CreateStoreReviewInput, CreateReviewReplyInput, EditProductReviewInput, EditStoreReviewInput,
  EditReviewReplyInput, ReviewMutationReceipt, ReviewStatus, ReviewTargetType, ReviewType } from "@marketplace/shared";
import { Prisma } from "../generated/prisma/client.js";
import { runIdempotentOperation } from "../common/idempotency.js";
import { canAdvance, dbNow, type OperationContext, type Tx } from "../checkout/locks.js";
import { type ReviewRow, replyKey, table } from "./data.js";
import { conflict, lockCreation, lockReview, preflightCreation, preflightReply, preflightReview } from "./locks.js";

type Action = ReviewMutationReceipt["action"];
function operation(context: OperationContext, name: string, payload: unknown, execute: (tx: Tx) => Promise<{ status: number; body: unknown }>) {
  return runIdempotentOperation({ actorUserId: context.actorId, key: context.key, requestId: context.requestId,
    scope: `reviews.${name}`, payload, execute });
}
function receipt(type: ReviewTargetType, id: string, version: number, status: ReviewStatus, action: Action, now: Date, changed = true) {
  const data: ReviewMutationReceipt = { type, id, version, status, action, changed, occurredAt: now.toISOString() };
  return { status: action === "CREATE" ? 201 : 200, body: { data } };
}
function version(current: number, expected: number) {
  if (current !== expected) conflict("VERSION_CONFLICT", "Відгук уже змінено. Оновіть сторінку.");
}
const unavailable = () => conflict("STATUS_CONFLICT", "Поточний стан не дозволяє цю дію.");
async function notice(tx: Tx, parent: { id: string; type: ReviewType }, recipientId: string, context: "BUYER" | "SELLER",
  event: string, targetId: string, nextVersion: number, now: Date, reason?: string) {
  const url = context === "BUYER" ? "/account/reviews" : "/seller/reviews";
  const moderation = event.endsWith("_HIDE") || event.endsWith("_RESTORE");
  await tx.notification.create({ data: { recipientUserId: recipientId, context, type: event,
    title: moderation ? "Рішення щодо відгуку" : event === "REVIEW_REPLY_CREATE" ? "Магазин відповів на відгук" : "Новий відгук покупця",
    body: reason ?? (event === "REVIEW_REPLY_CREATE" ? "Перегляньте офіційну відповідь магазину." : "Покупець залишив підтверджений відгук."),
    entityType: parent.type, entityId: parent.id, actionUrl: `${url}?type=${parent.type}&reviewId=${parent.id}`,
    metadata: { schemaVersion: 1, action: event, reviewType: parent.type, reviewId: parent.id,
      ...(targetId !== parent.id ? { replyId: targetId } : {}), version: nextVersion, ...(reason ? { reason } : {}) },
    deduplicationKey: `${event}:${targetId}:${nextVersion}:${context}:${recipientId}`, createdAt: now } });
}
export async function createProductReview(context: OperationContext, productId: string, input: CreateProductReviewInput) {
  const target = { type: "PRODUCT_REVIEW" as const, productId, verifiedOrderItemId: input.verifiedOrderItemId };
  await preflightCreation(context, target);
  return operation(context, "product.create", { productId, ...input }, async tx => {
    const ref = await lockCreation(tx, context, target), now = await dbNow(tx), id = randomUUID();
    // DO NOTHING avoids aborting the transaction before the stable rejection is cached.
    const inserted = await tx.$queryRaw<{ id: string }[]>`INSERT INTO "ProductReview"
      ("id", "userId", "productId", "verifiedOrderItemId", "rating", "comment", "status", "version", "createdAt", "updatedAt")
      VALUES (${id}::uuid, ${context.actorId}::uuid, ${productId}::uuid, ${input.verifiedOrderItemId}::uuid,
        ${input.rating}, ${input.comment ?? ""}, 'PUBLISHED', 0, ${now}, ${now}) ON CONFLICT DO NOTHING RETURNING "id"`;
    if (!inserted.length) conflict("REVIEW_ALREADY_EXISTS", "Відгук для цього товару вже існує, навіть якщо його приховано або видалено.");
    await notice(tx, { id, type: "PRODUCT_REVIEW" }, ref.ownerId, "SELLER", "PRODUCT_REVIEW_CREATE", id, 0, now);
    return receipt("PRODUCT_REVIEW", id, 0, "PUBLISHED", "CREATE", now);
  });
}
export async function createStoreReview(context: OperationContext, storeOrderId: string, input: CreateStoreReviewInput) {
  const target = { type: "STORE_REVIEW" as const, storeOrderId };
  await preflightCreation(context, target);
  return operation(context, "store.create", { storeOrderId, ...input }, async tx => {
    const ref = await lockCreation(tx, context, target), now = await dbNow(tx), id = randomUUID();
    const inserted = await tx.$queryRaw<{ id: string }[]>`INSERT INTO "StoreReview"
      ("id", "userId", "storeId", "storeOrderId", "overallRating", "communicationRating", "processingSpeedRating", "serviceRating",
        "comment", "status", "version", "createdAt", "updatedAt")
      VALUES (${id}::uuid, ${context.actorId}::uuid, ${ref.storeId}::uuid, ${storeOrderId}::uuid, ${input.overallRating},
        ${input.communicationRating}, ${input.processingSpeedRating}, ${input.serviceRating}, ${input.comment ?? ""}, 'PUBLISHED', 0, ${now}, ${now})
      ON CONFLICT DO NOTHING RETURNING "id"`;
    if (!inserted.length) conflict("REVIEW_ALREADY_EXISTS", "Відгук для цього замовлення вже існує, навіть якщо його приховано або видалено.");
    await notice(tx, { id, type: "STORE_REVIEW" }, ref.ownerId, "SELLER", "STORE_REVIEW_CREATE", id, 0, now);
    return receipt("STORE_REVIEW", id, 0, "PUBLISHED", "CREATE", now);
  });
}
const contentFields = ["rating", "overallRating", "communicationRating", "processingSpeedRating", "serviceRating", "comment"] as const;
export async function editReview(context: OperationContext, type: ReviewType, id: string, input: EditProductReviewInput | EditStoreReviewInput) {
  await preflightReview(context, type, id, "BUYER");
  return operation(context, "edit", { type, id, ...input }, async tx => {
    const row = await lockReview(tx, context, type, id, "BUYER");
    version(row.version, input.expectedVersion);
    if (row.status === "USER_DELETED") unavailable();
    const values = input as Partial<Record<(typeof contentFields)[number], string | number>>;
    const changes = contentFields.filter(key => values[key] !== undefined && values[key] !== row[key]);
    const now = await dbNow(tx);
    if (!changes.length) return receipt(type, id, row.version, row.status, "EDIT", now, false);
    canAdvance(row.version);
    const assignments = changes.map(key => Prisma.sql`${Prisma.raw(`"${key}"`)} = ${values[key]!}`);
    await tx.$executeRaw(Prisma.sql`UPDATE ${table(type)} SET ${Prisma.join(assignments)}, "version" = "version" + 1,
      "editedAt" = ${now}, "updatedAt" = ${now} WHERE "id" = ${id}::uuid`);
    return receipt(type, id, row.version + 1, row.status, "EDIT", now);
  });
}
export async function deleteReview(context: OperationContext, type: ReviewType, id: string, expectedVersion: number) {
  await preflightReview(context, type, id, "BUYER");
  return operation(context, "delete", { type, id, expectedVersion }, async tx => {
    const row = await lockReview(tx, context, type, id, "BUYER");
    version(row.version, expectedVersion);
    if (row.status === "USER_DELETED") unavailable();
    canAdvance(row.version);
    const now = await dbNow(tx);
    await tx.$executeRaw(Prisma.sql`UPDATE ${table(type)} SET "status" = 'USER_DELETED', "version" = "version" + 1,
      "updatedAt" = ${now} WHERE "id" = ${id}::uuid`);
    return receipt(type, id, row.version + 1, "USER_DELETED", "DELETE", now);
  });
}
export async function createReply(context: OperationContext, input: CreateReviewReplyInput) {
  const type = input.productReviewId ? "PRODUCT_REVIEW" : "STORE_REVIEW", id = input.productReviewId ?? input.storeReviewId!;
  await preflightReview(context, type, id, "SELLER");
  return operation(context, "reply.create", input, async tx => {
    const row = await lockReview(tx, context, type, id, "SELLER");
    if (row.status !== "PUBLISHED") unavailable();
    if (row.replyId) conflict("REVIEW_REPLY_ALREADY_EXISTS", "Офіційна відповідь уже існує. Її можна редагувати.");
    const now = await dbNow(tx), replyId = randomUUID();
    const inserted = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`INSERT INTO "ReviewReply"
      ("id", "storeId", "repliedByUserId", ${replyKey(type)}, "content", "status", "version", "createdAt", "updatedAt")
      VALUES (${replyId}::uuid, ${row.storeId}::uuid, ${context.actorId}::uuid, ${id}::uuid, ${input.content}, 'PUBLISHED', 0, ${now}, ${now})
      ON CONFLICT DO NOTHING RETURNING "id"`);
    if (!inserted.length) conflict("REVIEW_REPLY_ALREADY_EXISTS", "Офіційна відповідь уже існує. Її можна редагувати.");
    await notice(tx, { type, id }, row.userId, "BUYER", "REVIEW_REPLY_CREATE", replyId, 0, now);
    return receipt("REVIEW_REPLY", replyId, 0, "PUBLISHED", "CREATE", now);
  });
}
export async function editReply(context: OperationContext, id: string, input: EditReviewReplyInput) {
  const parent = await preflightReply(context, id, "SELLER");
  return operation(context, "reply.edit", { id, ...input }, async tx => {
    const row = await lockReview(tx, context, parent.type, parent.id, "SELLER", id);
    version(row.replyVersion!, input.expectedVersion);
    if (row.status !== "PUBLISHED") unavailable();
    const now = await dbNow(tx);
    if (row.replyContent === input.content) return receipt("REVIEW_REPLY", id, row.replyVersion!, row.replyStatus!, "EDIT", now, false);
    canAdvance(row.replyVersion!);
    await tx.$executeRaw`UPDATE "ReviewReply" SET "content" = ${input.content}, "version" = "version" + 1,
      "editedAt" = ${now}, "updatedAt" = ${now} WHERE "id" = ${id}::uuid`;
    return receipt("REVIEW_REPLY", id, row.replyVersion! + 1, row.replyStatus!, "EDIT", now);
  });
}
async function audit(tx: Tx, context: OperationContext, row: ReviewRow, reply: boolean, action: "HIDE" | "RESTORE", reason: string, now: Date) {
  const before = reply ? { status: row.replyStatus!, version: row.replyVersion!, moderatedAt: row.replyModeratedAt?.toISOString() ?? null,
    moderatedByAdminId: row.replyModeratedByAdminId, moderationReason: row.replyModerationReason }
    : { status: row.status, version: row.version, moderatedAt: row.moderatedAt?.toISOString() ?? null,
      moderatedByAdminId: row.moderatedByAdminId, moderationReason: row.moderationReason };
  const entityType = reply ? "REVIEW_REPLY" : row.type, id = reply ? row.replyId! : row.id;
  const auditRow = await tx.adminAuditLog.create({ data: { adminId: context.actorId, requestId: context.requestId, action: `${entityType}_${action}`,
    entityType, entityId: id, reason, createdAt: now, metadata: { schemaVersion: 1, parentType: row.type, parentId: row.id,
      storeId: row.storeId, productId: row.productId, before,
      after: { status: action === "HIDE" ? "HIDDEN" : "PUBLISHED", version: before.version + 1,
        moderatedAt: now.toISOString(), moderatedByAdminId: context.actorId, moderationReason: reason } } } });
  const parent = { type: row.type, id: row.id };
  if (!reply) await notice(tx, parent, row.userId, "BUYER", `${entityType}_${action}`, id, before.version + 1, now, reason);
  await notice(tx, parent, row.ownerId, "SELLER", `${entityType}_${action}`, id, before.version + 1, now, reason);
  return auditRow.id;
}
/** No locks acquired here: lockReview must have completed before applying. */
export async function applyReviewModeration(tx: Tx, context: OperationContext, row: ReviewRow,
  input: { expectedVersion: number; reason: string }, action: "HIDE" | "RESTORE") {
  const { type, id } = row;
  version(row.version, input.expectedVersion);
  if (row.status !== (action === "HIDE" ? "PUBLISHED" : "HIDDEN")) unavailable();
  canAdvance(row.version);
  const now = await dbNow(tx), status = action === "HIDE" ? "HIDDEN" : "PUBLISHED";
  await tx.$executeRaw(Prisma.sql`UPDATE ${table(type)} SET "status" = ${status}::"ReviewStatus", "version" = "version" + 1,
    "moderatedAt" = ${now}, "moderatedByAdminId" = ${context.actorId}::uuid, "moderationReason" = ${input.reason}, "updatedAt" = ${now}
    WHERE "id" = ${id}::uuid`);
  const auditId = await audit(tx, context, row, false, action, input.reason, now);
  return { auditId, version: row.version + 1, result: receipt(type, id, row.version + 1, status, action, now) };
}
/** No locks acquired here: lockReview including the reply must have completed. */
export async function applyReplyModeration(tx: Tx, context: OperationContext, row: ReviewRow,
  input: { expectedVersion: number; reason: string }, action: "HIDE" | "RESTORE") {
  const id = row.replyId!;
  version(row.replyVersion!, input.expectedVersion);
  if (row.replyStatus !== (action === "HIDE" ? "PUBLISHED" : "HIDDEN") || (action === "RESTORE" && row.status !== "PUBLISHED")) unavailable();
  canAdvance(row.replyVersion!);
  const now = await dbNow(tx), status = action === "HIDE" ? "HIDDEN" : "PUBLISHED";
  await tx.$executeRaw`UPDATE "ReviewReply" SET "status" = ${status}::"ReviewReplyStatus", "version" = "version" + 1,
    "moderatedAt" = ${now}, "moderatedByAdminId" = ${context.actorId}::uuid, "moderationReason" = ${input.reason}, "updatedAt" = ${now}
    WHERE "id" = ${id}::uuid`;
  const auditId = await audit(tx, context, row, true, action, input.reason, now);
  return { auditId, version: row.replyVersion! + 1, result: receipt("REVIEW_REPLY", id, row.replyVersion! + 1, status, action, now) };
}
export async function moderateReview(context: OperationContext, type: ReviewType, id: string,
  input: { expectedVersion: number; reason: string }, action: "HIDE" | "RESTORE") {
  await preflightReview(context, type, id, "ADMIN");
  return operation(context, "moderate", { type, id, action, ...input }, async tx => {
    const row = await lockReview(tx, context, type, id, "ADMIN");
    return (await applyReviewModeration(tx, context, row, input, action)).result;
  });
}
export async function moderateReply(context: OperationContext, id: string,
  input: { expectedVersion: number; reason: string }, action: "HIDE" | "RESTORE") {
  const parent = await preflightReply(context, id, "ADMIN");
  return operation(context, "reply.moderate", { id, action, ...input }, async tx => {
    const row = await lockReview(tx, context, parent.type, parent.id, "ADMIN", id);
    return (await applyReplyModeration(tx, context, row, input, action)).result;
  });
}
