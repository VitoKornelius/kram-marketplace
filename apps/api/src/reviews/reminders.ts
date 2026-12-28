import type { Prisma } from "../generated/prisma/client.js";

/** Called by the transaction that has just completed this order. No backfill on reads. */
export async function ensureReviewReminder(tx: Prisma.TransactionClient, orderId: string, buyerId: string, now: Date) {
  await tx.notification.createMany({ data: [{
    recipientUserId: buyerId, context: "BUYER", type: "REVIEW_REMINDER",
    title: "Поділіться враженнями від покупки",
    body: "Замовлення завершено. Ви можете оцінити придбані товари й роботу магазину.",
    entityType: "STORE_ORDER", entityId: orderId, actionUrl: `/orders/${orderId}`,
    metadata: { schemaVersion: 1, storeOrderId: orderId }, createdAt: now,
    deduplicationKey: `STORE_ORDER:${orderId}:REVIEW_REMINDER:${buyerId}`,
  }], skipDuplicates: true });
}
