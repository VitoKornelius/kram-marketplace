import { appendSystemMessage } from "../chat/service.js";
import type { ConfirmReceiptInput, FulfillmentReceipt, FulfillmentVersionInput, ShipOrderInput } from "@marketplace/shared";
import { ApiError } from "../errors.js";
import { runIdempotentOperation } from "../common/idempotency.js";
import { canAdvance, dbNow, type OperationContext, type Tx } from "../checkout/locks.js";
import { lockFulfillment, preflight } from "./locks.js";
import { assertPaidLineage, assertWorkflow, transitions, type Action } from "./state.js";
import { ensureReviewReminder } from "../reviews/reminders.js";

/** Only the Shipment carrier/tracking UNIQUE is a safe public collision. */
export function isTrackingCollision(error: unknown): boolean {
  let unique = false, known = false;
  const seen = new Set<object>();
  function visit(value: unknown) {
    if (!value || typeof value !== "object" || seen.has(value) || seen.size >= 16) return;
    seen.add(value);
    const item = value as Record<string, unknown>;
    if ([item.code, item.originalCode, item.sqlState].some(code => code === "P2002" || code === "23505")
      || item.kind === "UniqueConstraintViolation") unique = true;
    for (const field of ["constraint", "constraintName", "target", "index"]) {
      if (item[field] === "Shipment_carrier_tracking_unique") known = true;
    }
    // adapter-pg may report the exact unique fields instead of the index name.
    for (const field of ["target", "fields"]) {
      const fields = item[field];
      if (Array.isArray(fields) && fields.length === 2 && fields.includes("carrier") && fields.includes("trackingNumber")) known = true;
    }
    for (const field of ["meta", "cause", "driverAdapterError", "originalError", "constraint"]) visit(item[field]);
  }
  visit(error); return unique && known;
}
const notices = {
  CONFIRM: { type: "ORDER_CONFIRMED", title: "Магазин підтвердив замовлення", body: "Магазин прийняв ваше оплачене замовлення." },
  START_PROCESSING: { type: "ORDER_PROCESSING", title: "Замовлення готують", body: "Магазин розпочав підготовку товарів до відправлення." },
  SHIP: { type: "ORDER_SHIPPED", title: "Замовлення відправлено", body: "Перевізник і номер відправлення доступні в замовленні." },
  CONFIRM_RECEIPT: { type: "ORDER_COMPLETED", title: "Отримання підтверджено", body: "Ви підтвердили отримання товарів. Замовлення завершено; кошти в обліку передано продавцю." },
} as const;
async function notify(tx: Tx, orderId: string, historyId: string, recipientId: string, context: "BUYER" | "SELLER",
  notice: { type: string; title: string; body: string }, now: Date) {
  await tx.notification.create({ data: { recipientUserId: recipientId, context, ...notice, entityType: "STORE_ORDER", entityId: orderId,
    actionUrl: context === "BUYER" ? `/orders/${orderId}` : `/seller/orders/${orderId}`, createdAt: now,
    deduplicationKey: `FULFILLMENT:${orderId}:${historyId}:${context}:${recipientId}:${notice.type}` } });
}
async function perform(context: OperationContext, orderId: string, action: Action,
  input: FulfillmentVersionInput | ShipOrderInput | ConfirmReceiptInput) {
  await preflight(context, orderId, action);
  return runIdempotentOperation({ actorUserId: context.actorId, scope: `ORDER_${action}`, key: context.key,
    requestId: context.requestId, payload: { storeOrderId: orderId, ...input }, execute: async tx => {
      const order = await lockFulfillment(tx, context, orderId, action);
      assertPaidLineage(order);
      if (action !== "CONFIRM_RECEIPT" && !["ACTIVE", "BLOCKED"].includes(order.store.status))
        throw new ApiError(403, "STORE_NOT_ACTIVE", "Статус магазину не дозволяє виконання оплаченого замовлення.");
      // State and guards precede optimistic-version errors, so invalid intent never appears retryable as stale data.
      assertWorkflow(order, action);
      if (order.version !== input.expectedVersion) throw new ApiError(409, "VERSION_CONFLICT", "Замовлення змінилось. Оновіть сторінку перед дією.");
      canAdvance(order.version);
      if (action === "CONFIRM_RECEIPT") canAdvance(order.paymentAllocation.version);
      const now = await dbNow(tx), nextVersion = order.version + 1, transition = transitions[action];
      let shipment = order.shipment;
      if (action === "SHIP") {
        const shipping = input as ShipOrderInput;
        const data = { carrier: shipping.carrier, trackingNumber: shipping.trackingNumber, status: "SHIPPED" as const, shippedAt: now };
        try {
          shipment = shipment ? await tx.shipment.update({ where: { id: shipment.id }, data })
            : await tx.shipment.create({ data: { storeOrderId: order.id, ...data, createdAt: now } });
        } catch (error) {
          // The helper rolls back its business savepoint before persisting this terminal rejection.
          // Never issue a query in the aborted SQL transaction before throwing.
          if (isTrackingCollision(error)) throw new ApiError(409, "TRACKING_ALREADY_USED", "Це відправлення вже використано. Перевірте перевізника та номер.");
          throw error;
        }
      }
      if (action === "CONFIRM_RECEIPT") {
        if (!shipment?.shippedAt || now < shipment.shippedAt) throw new ApiError(409, "STATUS_CONFLICT", "Час відправлення не дозволяє підтвердити отримання.");
        shipment = await tx.shipment.update({ where: { id: shipment.id }, data: { status: "RECEIVED_CONFIRMED", receivedConfirmedAt: now } });
        await tx.paymentAllocation.update({ where: { id: order.paymentAllocation.id }, data: { status: "RELEASED", releasedAt: now, version: { increment: 1 } } });
        await tx.paymentAllocationStatusHistory.create({ data: { paymentAllocationId: order.paymentAllocation.id,
          fromStatus: "HELD", toStatus: "RELEASED", actorType: "BUYER", actorUserId: context.actorId,
          reason: "CONFIRM_RECEIPT", createdAt: now } });
      }
      await tx.storeOrder.update({ where: { id: order.id }, data: { status: transition.to, version: { increment: 1 },
        ...(action === "CONFIRM" ? { confirmedAt: now } : action === "START_PROCESSING" ? { processingAt: now }
          : action === "SHIP" ? { shippedAt: now } : { completedAt: now }) } });
      const event = await tx.orderStatusHistory.create({ data: { storeOrderId: order.id, fromStatus: transition.from, toStatus: transition.to,
        actorType: action === "CONFIRM_RECEIPT" ? "BUYER" : "STORE", actorUserId: context.actorId, reason: action, createdAt: now,
        metadata: { schemaVersion: 1, action, orderVersion: nextVersion,
          ...(action === "SHIP" ? { carrier: (input as ShipOrderInput).carrier, trackingNumber: (input as ShipOrderInput).trackingNumber } : {}),
          ...(action === "CONFIRM_RECEIPT" ? { acknowledgementVersion: 1 } : {}) } } });
      await notify(tx, order.id, event.id, order.buyerId, "BUYER", notices[action], now);
      if (action === "CONFIRM_RECEIPT") await notify(tx, order.id, event.id, order.store.ownerId, "SELLER",
        { type: "PAYMENT_RELEASED", title: "Покупець підтвердив отримання", body: "Замовлення завершено. кошти в обліку передано продавцю; це не банківська виплата." }, now);
      if (action === "CONFIRM_RECEIPT") await ensureReviewReminder(tx, order.id, order.buyerId, now);
      if (action === "CONFIRM" || action === "SHIP") await appendSystemMessage(tx, { storeOrderId: order.id,
        type: action === "CONFIRM" ? "ORDER_CONFIRMED" : "ORDER_SHIPPED", entityId: order.id, eventVersionOrId: event.id, occurredAt: now });
      const receipt: FulfillmentReceipt = { storeOrderId: order.id, status: transition.to, version: nextVersion, action,
        shipmentId: shipment?.id ?? null, shipmentStatus: shipment?.status ?? null,
        allocationStatus: action === "CONFIRM_RECEIPT" ? "RELEASED" : "HELD", occurredAt: now.toISOString() };
      return { status: 200, body: { data: receipt } };
    } });
}
export const confirmOrder = (context: OperationContext, id: string, input: FulfillmentVersionInput) => perform(context, id, "CONFIRM", input);
export const startProcessing = (context: OperationContext, id: string, input: FulfillmentVersionInput) => perform(context, id, "START_PROCESSING", input);
export const shipOrder = (context: OperationContext, id: string, input: ShipOrderInput) => perform(context, id, "SHIP", input);
export const confirmReceipt = (context: OperationContext, id: string, input: ConfirmReceiptInput) => perform(context, id, "CONFIRM_RECEIPT", input);
