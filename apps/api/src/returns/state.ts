import type { DisputeEvidencePhase, EvidencePhaseBudgetDTO, OrderReturnCapabilityDTO, ResolutionContext, ReturnAvailableAction,
  ReturnDetailDTO, ReturnSummaryDTO } from "@marketplace/shared";
import type { Dispute, ReturnRequest } from "../generated/prisma/client.js";
import { ApiError } from "../errors.js";
import { deniedReturnTrace, hasMatchingShippedFacts, hasPaidLineage, type FulfillmentState } from "../fulfillment/state.js";

type State = FulfillmentState & { cancellation?: unknown };
export const returnConflict = () => new ApiError(409, "STATUS_CONFLICT", "Стан повернення не дозволяє цю дію. Оновіть сторінку.");
export function ordinaryHeld(order: State) {
  const a = order.paymentAllocation;
  return hasPaidLineage(order) && hasMatchingShippedFacts(order) && order.status === "SHIPPED" && !order.dispute
    && !order.cancellation && !order.completedAt && !order.cancelledAt && !order.refundedAt && !order.disputedAt
    && a?.status === "HELD" && !!a.heldAt && !a.disputedAt && !a.releasedAt && !a.refundedAt && !a.paidOutAt
    && order.checkoutOrder.successfulPayment?.status !== "REFUNDED";
}
export function disputedHeld(order: State) {
  const a = order.paymentAllocation, d = order.dispute;
  return hasPaidLineage(order) && hasMatchingShippedFacts(order) && order.status === "DISPUTED" && !!d
    && d.storeOrderId === order.id && d.buyerId === order.buyerId && d.storeId === order.storeId && d.openedByUserId === order.buyerId
    && !order.cancellation && !!order.disputedAt && !order.completedAt && !order.cancelledAt && !order.refundedAt
    && a?.status === "DISPUTED" && !!a.heldAt && !!a.disputedAt && !a.releasedAt && !a.refundedAt && !a.paidOutAt
    && order.checkoutOrder.successfulPayment?.status !== "REFUNDED";
}
export function unresolvedDecision(d: Dispute | null) {
  return !!d && ["OPEN", "UNDER_REVIEW"].includes(d.status) && !d.decision && !d.resolvedAt && !d.returnRequired;
}
export function conditionalDecision(d: Dispute | null) {
  return !!d && d.status === "RESOLVED" && d.decision === "BUYER" && d.returnRequired && !!d.resolvedAt && !!d.decisionReason?.trim();
}
export function cleanReturnFacts(order: State) {
  const r = order.returnRequest;
  if (!r || r.storeOrderId !== order.id || r.storeId !== order.storeId || r.buyerId !== order.buyerId
    || (r.disputeId !== null && r.disputeId !== order.dispute?.id) || r.returnReceivedAt || r.refundedAt || r.restockedAt
    || r.restockDecision !== "PENDING" || r.requestedAt < order.shippedAt!) return false;
  if (r.status === "REQUESTED" && (r.approvedAt || r.approvedByUserId || r.rejectedAt || r.disputeId)) return false;
  if (r.status === "REJECTED" && !r.rejectedAt) return false;
  // Historical approvals may have an unknown actor. Their timestamp is still a fact;
  // a later Admin authorization belongs to its event, not to the historical actor slot.
  if (r.approvedAt === null && r.approvedByUserId !== null) return false;
  if (r.status === "RETURN_SHIPPED") return !!r.approvedAt && !!r.returnShippedAt
    && !!r.returnCarrier?.trim() && !!r.returnTrackingNumber?.trim() && r.requestedAt <= r.approvedAt && r.approvedAt <= r.returnShippedAt;
  return !r.returnShippedAt && !r.returnCarrier && !r.returnTrackingNumber
    && (r.status !== "APPROVED" || (!!r.approvedAt && r.requestedAt <= r.approvedAt));
}
export function shippedOrdinaryReturn(order: State) {
  return order.returnRequest?.status === "RETURN_SHIPPED" && order.returnRequest.disputeId === null && cleanReturnFacts(order) && ordinaryHeld(order);
}
export function linkedDispatchedReturn(order: State) {
  return order.returnRequest?.status === "RETURN_SHIPPED" && !!order.dispute && order.returnRequest.disputeId === order.dispute.id
    && cleanReturnFacts(order) && disputedHeld(order);
}
export function returnSummary(row: ReturnRequest, orderPublicNumber: string, dispute: Dispute | null,
  closed = false): ReturnSummaryDTO {
  return { id: row.id, publicNumber: row.publicNumber.toString(), storeOrderId: row.storeOrderId, orderPublicNumber,
    status: row.status, version: row.version, reason: row.reason, requestedAt: row.requestedAt.toISOString(), disputeId: row.disputeId,
    mode: !row.disputeId ? "ORDINARY" : row.status === "REFUNDED" || closed ? "DISPUTE_CLOSED"
      : conditionalDecision(dispute) ? "DISPUTE_REQUIRED" : "DISPUTE_PENDING" };
}
export function orderReturnCapability(order: State): OrderReturnCapabilityDTO {
  const block = order.returnRequest ? "ALREADY_EXISTS" : order.dispute ? "ACTIVE_DISPUTE" : order.status !== "SHIPPED" ? "STATUS"
    : !ordinaryHeld(order) ? "STATE_CONFLICT" : null;
  return { returnRequest: order.returnRequest ? returnSummary(order.returnRequest, order.publicNumber, order.dispute, !!deniedReturnTrace(order)) : null,
    canRequestReturn: block === null, returnRequestBlockReason: block };
}
export function returnActionBlock(order: State, scope: ResolutionContext, action: ReturnAvailableAction): ReturnDetailDTO["actionBlockReason"] {
  const r = order.returnRequest;
  if (!r || !cleanReturnFacts(order)) return "STATE_CONFLICT";
  const ordinary = ordinaryHeld(order) && !r.disputeId;
  const linked = disputedHeld(order) && r.disputeId === order.dispute?.id;
  const required = linked && conditionalDecision(order.dispute);
  if (action === "ESCALATE") return scope === "BUYER" && shippedOrdinaryReturn(order) ? null : "STATUS";
  if (action === "DENY_RECEIPT_AND_RELEASE") return scope === "ADMIN" && linkedDispatchedReturn(order)
    && (unresolvedDecision(order.dispute) || conditionalDecision(order.dispute)) ? null : "STATUS";
  if (linked && unresolvedDecision(order.dispute)) return "ACTIVE_DISPUTE";
  if (action === "APPROVE" || action === "REJECT") return scope === "SELLER" && ordinary && r.status === "REQUESTED" ? null : r.disputeId ? "REQUIRED_RETURN" : "STATUS";
  if (action === "CANCEL") return scope === "BUYER" && ordinary && ["REQUESTED", "APPROVED"].includes(r.status) ? null : r.disputeId ? "REQUIRED_RETURN" : "STATUS";
  if (action === "SHIP") return scope === "BUYER" && (ordinary || required) && r.status === "APPROVED" ? null : "STATUS";
  return (scope === "SELLER" && (ordinary || required) || scope === "ADMIN" && required) && r.status === "RETURN_SHIPPED" ? null : "STATUS";
}
export function assertReturnAction(order: State, scope: ResolutionContext, action: ReturnAvailableAction) {
  if (returnActionBlock(order, scope, action)) throw returnConflict();
  return order.returnRequest!;
}
export function returnCapacity(order: State, action: ReturnAvailableAction) {
  const r = order.returnRequest!, increments = action === "RECEIVE_AND_REFUND" ? 2 : 1;
  if (r.version > 2147483647 - increments) return false;
  if (["RECEIVE_AND_REFUND", "DENY_RECEIPT_AND_RELEASE", "ESCALATE"].includes(action)
    && (order.version >= 2147483647 || (order.paymentAllocation?.version ?? 0) >= 2147483647)) return false;
  if (action === "DENY_RECEIPT_AND_RELEASE" && (order.dispute?.version ?? 0) >= 2147483647) return false;
  return true;
}
export function activeEvidencePhase(order: State): DisputeEvidencePhase | null {
  if (!disputedHeld(order)) return null;
  if (unresolvedDecision(order.dispute)) {
    const r = order.returnRequest;
    return !r || (cleanReturnFacts(order) && ((!r.disputeId && ["REJECTED", "CANCELLED"].includes(r.status))
      || linkedDispatchedReturn(order))) ? "DISPUTE" : null;
  }
  const r = order.returnRequest;
  return conditionalDecision(order.dispute) && !!r && r.disputeId === order.dispute!.id
    && ["APPROVED", "RETURN_SHIPPED"].includes(r.status) && cleanReturnFacts(order) ? "RETURN_RECEIPT" : null;
}
export function assertEvidenceOpen(order: State) {
  const phase = activeEvidencePhase(order);
  if (!phase || !order.dispute) throw returnConflict();
  return { dispute: order.dispute, phase };
}
type EvidenceCount = { phase: string; uploadedByUserId: string; uploadedFileId: string | null; storageKey: string | null; imageUrl: string | null };
export function evidenceBudgets(entries: EvidenceCount[], actorId: string): EvidencePhaseBudgetDTO[] {
  const image = (e: EvidenceCount) => !!(e.uploadedFileId || e.storageKey || e.imageUrl);
  return (["DISPUTE", "RETURN_RECEIPT"] as const).map(phase => {
    const rows = entries.filter(e => e.phase === phase), own = rows.filter(e => e.uploadedByUserId === actorId);
    const ownEntryLimit = phase === "DISPUTE" ? 100 : 30, ownImageLimit = phase === "DISPUTE" ? 30 : 10;
    return { phase, ownEntries: own.length, ownImages: own.filter(image).length, ownEntryLimit, ownImageLimit,
      totalEntries: rows.length, totalImages: rows.filter(image).length, totalEntryLimit: ownEntryLimit * 2, totalImageLimit: ownImageLimit * 2 };
  });
}
