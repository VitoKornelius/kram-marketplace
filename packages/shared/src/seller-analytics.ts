/** Seller-only read models. Money is an exact decimal string in kopecks, including signed net sales. */
import type { PaymentAllocationStatus, StoreOrderStatus } from "./checkout.js";
import type { StoreReviewSummary } from "./reviews.js";

export const SELLER_ANALYTICS_PERIODS = ["TODAY", "LAST_7_DAYS", "LAST_30_DAYS", "THIS_MONTH", "CUSTOM"] as const;
export type SellerAnalyticsPeriod = typeof SELLER_ANALYTICS_PERIODS[number];
export type SellerAnalyticsPeriodInput = { period: SellerAnalyticsPeriod; from?: string; to?: string };
export type SellerAnalyticsRange = {
  period: SellerAnalyticsPeriod; from: string; to: string; fromInclusive: string; toExclusive: string;
  timezone: "Europe/Kyiv"; granularity: "DAY" | "MONTH";
};
export type SellerAnalyticsStore = {
  id: string; name: string; slug: string; status: "DRAFT" | "PENDING_REVIEW" | "ACTIVE" | "REJECTED" | "BLOCKED";
};
export type SellerFinancialMetrics = {
  paidOrders: number; grossPaidMinor: string; grossPaidUnits: number; refundedMinor: string; netSalesMinor: string;
  releasedSellerMinor: string; earnedPlatformFeeMinor: string; completedUnits: number; completedAmountMinor: string;
};
export type SellerBalanceBucket = { count: number; grossMinor: string; feeSnapshotMinor: string; sellerSnapshotMinor: string };
export type SellerBalances = Record<PaymentAllocationStatus, SellerBalanceBucket>;
export type SellerAnalyticsSeriesPoint = {
  /** Local date of the bucket; partial monthly buckets are clipped to the requested range. */
  date: string; fromInclusive: string; toExclusive: string;
  paidOrders: number; grossPaidMinor: string; refundedMinor: string; netSalesMinor: string;
  grossPaidUnits: number; completedUnits: number;
};
export const SELLER_PRODUCT_SORTS = ["COMPLETED_UNITS", "COMPLETED_AMOUNT", "PAID_ORDERS", "VIEWS", "CART_ADDS", "CONVERSION"] as const;
export type SellerProductSort = typeof SELLER_PRODUCT_SORTS[number];
export type SellerAnalyticsProduct = {
  id: string; name: string; slug: string; status: string; paidOrders: number;
  grossPaidUnits: number; grossPaidMinor: string; completedUnits: number; completedAmountMinor: string;
  views: number; cartAdds: number; conversionPercent: number | null;
};
export type SellerAnalyticsProductsInput = SellerAnalyticsPeriodInput & { page: number; pageSize: number; sort: SellerProductSort };
export type SellerAnalyticsProductsDTO = {
  asOf: string; store: SellerAnalyticsStore; range: SellerAnalyticsRange; currency: "UAH";
  items: SellerAnalyticsProduct[]; page: number; pageSize: number; total: number; sort: SellerProductSort;
  behaviorAvailable: true;
  collectionStartedAt: string;
  partialPeriod: boolean;
};
export type SellerBehaviorSeriesPoint = {
  date: string; fromInclusive: string; toExclusive: string;
  storeViews: number; productViews: number; cartAdds: number; checkoutStarts: number;
};
export type SellerBehaviorMetrics = {
  available: true; collectionStartedAt: string; partialPeriod: boolean;
  storeViews: number; productViews: number; cartAdds: number; checkoutStarts: number;
  /** Store paid orders / product views; a simplified activity ratio, not attribution. */
  conversionPercent: number | null;
  paidOrders: number; completedPaidOrders: number;
  viewToCartPercent: number | null; cartToPaidPercent: number | null; paidToCompletedPercent: number | null;
  series: SellerBehaviorSeriesPoint[];
};
export type SellerAnalyticsOrder = {
  id: string; publicNumber: string; buyerName: string; status: StoreOrderStatus;
  grossAmountMinor: string; paidAt: string;
};
export type SellerAnalyticsStock = {
  productId: string; variantId: string | null; name: string; variantName: string | null; sku: string;
  quantity: number; threshold: number; publicationStatus: string;
};
export type SellerAttentionItem = {
  key: string; label: string; count: number; href: string;
};
export type SellerAnalyticsOverviewDTO = {
  asOf: string; store: SellerAnalyticsStore; range: SellerAnalyticsRange; currency: "UAH";
  metrics: SellerFinancialMetrics; balances: SellerBalances; series: SellerAnalyticsSeriesPoint[];
  fulfillment: Record<Exclude<StoreOrderStatus, "PENDING_PAYMENT" | "EXPIRED">, number>;
  cancellation: { sellerCount: number; buyerCount: number; paidOrderCount: number; sellerRatePercent: number | null };
  processing: { shippedCount: number; averageSeconds: number | null };
  ratings: StoreReviewSummary & { newReviews: number; awaitingReply: number };
  resolutions: { disputes: number; resolvedForBuyer: number; resolvedForStore: number; open: number; underReview: number;
    returns: number; returnsByStatus: Record<string, number> };
  attention: SellerAttentionItem[]; unreadChat: number;
  latestOrders: SellerAnalyticsOrder[];
  topProducts: { byCompletedUnits: SellerAnalyticsProduct[]; byCompletedAmount: SellerAnalyticsProduct[] };
  stock: { atRisk: number; positiveLow: number; out: number; items: SellerAnalyticsStock[] };
  behavior: SellerBehaviorMetrics;
};
export type SellerFinanceDTO = {
  asOf: string; store: SellerAnalyticsStore; range: SellerAnalyticsRange; currency: "UAH"; provider: "DEMO";
  metrics: SellerFinancialMetrics; balances: SellerBalances; hasReservedPaidOut: boolean;
};
export type SellerFinanceTransactionsInput = SellerAnalyticsPeriodInput & {
  page: number; pageSize: number; status: "ALL" | PaymentAllocationStatus;
};
export type SellerFinanceTransaction = {
  id: string; orderId: string; orderPublicNumber: string; orderStatus: StoreOrderStatus;
  status: PaymentAllocationStatus; paidAt: string; grossAmountMinor: string; platformFeeMinor: string;
  sellerAmountMinor: string; commissionRateBps: number;
  releasedAt: string | null; refundedAt: string | null; paidOutAt: string | null;
};
export type SellerFinanceTransactionsDTO = {
  asOf: string; store: SellerAnalyticsStore; range: SellerAnalyticsRange; currency: "UAH";
  items: SellerFinanceTransaction[]; page: number; pageSize: number; total: number;
  status: "ALL" | PaymentAllocationStatus;
};
