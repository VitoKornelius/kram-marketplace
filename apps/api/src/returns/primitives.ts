import type { ResolutionContext } from "@marketplace/shared";
import type { CancellationReason, Dispute, OrderActorType, OrderCancellation, PaymentAllocationStatus, PaymentStatus, Prisma } from "../generated/prisma/client.js";
import { ApiError } from "../errors.js";
import { canAdvance, dbNow, lockIds, type OperationContext, type Tx } from "../checkout/locks.js";
import { assertPaidLineage } from "../fulfillment/state.js";
import { resolutionIdentity } from "../resolution/locks.js";
import { assertNotFuture, type ResolutionState } from "../resolution/state.js";
export const actorType = (scope: ResolutionContext): OrderActorType => scope === "SELLER" ? "STORE" : scope;
export const success = <T>(data: T, status = 200) => ({ status, body: { data } });
type Notice = { type: string; title: string; body: string };
export const notices = {
  cancelled: { type: "ORDER_CANCELLED", title: "Замовлення скасовано", body: "Оплачене замовлення скасовано. кошти в обліку повернуто покупцю." },
  refunded: { type: "PAYMENT_REFUNDED", title: "Повернення суми", body: "Повну вартість товарів цього замовлення повернуто у внутрішньому обліку. Це не банківська операція." },
  opened: { type: "DISPUTE_OPENED", title: "Відкрито спір", body: "Щодо оплаченого замовлення відкрито спір. Деталі й докази доступні у справі." },
  taken: { type: "DISPUTE_UNDER_REVIEW", title: "Спір на розгляді", body: "Адміністратор розпочав розгляд спору." },
  resolved: { type: "DISPUTE_RESOLVED", title: "Спір вирішено", body: "Адміністративне рішення та його пояснення доступні у справі." },
  evidence: { type: "DISPUTE_EVIDENCE_ADDED", title: "Додано доказ", body: "До спору додано новий доказ. Перегляньте оновлену справу." },
  completed: { type: "ORDER_COMPLETED", title: "Замовлення завершено за рішенням адміністратора", body: "Спір вирішено на користь магазину. Замовлення завершено адміністративним рішенням." },
  released: { type: "PAYMENT_RELEASED", title: "кошти в обліку передано продавцю", body: "Кошти передано продавцю за адміністративним рішенням. Це не банківська виплата." },
} satisfies Record<string, Notice>;
const cancellationReasons: Record<CancellationReason, string> = {
  BUYER_CHANGED_MIND: "Покупець передумав", BUYER_ORDER_MISTAKE: "Помилка під час оформлення замовлення",
  SELLER_OUT_OF_STOCK: "Товар відсутній у наявності", SELLER_ITEM_DAMAGED: "Товар пошкоджено",
  SELLER_CANNOT_FULFILL: "Продавець не може виконати замовлення", ADMIN_DECISION: "Рішення адміністратора", OTHER: "Інша причина",
};
export function cancellationNotice(cancellation: Pick<OrderCancellation, "reason" | "comment">): Notice {
  return { ...notices.cancelled, body: `${notices.cancelled.body} Причина: ${cancellationReasons[cancellation.reason]}.${cancellation.comment ? ` Пояснення: ${cancellation.comment}` : ""}` };
}
export async function notify(tx: Tx, entity: { id: string; type: "STORE_ORDER" | "DISPUTE" | "CHECKOUT_ORDER" | "RETURN_REQUEST" }, eventId: string,
  recipientId: string, scope: ResolutionContext, notice: Notice, now: Date) {
  const prefix = scope === "BUYER" ? "" : scope === "SELLER" ? "/seller" : "/admin";
  const resource = entity.type === "RETURN_REQUEST" ? "returns" : entity.type === "DISPUTE" ? "disputes" : entity.type === "CHECKOUT_ORDER" ? "checkout" : "orders";
  await tx.notification.create({ data: { recipientUserId: recipientId, context: scope, ...notice, entityType: entity.type,
    entityId: entity.id, actionUrl: `${prefix}/${resource}/${entity.id}`, createdAt: now,
    deduplicationKey: `RESOLUTION:${entity.id}:${eventId}:${scope}:${recipientId}:${notice.type}` } });
}
export async function parties(tx: Tx, order: ResolutionState, eventId: string, notice: Notice, now: Date, disputeId?: string) {
  const entity = { id: disputeId ?? order.id, type: disputeId ? "DISPUTE" as const : "STORE_ORDER" as const };
  await notify(tx, entity, eventId, order.buyerId, "BUYER", notice, now);
  await notify(tx, entity, eventId, order.store.ownerId, "SELLER", notice, now);
}
export async function adminQueue(tx: Tx, dispute: Dispute, eventId: string, notice: Notice, now: Date, assignedOnly = false) {
  const admins = await tx.user.findMany({ where: { role: "ADMIN", status: "ACTIVE",
    ...(assignedOnly && dispute.assignedAdminId ? { id: dispute.assignedAdminId } : {}) }, select: { id: true } });
  for (const admin of admins) await notify(tx, { id: dispute.id, type: "DISPUTE" }, eventId, admin.id, "ADMIN", notice, now);
}
export async function history(tx: Tx, order: ResolutionState, toStatus: ResolutionState["status"], context: OperationContext,
  scope: ResolutionContext, action: string, now: Date, link: { cancellationId?: string; disputeId?: string; returnId?: string; returnVersion?: number; disputeVersion?: number } = {}) {
  return tx.orderStatusHistory.create({ data: { storeOrderId: order.id, fromStatus: order.status, toStatus,
    actorType: actorType(scope), actorUserId: context.actorId, reason: action, createdAt: now,
    metadata: { schemaVersion: 1, action, orderVersion: order.version + 1, ...link } } });
}
export async function allocationHistory(tx: Tx, order: ResolutionState, toStatus: PaymentAllocationStatus, context: OperationContext,
  scope: ResolutionContext, action: string, now: Date) {
  const allocation = order.paymentAllocation!;
  await tx.paymentAllocationStatusHistory.create({ data: { paymentAllocationId: allocation.id, fromStatus: allocation.status,
    toStatus, actorType: actorType(scope), actorUserId: context.actorId, reason: action, createdAt: now } });
}
export async function audit(tx: Tx, context: OperationContext, action: string, entityType: "STORE_ORDER" | "DISPUTE" | "RETURN_REQUEST", entityId: string,
  reason: string, metadata: Prisma.InputJsonObject, now: Date) {
  await tx.adminAuditLog.create({ data: { adminId: context.actorId, requestId: context.requestId, action, entityType,
    entityId, reason, metadata, createdAt: now } });
}
/** Validate presence and every immutable sibling snapshot before deriving counts, including zero totals. */
export async function refundAggregate(tx: Tx, order: ResolutionState, siblings: ResolutionState[], refund = true) {
  const payment = order.checkoutOrder.successfulPayment!;
  const allocations = await tx.paymentAllocation.findMany({ where: { paymentId: payment.id } });
  if (!siblings.length || allocations.length !== siblings.length) throw new Error("Incomplete refund allocation set");
  for (const sibling of siblings) {
    assertPaidLineage(sibling);
    if (!allocations.some(value => value.id === sibling.paymentAllocation.id)) throw new Error("Refund allocation presence mismatch");
  }
  const refundedBefore = allocations.filter(value => value.status === "REFUNDED").length;
  const prior = refundedBefore === 0 ? "PAID" : refundedBefore === allocations.length ? "REFUNDED" : "PARTIALLY_REFUNDED";
  if (payment.status !== prior || order.paymentAllocation?.status === "REFUNDED") throw new Error("Inconsistent aggregate before refund");
  const next: PaymentStatus = refund ? refundedBefore + 1 === allocations.length ? "REFUNDED" : "PARTIALLY_REFUNDED" : prior;
  if (next !== payment.status) canAdvance(payment.version);
  return { id: payment.id, next, changed: next !== payment.status };
}
export async function restock(tx: Tx, order: ResolutionState, restoreId: string, context: OperationContext, scope: ResolutionContext, now: Date, kind: "CANCELLATION" | "RETURN" = "CANCELLATION", beforeWrite?: (now: Date) => Promise<void>) {
  const items = order.items;
  if (!items.length) throw new Error("Paid cancellation has no immutable order lines");
  await lockIds(tx, "Product", items.map(item => item.productId));
  await lockIds(tx, "ProductVariant", items.flatMap(item => item.variantId ? [item.variantId] : []));
  await resolutionIdentity(tx, context, scope);
  const products = await tx.product.findMany({ where: { id: { in: items.map(item => item.productId) } } });
  const variants = await tx.productVariant.findMany({ where: { id: { in: items.flatMap(item => item.variantId ? [item.variantId] : []) } } });
  const stocks = new Map<string, number>();
  for (const item of items) {
    const product = products.find(value => value.id === item.productId), variant = item.variantId ? variants.find(value => value.id === item.variantId) : null;
    if (!product || item.storeId !== order.storeId || product.storeId !== order.storeId || item.quantity <= 0
      || (item.variantId ? !variant || !product.hasVariants || variant.productId !== product.id || variant.storeId !== order.storeId
        : product.hasVariants || product.stockQuantity === null)) throw new Error("Historical stock target mismatch");
    const key = item.variantId ?? item.productId;
    if (!stocks.has(key)) stocks.set(key, variant ? variant.stockQuantity : product.stockQuantity!);
  }
  const final = new Map(stocks);
  for (const item of items) {
    const key = item.variantId ?? item.productId, value = final.get(key)! + item.quantity;
    if (!Number.isSafeInteger(value) || value > 2147483647) throw new ApiError(409, "STOCK_LIMIT_EXCEEDED", "Повернення товарів перевищує допустимий залишок.");
    final.set(key, value);
  }
  products.forEach(product => canAdvance(product.version));
  // The instant follows stock locks; no future timestamp is fabricated to repair historic facts.
  now = await dbNow(tx); assertNotFuture(order, now);
  if (beforeWrite) await beforeWrite(now);
  for (const item of items) {
    const key = item.variantId ?? item.productId, before = stocks.get(key)!, after = before + item.quantity;
    if (item.variantId) await tx.productVariant.update({ where: { id: item.variantId }, data: { stockQuantity: after } });
    else await tx.product.update({ where: { id: item.productId }, data: { stockQuantity: after } });
    await tx.inventoryMovement.create({ data: { storeId: order.storeId, productId: item.variantId ? null : item.productId,
      variantId: item.variantId, orderItemId: item.id, reason: kind === "RETURN" ? "RETURN_RESTOCK" : "ORDER_CANCELLATION", quantityBefore: before,
      quantityDelta: item.quantity, quantityAfter: after, actorUserId: context.actorId, createdAt: now,
      operationKey: `${kind === "RETURN" ? "return" : "cancellation"}:${restoreId}:${item.id}` } });
    stocks.set(key, after);
  }
  await tx.product.updateMany({ where: { id: { in: products.map(product => product.id) } }, data: { version: { increment: 1 } } });
  return now;
}

