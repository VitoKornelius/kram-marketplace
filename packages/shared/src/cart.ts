/** Cart V1: all monetary values are decimal minor-unit strings, calculated by the server. */
export type CartIssue = "SELECTED_ITEMS_UNAVAILABLE" | "AMOUNT_LIMIT_EXCEEDED";
export type CartUnavailabilityReason = "PRODUCT_UNAVAILABLE" | "STORE_UNAVAILABLE" | "CATEGORY_UNAVAILABLE"
  | "VARIANT_UNAVAILABLE" | "OUT_OF_STOCK" | "INSUFFICIENT_STOCK" | "AMOUNT_LIMIT_EXCEEDED";
export type CartDisplaySnapshot = {
  version: 1; productName: string; variantLabel: string | null; sku: string | null;
  storeName: string; storeSlug: string;
};
export type CartItemDTO = {
  id: string; productId: string; variantId: string | null; quantity: number; isSelected: boolean;
  addedAt: string; updatedAt: string; product: { name: string; href: string | null };
  variantLabel: string | null; sku: string | null; image: { url: string; altText: string } | null;
  displaySource: "CURRENT" | "ADDED_SNAPSHOT" | "UNAVAILABLE";
  availableQuantity: number | null; maxQuantity: number | null;
  regularUnitPriceMinor: string | null; effectiveUnitPriceMinor: string | null;
  lineSubtotalMinor: string | null; addedUnitPriceMinor: string | null; priceChanged: boolean | null;
  eligible: boolean; unavailabilityReason: CartUnavailabilityReason | null;
};
export type CartGroupDTO = {
  store: { id: string; name: string; slug: string | null; href: string | null };
  items: CartItemDTO[]; eligibleSelectedSubtotalMinor: string | null;
  selectableCount: number; selectedSelectableCount: number;
};
export type CartDTO = {
  id: string; version: number; currency: "UAH"; updatedAt: string; pricedAt: string;
  lineCount: number; unitCount: number; selectedLineCount: number; selectedUnitCount: number;
  eligibleSelectedLineCount: number; eligibleSelectedUnitCount: number; selectedUnavailableCount: number;
  groups: CartGroupDTO[]; eligibleSelectedSubtotalMinor: string | null;
  selectionReady: boolean; issues: CartIssue[];
};
export type CartMutationReceipt = { cartId: string; version: number; changed: boolean; affectedItemIds: string[] };
export type CartAddReceipt = CartMutationReceipt & { itemId: string; quantity: number; isSelected: boolean; created: boolean };
export type CartAddInput = { productId: string; variantId: string | null; quantity: number };
export type CartQuantityInput = { expectedVersion: number; quantity: number };
export type CartRemoveInput = { expectedVersion: number };
export type CartSelectionInput = { expectedVersion: number; cartItemIds: string[]; isSelected: boolean };
