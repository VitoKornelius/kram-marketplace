import type { BuyerReceiptCapabilityDTO } from "./fulfillment.js";
import type { BuyerStoreOrderSummaryDTO } from "./checkout.js";
import type { DisputeStatus } from "./resolution.js";
import type { ReturnStatus } from "./returns.js";

/** Public discovery never includes owner identity, moderation or unpublished design data. */
export type PublicStoreCardDTO = {
  id: string; name: string; slug: string; href: string; shortDescription: string;
  logo: { url: string; altText: string } | null;
  primaryCategory: { id: string; name: string; href: string } | null;
  rating: number | null; reviewCount: number; completedOrderCount: number; productCount: number;
};
export type PublicStoreDirectoryDTO = {
  items: PublicStoreCardDTO[]; page: number; pageSize: number; total: number; asOf: string;
};
export type OverviewBucket<T> = { total: number; items: T[] };
export type BuyerOverviewOrderDTO = BuyerStoreOrderSummaryDTO & BuyerReceiptCapabilityDTO & { href: string };
export type BuyerOverviewReturnDTO = {
  id: string; publicNumber: string; storeOrderId: string; orderPublicNumber: string;
  status: ReturnStatus; requestedAt: string; href: string;
};
export type BuyerOverviewDisputeDTO = {
  id: string; publicNumber: string; storeOrderId: string; orderPublicNumber: string;
  status: DisputeStatus; openedAt: string; href: string;
};
export type BuyerReviewOpportunityDTO = {
  type: "PRODUCT_REVIEW" | "STORE_REVIEW";
  targetId: string; targetName: string; storeOrderId: string; orderPublicNumber: string;
  /** The owned order page loads the current review eligibility before presenting a form. */
  href: string;
};
export type BuyerOverviewDTO = {
  asOf: string; accountStatus: "ACTIVE" | "BLOCKED"; sampleLimit: number;
  /** ACTIVE sees live pending orders too; BLOCKED sees paid history and obligations only. */
  activeOrders: OverviewBucket<BuyerOverviewOrderDTO>;
  recentOrders: OverviewBucket<BuyerOverviewOrderDTO>;
  /** Status SHIPPED, not an actionable-receipt count. Each row exposes the exact current capability. */
  shippedOrders: OverviewBucket<BuyerOverviewOrderDTO>;
  activeReturns: OverviewBucket<BuyerOverviewReturnDTO>;
  openDisputes: OverviewBucket<BuyerOverviewDisputeDTO>;
  /** Product lifetime slots are deduplicated; Store slots are per eligible StoreOrder. BLOCKED gets zero. */
  eligibleReviews: OverviewBucket<BuyerReviewOpportunityDTO>;
};
