/** Block 10 wire contract. Amounts and public sequences are exact decimal strings. */
import type { BuyerReceiptCapabilityDTO, OrderFulfillmentDTO } from "./fulfillment.js";
import type { OrderResolutionDTO } from "./resolution.js";
export type CheckoutOrderStatus = "PENDING_PAYMENT" | "PAID" | "EXPIRED" | "CANCELLED";
export type StoreOrderStatus = "PENDING_PAYMENT" | "PAID" | "CONFIRMED" | "PROCESSING" | "SHIPPED" | "COMPLETED" | "CANCELLED" | "DISPUTED" | "REFUNDED" | "EXPIRED";
export type PaymentStatus = "PENDING" | "PROCESSING" | "PAID" | "PARTIALLY_REFUNDED" | "REFUNDED" | "FAILED" | "CANCELLED";
export type PaymentAllocationStatus = "HELD" | "DISPUTED" | "RELEASED" | "REFUNDED" | "PAID_OUT";
export type OrderActorType = "BUYER" | "STORE" | "ADMIN" | "SYSTEM";
export type CheckoutDeliveryInput = {
  recipientFirstName: string; recipientLastName: string; recipientPhone: string; recipientEmail: string;
  city: string; deliveryMethod: "BRANCH" | "COURIER"; requestedCarrier: string;
  branchNumber: string | null; addressLine: string | null; postalCode: string | null; deliveryNote: string | null;
};
export type CheckoutPreviewInput = { expectedCartVersion: number; delivery: CheckoutDeliveryInput; sourceCartItemIds?: string[] };
export type CheckoutCreateInput = { quoteId: string; quoteToken: string };
export type DemoConfirmInput = { outcome: "SUCCESS" | "FAILURE" };
export type SelectedOptionDTO = { optionName: string; valueName: string };
export type PurchaseLineSnapshotDTO = {
  productId: string; variantId: string | null; productName: string; productSlug: string;
  variantName: string | null; selectedOptions: SelectedOptionDTO[]; sku: string | null; imageUrl: string | null;
  quantity: number; regularUnitPriceMinor: string; unitPriceMinor: string;
  discountMinor: string; lineTotalMinor: string; currency: "UAH";
};
export type CheckoutPreviewDTO = {
  quoteId: string; quoteToken: string; expiresAt: string; serverNow: string;
  cartId: string; cartVersion: number; currency: "UAH"; delivery: CheckoutDeliveryInput;
  sourceCartItemIds?: string[];
  totalAmountMinor: string;
  stores: { storeId: string; storeName: string; itemsSubtotalMinor: string;
    items: (PurchaseLineSnapshotDTO & { cartItemId: string })[] }[];
};
export type CheckoutCreatedReceipt = { checkoutId: string; checkoutPublicNumber: string; paymentId: string; expiresAt: string };
export type BuyerPaymentDTO = {
  id: string; publicNumber: string; checkoutId: string; provider: "DEMO"; status: PaymentStatus;
  totalAmountMinor: string; currency: "UAH"; createdAt: string; paidAt: string | null;
  failedAt: string | null; failureCode: string | null; failureMessage: string | null;
};
export type PaymentAttemptReceipt = { checkoutId: string; paymentId: string };
export type DemoPaymentReceipt = {
  checkoutId: string; paymentId: string; outcome: "SUCCESS" | "FAILURE";
  checkoutStatus: "PAID" | "PENDING_PAYMENT"; paymentStatus: "PAID" | "FAILED";
  cart: { cartId: string; version: number; changed: boolean } | null;
};
export type BuyerStoreOrderSummaryDTO = {
  id: string; publicNumber: string; checkoutId: string; store: { id: string; name: string; href: string | null };
  status: StoreOrderStatus; currency: "UAH"; itemsSubtotalMinor: string;
  lineCount: number; unitCount: number; createdAt: string;
};
export type BuyerStoreOrderDTO = BuyerStoreOrderSummaryDTO & OrderFulfillmentDTO & BuyerReceiptCapabilityDTO & OrderResolutionDTO & {
  isOwnStore: boolean;
  items: (PurchaseLineSnapshotDTO & { id: string })[]; delivery: CheckoutDeliveryInput;
  allocation: { status: PaymentAllocationStatus } | null;
  history: { id: string; fromStatus: StoreOrderStatus | null; toStatus: StoreOrderStatus; actorType: OrderActorType; createdAt: string }[];
};
export type BuyerOrderListDTO = { items: BuyerStoreOrderSummaryDTO[]; page: number; pageSize: number; total: number };
export type BuyerCheckoutDTO = {
  id: string; publicNumber: string; status: CheckoutOrderStatus; currency: "UAH"; totalAmountMinor: string;
  createdAt: string; expiresAt: string; paidAt: string | null; serverNow: string; delivery: CheckoutDeliveryInput;
  storeOrders: BuyerStoreOrderDTO[]; latestPayment: BuyerPaymentDTO; successfulPayment: BuyerPaymentDTO | null;
  canPay: boolean; canRetry: boolean; version: number; canCancel: boolean;
};
export type CheckoutLineReference = { sourceCartItemId: string; orderItemId?: never } | { orderItemId: string; sourceCartItemId?: never };
export type CheckoutPriceChange = CheckoutLineReference & {
  oldRegularUnitPriceMinor: string; newRegularUnitPriceMinor: string;
  oldUnitPriceMinor: string; newUnitPriceMinor: string;
};
export type CheckoutBusinessErrorDetails =
  | { priceChanges: CheckoutPriceChange[] }
  | { unavailableItems: (CheckoutLineReference & { reason: "UNAVAILABLE" })[] }
  | { stockChanges: (CheckoutLineReference & { availableQuantity: number })[] }
  | { checkoutId: string };
