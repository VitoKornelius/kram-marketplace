/** Block 11 wire contract; paid snapshots keep exact minor-unit strings. */
import type { CheckoutDeliveryInput, OrderActorType, PaymentAllocationStatus, PurchaseLineSnapshotDTO, StoreOrderStatus } from "./checkout.js";
import type { OrderResolutionDTO } from "./resolution.js";

export type ShipmentStatus = "PENDING" | "SHIPPED" | "RECEIVED_CONFIRMED";
export type FulfillmentVersionInput = { expectedVersion: number };
export type ShipOrderInput = FulfillmentVersionInput & { carrier: string; trackingNumber: string };
export type ConfirmReceiptInput = FulfillmentVersionInput & { acknowledged: true };
export type ShipmentDTO = {
  id: string; status: ShipmentStatus; carrier: string | null; trackingNumber: string | null;
  shippedAt: string | null; receivedConfirmedAt: string | null;
};
export type ReceiptBlockReason = "NOT_SHIPPED" | "ACTIVE_DISPUTE" | "ACTIVE_RETURN" | "STATE_CONFLICT";
export type OrderFulfillmentDTO = {
  version: number; confirmedAt: string | null; processingAt: string | null;
  shippedAt: string | null; completedAt: string | null; shipment: ShipmentDTO | null;
};
export type BuyerReceiptCapabilityDTO = { canConfirmReceipt: boolean; receiptBlockReason: ReceiptBlockReason | null };
export type OrderHistoryDTO = {
  id: string; fromStatus: StoreOrderStatus | null; toStatus: StoreOrderStatus;
  actorType: OrderActorType; createdAt: string;
};
export type SellerOrderStatus = Exclude<StoreOrderStatus, "PENDING_PAYMENT" | "EXPIRED">;
export type SellerOrderAction = "CONFIRM" | "START_PROCESSING" | "SHIP";
export type SellerStoreOrderSummaryDTO = {
  id: string; publicNumber: string; status: SellerOrderStatus; version: number;
  currency: "UAH"; itemsSubtotalMinor: string; lineCount: number; unitCount: number;
  createdAt: string; paidAt: string; shipment: ShipmentDTO | null; allocationStatus: PaymentAllocationStatus;
};
export type SellerStoreOrderDTO = SellerStoreOrderSummaryDTO & OrderFulfillmentDTO & OrderResolutionDTO & {
  isOwnStore: boolean;
  items: (PurchaseLineSnapshotDTO & { id: string })[]; delivery: CheckoutDeliveryInput;
  financial: { commissionRateBps: number; platformFeeMinor: string; sellerAmountMinor: string };
  history: OrderHistoryDTO[]; availableActions: SellerOrderAction[];
};
export type SellerOrderListDTO = { items: SellerStoreOrderSummaryDTO[]; page: number; pageSize: number; total: number };
export type FulfillmentReceipt = {
  storeOrderId: string; status: StoreOrderStatus; version: number;
  action: SellerOrderAction | "CONFIRM_RECEIPT"; shipmentId: string | null;
  shipmentStatus: ShipmentStatus | null; allocationStatus: PaymentAllocationStatus; occurredAt: string;
};
export type ShippedAttentionItemDTO = {
  storeOrderId: string; publicNumber: string;
  store: { id: string; name: string; status: "ACTIVE" | "BLOCKED" | "DRAFT" | "PENDING_REVIEW" | "REJECTED" };
  ownerBlocked: boolean; shippedAt: string; attentionAfter: string;
  carrier: string; trackingNumber: string; currency: "UAH"; itemsSubtotalMinor: string;
  status: "SHIPPED"; allocationStatus: "HELD"; hasActiveDispute: boolean; hasActiveReturn: boolean;
};
export type ShippedAttentionListDTO = {
  items: ShippedAttentionItemDTO[]; page: number; pageSize: number; total: number;
  thresholdDays: number; asOf: string;
};
