/** Block 12 contract. Monetary values are exact minor-unit strings. */
import type { OrderActorType, PaymentAllocationStatus, PaymentStatus, PurchaseLineSnapshotDTO, StoreOrderStatus } from "./checkout.js";
import type { OrderHistoryDTO, ShipmentDTO } from "./fulfillment.js";
import type { DisputeEvidencePhase, EvidencePhaseBudgetDTO, OrderReturnCapabilityDTO, ReturnReason, ReturnSummaryDTO } from "./returns.js";

export type CancellationReason = "BUYER_CHANGED_MIND" | "BUYER_ORDER_MISTAKE" | "SELLER_OUT_OF_STOCK" | "SELLER_ITEM_DAMAGED" | "SELLER_CANNOT_FULFILL" | "ADMIN_DECISION" | "OTHER";
export type DisputeStatus = "OPEN" | "UNDER_REVIEW" | "RESOLVED";
export type DisputeDecision = "BUYER" | "STORE";
export type DisputeReason = "NOT_RECEIVED" | "WRONG_ITEM" | "DAMAGED" | "NOT_AS_DESCRIBED" | "MISSING_ITEMS" | "OTHER";
export type ResolutionContext = "BUYER" | "SELLER" | "ADMIN";
export type CancelOrderInput = { expectedVersion: number; reason: CancellationReason; comment?: string };
export type CancelCheckoutInput = { expectedVersion: number };
export type OpenDisputeInput = { expectedVersion: number; reason: DisputeReason; description: string; expectedReturnVersion?: number };
export type AddDisputeEvidenceInput = { expectedVersion: number; description?: string; uploadId?: string };
export type TakeDisputeInput = { expectedVersion: number; reason: string };
type ResolveDisputeBase = { expectedVersion: number; decisionReason: string };
export type ResolveDisputeInput = ResolveDisputeBase & (
  | { decision: DisputeDecision; returnRequired: false; expectedReturnVersion?: never; returnRequest?: never }
  /** Kept for exact replay of stored Block12 unavailable results; new execution requires details. */
  | { decision: "BUYER"; returnRequired: true; expectedReturnVersion?: never; returnRequest?: never }
  | { decision: "BUYER"; returnRequired: true; expectedReturnVersion: null; returnRequest: { reason: ReturnReason; comment?: string } }
  | { decision: "BUYER"; returnRequired: true; expectedReturnVersion: number; returnRequest?: never }
);
export type CheckoutCancellationReceipt = { checkoutId: string; status: "CANCELLED"; version: number; occurredAt: string };
export type DisputeReceipt = { disputeId: string; storeOrderId: string; status: DisputeStatus; version: number; occurredAt: string; returnRequest?: ReturnSummaryDTO | null };
export type EvidenceReceipt = DisputeReceipt & { evidenceId: string };
export type EvidenceUploadDTO = {
  uploadId: string; previewPath: string; contentType: "image/webp";
  byteSize: number; width: number; height: number;
};
export type ResolutionReceipt = {
  action: "CANCEL" | "RESOLVE_STORE" | "RESOLVE_BUYER_NO_RETURN" | "RESOLVE_BUYER_RETURN_REQUIRED";
  storeOrderId: string; status: StoreOrderStatus; version: number;
  cancellationId: string | null; disputeId: string | null; disputeVersion: number | null;
  allocationStatus: PaymentAllocationStatus; refundAmountMinor: string; occurredAt: string;
  /** Older stored receipts omit this; clients GET current detail after replay. */
  returnRequest?: ReturnSummaryDTO | null;
};
export type ResolutionCapabilityDTO = {
  canCancel: boolean; canOpenDispute: boolean;
  cancelBlockReason: "UNPAID_CHECKOUT_ONLY" | "STATUS" | "ACTIVE_DISPUTE" | "ACTIVE_RETURN" | "STATE_CONFLICT" | null;
  disputeBlockReason: "NOT_SHIPPED_HELD" | "ALREADY_EXISTS" | "ACTIVE_RETURN" | "STATE_CONFLICT" | null;
};
export type CancellationDTO = {
  id: string; actorType: OrderActorType; reason: CancellationReason;
  comment: string | null; cancelledAt: string;
};
export type EvidenceDTO = {
  id: string; authorContext: "BUYER" | "SELLER" | "BUYER_AND_SELLER";
  description: string | null; imagePath: string | null; imageUnavailable: boolean; createdAt: string;
  phase: DisputeEvidencePhase;
};
export type DisputeSummaryDTO = {
  id: string; publicNumber: string; storeOrderId: string;
  /** Preserve the compound StoreOrder number, e.g. 123-1. */
  orderPublicNumber: string;
  status: DisputeStatus; version: number; reason: DisputeReason; openedAt: string;
  decision: DisputeDecision | null; returnRequired: boolean; resolvedAt: string | null;
};
export type DisputeListDTO = { items: DisputeSummaryDTO[]; page: number; pageSize: number; total: number };
export type DisputeDetailDTO = DisputeSummaryDTO & {
  conversationId: string | null;
  description: string; decisionReason: string | null; evidence: EvidenceDTO[];
  order: { status: StoreOrderStatus; allocationStatus: PaymentAllocationStatus; version: number;
    currency: "UAH"; itemsSubtotalMinor: string; shipment: ShipmentDTO | null };
  canAddEvidence: boolean; availableAdminActions: ("TAKE" | "RESOLVE_STORE" | "RESOLVE_BUYER_NO_RETURN" | "RESOLVE_BUYER_RETURN_REQUIRED")[];
  returnWorkflowAvailable: boolean; returnRequest: ReturnSummaryDTO | null; requiredReturnPending: boolean;
  requiredReturnOutcome: "PENDING" | "REFUNDED" | "DENIED_RECEIPT" | null;
  activeEvidencePhase: DisputeEvidencePhase | null; evidencePhases: EvidencePhaseBudgetDTO[];
};
export type OrderResolutionDTO = OrderReturnCapabilityDTO & {
  resolution: ResolutionCapabilityDTO; cancellation: CancellationDTO | null; dispute: DisputeSummaryDTO | null;
  cancelledAt: string | null; refundedAt: string | null;
  /** null before completion; UNKNOWN avoids inventing consent for legacy records. */
  completionAuthority: "BUYER" | "ADMIN" | "UNKNOWN" | null;
};
export type AdminResolutionOrderDTO = OrderResolutionDTO & {
  id: string; publicNumber: string; status: StoreOrderStatus; version: number;
  store: { id: string; name: string };
  currency: "UAH"; itemsSubtotalMinor: string; createdAt: string; paidAt: string;
  shipment: ShipmentDTO | null; allocationStatus: PaymentAllocationStatus; paymentStatus: PaymentStatus;
  financial: { commissionRateBps: number; platformFeeMinor: string; sellerAmountMinor: string };
  items: (PurchaseLineSnapshotDTO & { id: string })[]; history: OrderHistoryDTO[];
};
