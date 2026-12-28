/** Identity, timestamps, source and metadata are resolved only by the server. */
export type AnalyticsViewInput =
  | { eventType: "STORE_VIEW"; storeId: string }
  | { eventType: "PRODUCT_VIEW"; productId: string; variantId?: string };
/** Accepted includes duplicates and excluded owner/admin traffic without disclosing identity. */
export type AnalyticsViewReceipt = { accepted: true };
