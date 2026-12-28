/** Read-only operations. Money remains exact, non-negative decimal minor-unit strings. */
import type { OrderActorType, PaymentAllocationStatus, PaymentStatus, StoreOrderStatus } from "./checkout.js";
type StoreStatus = "DRAFT" | "PENDING_REVIEW" | "ACTIVE" | "REJECTED" | "BLOCKED";

export type AdminFinanceBucketDTO = {
  count: number; grossMinor: string; feeSnapshotMinor: string; sellerSnapshotMinor: string;
};
export type AdminFinanceDTO = {
  period: "ALL_TIME"; currency: "UAH"; provider: "DEMO"; asOf: string;
  successfulPaymentCount: number; allocationCount: number;
  grossPaidMinor: string; allocatedGrossMinor: string; refundedMinor: string; netPaidMinor: string;
  earnedPlatformFeeMinor: string; releasedSellerMinor: string;
  byStatus: Record<PaymentAllocationStatus, AdminFinanceBucketDTO>;
  /** Reserved historical state, never a claim that payouts are implemented. */
  hasReservedPaidOut: boolean;
};
export type AdminPaymentSummaryDTO = {
  id: string; publicNumber: string; status: PaymentStatus; provider: "DEMO";
  totalAmountMinor: string; currency: "UAH"; version: number;
  checkout: { id: string; publicNumber: string };
  createdAt: string; processingAt: string | null; paidAt: string | null; failedAt: string | null;
};
export type AdminPaymentListDTO = {
  items: AdminPaymentSummaryDTO[]; page: number; pageSize: number; total: number; asOf: string;
};
export type AdminPaymentAllocationDTO = {
  id: string; status: PaymentAllocationStatus; version: number;
  store: { id: string; name: string; status: StoreStatus; ownerBlocked: boolean };
  order: { id: string; publicNumber: string; status: StoreOrderStatus };
  currency: "UAH"; grossAmountMinor: string; commissionRateBps: number;
  platformFeeMinor: string; sellerAmountMinor: string;
  heldAt: string | null; disputedAt: string | null; releasedAt: string | null;
  refundedAt: string | null; paidOutAt: string | null;
  history: { id: string; fromStatus: PaymentAllocationStatus | null; toStatus: PaymentAllocationStatus;
    actorType: OrderActorType; createdAt: string }[];
};
export type AdminPaymentDetailDTO = AdminPaymentSummaryDTO & { allocations: AdminPaymentAllocationDTO[]; asOf: string };
export type AdminOrderSummaryDTO = {
  id: string; publicNumber: string; status: Exclude<StoreOrderStatus, "PENDING_PAYMENT" | "EXPIRED">; version: number;
  store: { id: string; name: string; status: StoreStatus; ownerBlocked: boolean };
  buyerId: string; checkoutId: string; paymentId: string;
  currency: "UAH"; itemsSubtotalMinor: string; allocationStatus: PaymentAllocationStatus;
  /** True only while a blocked owner/store has a nonterminal paid obligation. */
  blockedSellerObligation: boolean; lineCount: number; createdAt: string; paidAt: string; shippedAt: string | null;
};
export type AdminOrderIndexDTO = {
  items: AdminOrderSummaryDTO[]; page: number; pageSize: number; total: number; asOf: string;
};
export type AdminDashboardActionKey = "PENDING_STORES" | "OPEN_DISPUTES" | "UNDER_REVIEW_DISPUTES"
  | "OPEN_REPORTS" | "UNDER_REVIEW_REPORTS" | "SHIPPED_ATTENTION" | "BLOCKED_SELLER_OBLIGATIONS";
export type AdminDashboardDTO = {
  asOf: string; counts: { users: number; activeStores: number; activeProducts: number; paidOrders: number };
  actions: { key: AdminDashboardActionKey; count: number; href: string }[];
  shippedAttentionThresholdDays: number; finance: AdminFinanceDTO;
};
