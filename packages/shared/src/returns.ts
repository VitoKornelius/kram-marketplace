/** Physical returns use complete order snapshots and exact minor-unit strings. */
import type { OrderActorType, PaymentAllocationStatus, PurchaseLineSnapshotDTO, StoreOrderStatus } from "./checkout.js";
import type { ShipmentDTO } from "./fulfillment.js";
import type { DisputeSummaryDTO } from "./resolution.js";

export type ReturnStatus = "REQUESTED" | "APPROVED" | "REJECTED" | "CANCELLED" | "RETURN_SHIPPED" | "RETURN_RECEIVED" | "REFUNDED";
export type ReturnReason = "WRONG_ITEM" | "DAMAGED" | "NOT_AS_DESCRIBED" | "MISSING_ITEMS" | "OTHER";
export type RestockDecision = "PENDING" | "RESTOCK" | "DO_NOT_RESTOCK";
export type ReturnReceiptFinding = "NOT_RECEIVED" | "RECEIPT_NOT_PROVEN" | "INVALID_TRACKING";
export type ReturnAction = "REQUEST" | "APPROVE" | "REJECT" | "CANCEL" | "SHIP" | "DISPUTE_LINKED"
  | "ADMIN_RETURN_REQUIRED" | "ADMIN_RETURN_DENIED" | "RECEIVE" | "REFUND";
export type RequestReturnInput = { expectedVersion: number; reason: ReturnReason; comment?: string };
export type DecideReturnInput = { expectedVersion: number; decisionReason: string };
export type CancelReturnInput = { expectedVersion: number; reason: string };
export type ShipReturnInput = { expectedVersion: number; returnCarrier: string; returnTrackingNumber: string };
export type ReceiveReturnInput = { expectedVersion: number; restockDecision: "RESTOCK" | "DO_NOT_RESTOCK"; reason: string };
export type AdminReceiveReturnInput = {
  expectedVersion: number; expectedDisputeVersion: number; restockDecision: "DO_NOT_RESTOCK";
  reason: string; evidenceIds: string[]; evidenceReviewed: true;
};
export type DenyReturnReceiptInput = {
  expectedVersion: number; expectedDisputeVersion: number; finding: ReturnReceiptFinding;
  reason: string; evidenceIds: string[]; evidenceReviewed: true;
};
export type ReturnReceipt = {
  action: ReturnAction; returnId: string; storeOrderId: string; status: ReturnStatus; version: number;
  orderStatus: StoreOrderStatus; orderVersion: number; allocationStatus: PaymentAllocationStatus;
  disputeId: string | null; disputeVersion: number | null; restockDecision: RestockDecision;
  refundAmountMinor: string; occurredAt: string;
};
export type ReturnSummaryDTO = {
  id: string; publicNumber: string; storeOrderId: string; orderPublicNumber: string;
  status: ReturnStatus; version: number; reason: ReturnReason; requestedAt: string; disputeId: string | null;
  mode: "ORDINARY" | "DISPUTE_PENDING" | "DISPUTE_REQUIRED" | "DISPUTE_CLOSED";
};
export type ReturnEventDTO = {
  id: string; action: ReturnAction; fromStatus: ReturnStatus | null; toStatus: ReturnStatus;
  version: number; actorType: OrderActorType; reason: string | null; occurredAt: string;
  restockDecision: RestockDecision; finding: ReturnReceiptFinding | null;
};
export type ReturnAvailableAction = "APPROVE" | "REJECT" | "CANCEL" | "SHIP" | "RECEIVE_AND_REFUND" | "DENY_RECEIPT_AND_RELEASE" | "ESCALATE";
export type ReturnDetailDTO = ReturnSummaryDTO & {
  comment: string | null; decisionReason: string | null;
  approvedAt: string | null; rejectedAt: string | null; returnShippedAt: string | null;
  returnReceivedAt: string | null; refundedAt: string | null; restockedAt: string | null;
  returnCarrier: string | null; returnTrackingNumber: string | null; restockDecision: RestockDecision;
  receiptAdjudication: { finding: ReturnReceiptFinding; reason: string; decidedAt: string; authority: "ADMIN" } | null;
  order: { status: StoreOrderStatus; version: number; allocationStatus: PaymentAllocationStatus;
    currency: "UAH"; itemsSubtotalMinor: string; shipment: ShipmentDTO | null; items: PurchaseLineSnapshotDTO[] };
  dispute: DisputeSummaryDTO | null;
  /** Ascending returnVersion is the semantic order, including simultaneous RECEIVE/REFUND. */
  history: ReturnEventDTO[]; availableActions: ReturnAvailableAction[];
  actionBlockReason: "STATUS" | "ACTIVE_DISPUTE" | "REQUIRED_RETURN" | "VERSION_LIMIT" | "STATE_CONFLICT" | null;
  availableRestockDecisions: ("RESTOCK" | "DO_NOT_RESTOCK")[];
};
export type ReturnListDTO = { items: ReturnSummaryDTO[]; page: number; pageSize: number; total: number };
export type OrderReturnCapabilityDTO = {
  returnRequest: ReturnSummaryDTO | null; canRequestReturn: boolean;
  returnRequestBlockReason: "STATUS" | "ALREADY_EXISTS" | "ACTIVE_DISPUTE" | "STATE_CONFLICT" | null;
};
export type DisputeEvidencePhase = "DISPUTE" | "RETURN_RECEIPT";
export type EvidencePhaseBudgetDTO = {
  phase: DisputeEvidencePhase; ownEntries: number; ownImages: number; ownEntryLimit: number; ownImageLimit: number;
  totalEntries: number; totalImages: number; totalEntryLimit: number; totalImageLimit: number;
};
