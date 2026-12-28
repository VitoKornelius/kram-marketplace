import type { BuyerReceiptCapabilityDTO, OrderFulfillmentDTO, ReceiptBlockReason, SellerOrderAction, ShipmentDTO } from "@marketplace/shared";
import type { Prisma, Shipment } from "../generated/prisma/client.js";
import { ApiError } from "../errors.js";

export const fulfillmentInclude = { paymentAllocation: true, shipment: true, dispute: true,
  returnRequest: { include: { events: { orderBy: { returnVersion: "desc" }, take: 1 } } },
  checkoutOrder: { include: { successfulPayment: true } } } satisfies Prisma.StoreOrderInclude;
export type FulfillmentState = Prisma.StoreOrderGetPayload<{ include: typeof fulfillmentInclude }>;
export type Action = SellerOrderAction | "CONFIRM_RECEIPT";
export const transitions = {
  CONFIRM: { from: "PAID", to: "CONFIRMED" },
  START_PROCESSING: { from: "CONFIRMED", to: "PROCESSING" },
  SHIP: { from: "PROCESSING", to: "SHIPPED" },
  CONFIRM_RECEIPT: { from: "SHIPPED", to: "COMPLETED" },
} as const;
export const activeReturnStatuses = ["REQUESTED", "APPROVED", "RETURN_SHIPPED", "RETURN_RECEIVED"] as const;
export function hasActiveReturn(order: Pick<FulfillmentState, "returnRequest">) {
  return order.returnRequest !== null && activeReturnStatuses.some(status => status === order.returnRequest!.status);
}
/** A dispatched rejection is valid only with its immutable, precisely linked adjudication. */
export function deniedReturnTrace(order: FulfillmentState) {
  const child = order.returnRequest, dispute = order.dispute, allocation = order.paymentAllocation;
  if (!child || !dispute || !allocation || !hasPaidLineage(order) || child.status !== "REJECTED"
    || child.storeOrderId !== order.id || child.buyerId !== order.buyerId || child.storeId !== order.storeId
    || child.disputeId !== dispute.id || dispute.storeOrderId !== order.id || dispute.buyerId !== order.buyerId
    || dispute.storeId !== order.storeId || dispute.openedByUserId !== order.buyerId || dispute.status !== "RESOLVED"
    || !dispute.resolvedAt || !((dispute.decision === "BUYER" && dispute.returnRequired) || (dispute.decision === "STORE" && !dispute.returnRequired))
    || order.status !== "COMPLETED" || !order.completedAt || order.cancelledAt || order.refundedAt || !order.disputedAt
    || allocation.status !== "RELEASED" || !allocation.heldAt || !allocation.disputedAt || !allocation.releasedAt
    || allocation.refundedAt || allocation.paidOutAt || allocation.releasedAt.getTime() !== order.completedAt.getTime()
    || !child.approvedAt || !child.returnShippedAt || !child.returnCarrier?.trim() || !child.returnTrackingNumber?.trim()
    || !child.rejectedAt || child.returnReceivedAt || child.refundedAt || child.restockedAt || child.restockDecision !== "PENDING"
    || !hasMatchingShippedFacts(order)) return null;
  const event = child.events.find(value => value.returnVersion === child.version);
  const metadata = event?.metadata;
  if (!event || event.action !== "ADMIN_RETURN_DENIED" || event.actorType !== "ADMIN" || !event.actorUserId
    || event.fromStatus !== "RETURN_SHIPPED" || event.toStatus !== "REJECTED" || !event.reason?.trim()
    || event.reason !== child.decisionReason || event.createdAt.getTime() !== order.completedAt.getTime() || child.returnShippedAt > event.createdAt
    || !metadata || typeof metadata !== "object" || Array.isArray(metadata) || metadata.schemaVersion !== 1
    || metadata.disputeId !== dispute.id || metadata.disputeVersion !== dispute.version || metadata.orderVersion !== order.version
    || !["NOT_RECEIVED", "RECEIPT_NOT_PROVEN", "INVALID_TRACKING"].includes(String(metadata.finding))) return null;
  return { event, finding: metadata.finding as "NOT_RECEIVED" | "RECEIPT_NOT_PROVEN" | "INVALID_TRACKING" };
}
/** Only an ordinary, unfulfilled rejected/cancelled return is harmless to settlement. */
export function returnWorkflowBlock(order: Pick<FulfillmentState, "returnRequest">): "ACTIVE_RETURN" | "STATE_CONFLICT" | null {
  if (hasActiveReturn(order)) return "ACTIVE_RETURN";
  const child = order.returnRequest;
  if (child && (child.disputeId !== null || !["REJECTED", "CANCELLED"].includes(child.status)
    || child.returnCarrier !== null || child.returnTrackingNumber !== null || child.returnShippedAt !== null
    || child.returnReceivedAt !== null || child.refundedAt !== null || child.restockedAt !== null
    || child.restockDecision !== "PENDING")) return "STATE_CONFLICT";
  return null;
}
export function hasActiveDispute(order: Pick<FulfillmentState, "dispute">) {
  return order.dispute?.status === "OPEN" || order.dispute?.status === "UNDER_REVIEW";
}
/** Compare persisted identities and money, never recompute or repair a paid snapshot. */
export function hasPaidLineage(order: FulfillmentState): boolean {
  const checkout = order.checkoutOrder, payment = checkout.successfulPayment, allocation = order.paymentAllocation;
  return checkout.status === "PAID" && checkout.paidAt !== null && checkout.buyerId === order.buyerId
    && checkout.id === order.checkoutOrderId && checkout.currency === "UAH" && order.currency === "UAH"
    && payment !== null && payment.id === checkout.successfulPaymentId && payment.checkoutOrderId === checkout.id
    && payment.paidAt !== null && ["PAID", "PARTIALLY_REFUNDED", "REFUNDED"].includes(payment.status)
    && payment.currency === checkout.currency && payment.totalAmountMinor === checkout.totalAmountMinor
    && allocation !== null && allocation.paymentId === payment.id && allocation.checkoutOrderId === checkout.id
    && allocation.storeOrderId === order.id && allocation.storeId === order.storeId && allocation.currency === order.currency
    && allocation.grossAmountMinor === order.itemsSubtotalMinor && allocation.commissionRateBps === order.commissionRateBps
    && allocation.platformFeeMinor === order.platformFeeMinor && allocation.sellerAmountMinor === order.sellerAmountMinor;
}
export function assertPaidLineage(order: FulfillmentState): asserts order is FulfillmentState & { paymentAllocation: NonNullable<FulfillmentState["paymentAllocation"]> } {
  if (!hasPaidLineage(order)) throw new Error("Inconsistent paid fulfillment lineage");
}
export function shipmentDTO(shipment: Shipment | null): ShipmentDTO | null {
  return shipment ? { id: shipment.id, status: shipment.status, carrier: shipment.carrier, trackingNumber: shipment.trackingNumber,
    shippedAt: shipment.shippedAt?.toISOString() ?? null, receivedConfirmedAt: shipment.receivedConfirmedAt?.toISOString() ?? null } : null;
}
export function fulfillmentDTO(order: FulfillmentState): OrderFulfillmentDTO {
  return { version: order.version, confirmedAt: order.confirmedAt?.toISOString() ?? null,
    processingAt: order.processingAt?.toISOString() ?? null, shippedAt: order.shippedAt?.toISOString() ?? null,
    completedAt: order.completedAt?.toISOString() ?? null, shipment: shipmentDTO(order.shipment) };
}
export function hasMatchingShippedFacts(order: FulfillmentState): boolean {
  const shipment = order.shipment;
  return shipment !== null && shipment.storeOrderId === order.id && shipment.status === "SHIPPED"
    && shipment.shippedAt !== null && order.shippedAt !== null && shipment.shippedAt.getTime() === order.shippedAt.getTime()
    && shipment.receivedConfirmedAt === null && shipment.carrier !== null && shipment.carrier.trim().length > 0
    && shipment.trackingNumber !== null && shipment.trackingNumber.trim().length > 0;
}
/** All children are examined, including terminal rows that could contradict a held allocation. */
export function childBlock(order: FulfillmentState): Exclude<ReceiptBlockReason, "NOT_SHIPPED"> | null {
  if (hasActiveDispute(order)) return "ACTIVE_DISPUTE";
  if (order.returnRequest?.status === "REFUNDED") return "STATE_CONFLICT";
  if (order.dispute?.status === "RESOLVED") {
    if (order.dispute.decision === "BUYER" && order.dispute.returnRequired) return "ACTIVE_RETURN";
    // A resolved decision must already have produced its own terminal settlement.
    return "STATE_CONFLICT";
  }
  return returnWorkflowBlock(order);
}
export function workflowBlock(order: FulfillmentState, action: Action): ReceiptBlockReason | null {
  if (order.status !== transitions[action].from) return action === "CONFIRM_RECEIPT" ? "NOT_SHIPPED" : "STATE_CONFLICT";
  if (!hasPaidLineage(order) || order.paymentAllocation?.status !== "HELD"
    || order.checkoutOrder.successfulPayment?.status === "REFUNDED"
    || order.paymentAllocation.releasedAt !== null || order.paymentAllocation.refundedAt !== null || order.paymentAllocation.paidOutAt !== null
    || order.completedAt !== null || order.cancelledAt !== null || order.refundedAt !== null) return "STATE_CONFLICT";
  const child = childBlock(order); if (child) return child;
  if (action === "CONFIRM_RECEIPT") return hasMatchingShippedFacts(order) ? null : "STATE_CONFLICT";
  if (order.shippedAt !== null || (order.shipment !== null && (order.shipment.status !== "PENDING"
    || order.shipment.shippedAt !== null || order.shipment.receivedConfirmedAt !== null))) return "STATE_CONFLICT";
  if (action === "CONFIRM" && (order.confirmedAt !== null || order.processingAt !== null)) return "STATE_CONFLICT";
  if (action === "START_PROCESSING" && order.processingAt !== null) return "STATE_CONFLICT";
  return null;
}
export function assertWorkflow(order: FulfillmentState, action: Action) {
  const block = workflowBlock(order, action);
  if (block === "ACTIVE_DISPUTE") throw new ApiError(409, "ORDER_HAS_ACTIVE_DISPUTE", "Дія недоступна, доки триває спір щодо цього замовлення.");
  if (block === "ACTIVE_RETURN") throw new ApiError(409, "ORDER_HAS_ACTIVE_RETURN", "Дія недоступна, доки не завершено повернення цього замовлення.");
  if (block) throw new ApiError(409, "STATUS_CONFLICT", "Стан замовлення змінився або не дозволяє цю дію. Оновіть сторінку.");
}
export function receiptCapability(order: FulfillmentState): BuyerReceiptCapabilityDTO {
  const reason = workflowBlock(order, "CONFIRM_RECEIPT");
  const exhausted = order.version >= 2147483647 || (order.paymentAllocation?.version ?? 0) >= 2147483647;
  return { canConfirmReceipt: reason === null && !exhausted, receiptBlockReason: reason ?? (exhausted ? "STATE_CONFLICT" : null) };
}
export function sellerActions(order: FulfillmentState, storeStatus: string): SellerOrderAction[] {
  if (!["ACTIVE", "BLOCKED"].includes(storeStatus) || order.version >= 2147483647) return [];
  return (["CONFIRM", "START_PROCESSING", "SHIP"] as const).filter(action => workflowBlock(order, action) === null);
}
