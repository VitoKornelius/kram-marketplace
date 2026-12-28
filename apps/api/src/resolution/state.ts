import type { DisputeSummaryDTO, OrderResolutionDTO, ResolutionCapabilityDTO } from "@marketplace/shared";
import type { Dispute, OrderCancellation, OrderStatusHistory, Prisma } from "../generated/prisma/client.js";
import { ApiError } from "../errors.js";
import { deniedReturnTrace, fulfillmentInclude, hasActiveDispute, hasMatchingShippedFacts, hasPaidLineage, returnWorkflowBlock, type FulfillmentState } from "../fulfillment/state.js";
import { linkedDispatchedReturn, orderReturnCapability, shippedOrdinaryReturn } from "../returns/state.js";

export const resolutionInclude = { ...fulfillmentInclude, store: true, cancellation: true,
  items: { orderBy: { id: "asc" } }, statusHistory: { orderBy: { createdAt: "asc" } },
} satisfies Prisma.StoreOrderInclude;
export type ResolutionState = Prisma.StoreOrderGetPayload<{ include: typeof resolutionInclude }>;
type ReadState = FulfillmentState & { cancellation: OrderCancellation | null; statusHistory: OrderStatusHistory[] };
export const statusConflict = () => new ApiError(409, "STATUS_CONFLICT", "Стан замовлення або спору не дозволяє цю дію. Оновіть сторінку.");
export function version(expected: number, actual: number) {
  if (expected !== actual) throw new ApiError(409, "VERSION_CONFLICT", "Дані змінились. Оновіть сторінку перед дією.");
}
function held(order: FulfillmentState) {
  const allocation = order.paymentAllocation;
  return hasPaidLineage(order) && allocation?.status === "HELD" && allocation.heldAt !== null
    && allocation.releasedAt === null && allocation.disputedAt === null && allocation.refundedAt === null && allocation.paidOutAt === null
    && order.checkoutOrder.successfulPayment?.status !== "REFUNDED" && order.completedAt === null
    && order.cancelledAt === null && order.refundedAt === null && order.disputedAt === null;
}
export function cancelBlock(order: FulfillmentState & { cancellation: OrderCancellation | null }): ResolutionCapabilityDTO["cancelBlockReason"] {
  if (order.checkoutOrder.paidAt === null) return "UNPAID_CHECKOUT_ONLY";
  if (!["PAID", "CONFIRMED", "PROCESSING"].includes(order.status)) return "STATUS";
  if (hasActiveDispute(order)) return "ACTIVE_DISPUTE";
  const child = returnWorkflowBlock(order); if (child) return child;
  if (!held(order) || order.cancellation !== null || order.dispute !== null || order.shippedAt !== null
    || (order.shipment !== null && (order.shipment.status !== "PENDING" || order.shipment.shippedAt !== null
      || order.shipment.receivedConfirmedAt !== null || order.shipment.carrier !== null || order.shipment.trackingNumber !== null))) return "STATE_CONFLICT";
  if (order.status === "PAID" && (order.confirmedAt !== null || order.processingAt !== null)) return "STATE_CONFLICT";
  if (order.status === "CONFIRMED" && (order.confirmedAt === null || order.processingAt !== null)) return "STATE_CONFLICT";
  if (order.status === "PROCESSING" && (order.confirmedAt === null || order.processingAt === null)) return "STATE_CONFLICT";
  return null;
}
export function disputeBlock(order: FulfillmentState): ResolutionCapabilityDTO["disputeBlockReason"] {
  if (order.dispute !== null) return "ALREADY_EXISTS";
  if (order.status !== "SHIPPED") return "NOT_SHIPPED_HELD";
  const child = returnWorkflowBlock(order); if (child && !shippedOrdinaryReturn(order)) return child;
  return held(order) && hasMatchingShippedFacts(order) ? null : "STATE_CONFLICT";
}
export function assertBlock(block: ResolutionCapabilityDTO["cancelBlockReason"] | ResolutionCapabilityDTO["disputeBlockReason"]) {
  if (block === "ACTIVE_DISPUTE") throw new ApiError(409, "ORDER_HAS_ACTIVE_DISPUTE", "Спочатку потрібно вирішити спір щодо замовлення.");
  if (block === "ACTIVE_RETURN") throw new ApiError(409, "ORDER_HAS_ACTIVE_RETURN", "Спочатку потрібно завершити повернення замовлення.");
  if (block === "ALREADY_EXISTS") throw new ApiError(409, "DISPUTE_ALREADY_EXISTS", "Спір щодо цього замовлення вже існує.");
  if (block) throw statusConflict();
}
/** Unlike receipt, this flow expects the active dispute and DISPUTED allocation. */
export function assertUnresolved(order: ResolutionState, allowDispatched = false) {
  const dispute = order.dispute, allocation = order.paymentAllocation;
  if (!dispute || !["OPEN", "UNDER_REVIEW"].includes(dispute.status) || dispute.decision !== null
    || dispute.resolvedAt !== null || dispute.returnRequired || order.status !== "DISPUTED") throw statusConflict();
  if (!allowDispatched || !linkedDispatchedReturn(order)) assertBlock(returnWorkflowBlock(order));
  if (!hasPaidLineage(order)) throw new Error("Inconsistent resolution payment lineage");
  if (!allocation || allocation.status !== "DISPUTED" || allocation.heldAt === null || allocation.disputedAt === null
    || allocation.releasedAt !== null || allocation.refundedAt !== null || allocation.paidOutAt !== null
    || order.disputedAt === null || order.completedAt !== null || order.cancelledAt !== null || order.refundedAt !== null
    || order.cancellation !== null || dispute.buyerId !== order.buyerId || dispute.storeId !== order.storeId
    || dispute.storeOrderId !== order.id || dispute.openedByUserId !== order.buyerId) throw statusConflict();
  const shipment = order.shipment;
  const received = shipment?.status === "RECEIVED_CONFIRMED" && shipment.receivedConfirmedAt !== null
    && shipment.shippedAt !== null && shipment.receivedConfirmedAt >= shipment.shippedAt;
  if (!shipment || !order.shippedAt || !shipment.shippedAt || order.shippedAt.getTime() !== shipment.shippedAt.getTime()
    || !shipment.carrier?.trim() || !shipment.trackingNumber?.trim() || (!hasMatchingShippedFacts(order) && !received)) throw statusConflict();
  return { dispute, allocation };
}
export function assertNotFuture(order: ResolutionState, now: Date) {
  const dates = [order.createdAt, order.checkoutOrder.paidAt, order.checkoutOrder.successfulPayment?.paidAt,
    order.confirmedAt, order.processingAt, order.shippedAt, order.disputedAt, order.shipment?.receivedConfirmedAt,
    order.paymentAllocation?.heldAt, order.paymentAllocation?.disputedAt, order.dispute?.openedAt,
    order.dispute?.resolvedAt, order.returnRequest?.requestedAt, order.returnRequest?.approvedAt, order.returnRequest?.rejectedAt,
    order.returnRequest?.returnShippedAt, order.returnRequest?.returnReceivedAt, order.returnRequest?.refundedAt, order.returnRequest?.restockedAt,
    ...(order.returnRequest?.events.map(event => event.createdAt) ?? [])];
  if (dates.some(date => date && date > now)) throw statusConflict();
}
export function disputeSummary(dispute: Dispute, orderPublicNumber: string): DisputeSummaryDTO {
  return { id: dispute.id, publicNumber: dispute.publicNumber.toString(), storeOrderId: dispute.storeOrderId, orderPublicNumber,
    status: dispute.status, version: dispute.version, reason: dispute.reason, openedAt: dispute.openedAt.toISOString(),
    decision: dispute.decision, returnRequired: dispute.returnRequired, resolvedAt: dispute.resolvedAt?.toISOString() ?? null };
}
export function resolutionDTO(order: ReadState, sellerStatus?: string): OrderResolutionDTO {
  const exhausted = order.version >= 2147483647 || (order.paymentAllocation?.version ?? 0) >= 2147483647;
  const blockedSeller = sellerStatus !== undefined && !["ACTIVE", "BLOCKED"].includes(sellerStatus);
  const cancellationBlock = cancelBlock(order) ?? (exhausted || blockedSeller ? "STATE_CONFLICT" : null);
  const openingBlock = disputeBlock(order) ?? (exhausted ? "STATE_CONFLICT" : null);
  let completionAuthority: OrderResolutionDTO["completionAuthority"] = null;
  if (order.status === "COMPLETED") {
    const denial = deniedReturnTrace(order);
    const deniedHistory = !!denial && order.statusHistory.some(event => {
      const value = event.metadata;
      return event.actorType === "ADMIN" && event.actorUserId === denial.event.actorUserId && event.fromStatus === "DISPUTED" && event.toStatus === "COMPLETED"
        && event.createdAt.getTime() === denial.event.createdAt.getTime() && value !== null && typeof value === "object" && !Array.isArray(value)
        && value.schemaVersion === 1 && value.action === "DENY_RECEIPT_AND_RELEASE" && value.orderVersion === order.version
        && value.returnId === order.returnRequest!.id && value.returnVersion === order.returnRequest!.version
        && value.disputeId === order.dispute!.id && value.disputeVersion === order.dispute!.version;
    });
    const adminDecision = order.dispute?.status === "RESOLVED" && order.dispute.decision === "STORE" && !order.dispute.returnRequired;
    const administrativeHistory = order.statusHistory.some(event => {
      const value = event.metadata;
      return event.actorType === "ADMIN" && event.fromStatus === "DISPUTED" && event.toStatus === "COMPLETED"
        && value !== null && typeof value === "object" && !Array.isArray(value) && value.schemaVersion === 1
        && value.action === "RESOLVE_STORE" && value.disputeId === order.dispute?.id
        && value.orderVersion === order.version;
    });
    const buyerHistory = order.statusHistory.some(event => {
      const value = event.metadata;
      return event.actorType === "BUYER" && event.fromStatus === "SHIPPED" && event.toStatus === "COMPLETED"
        && value !== null && typeof value === "object" && !Array.isArray(value) && value.schemaVersion === 1
        && value.action === "CONFIRM_RECEIPT" && value.acknowledgementVersion === 1 && value.orderVersion === order.version;
    });
    completionAuthority = deniedHistory || adminDecision && administrativeHistory ? "ADMIN" : !adminDecision && buyerHistory ? "BUYER" : "UNKNOWN";
  }
  const cancellation = order.cancellation;
  return { ...orderReturnCapability(order), resolution: { canCancel: cancellationBlock === null, canOpenDispute: openingBlock === null,
    cancelBlockReason: cancellationBlock, disputeBlockReason: openingBlock }, completionAuthority,
    cancelledAt: order.cancelledAt?.toISOString() ?? null, refundedAt: order.refundedAt?.toISOString() ?? null,
    cancellation: cancellation ? { id: cancellation.id, actorType: cancellation.initiatedByType, reason: cancellation.reason,
      comment: cancellation.comment, cancelledAt: cancellation.cancelledAt.toISOString() } : null,
    dispute: order.dispute ? disputeSummary(order.dispute, order.publicNumber) : null };
}
