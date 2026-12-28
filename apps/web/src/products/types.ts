import type { AttributeType, PublicCategory } from "../category-client";

export type ProductStatus = "DRAFT" | "ACTIVE" | "ARCHIVED" | "BLOCKED";
export type AttributeInput = { attributeId: string; value: string | boolean | string[] };
export type Product = {
  id: string; storeId: string; categoryId: string; name: string; slug: string; description: string;
  publicationStatus: ProductStatus; hasVariants: boolean; version: number; sku: string | null;
  priceMinor: string; salePriceMinor: string | null; effectivePriceMinor: string; currency: "UAH";
  stockQuantity: number | null; availability: "IN_STOCK" | "OUT_OF_STOCK"; publiclyVisible: boolean;
  visibilityReason: string | null; publishedAt: string | null; blockedAt: string | null; blockedReason: string | null;
  createdAt: string; updatedAt: string;
};
export type ProductImage = { id: string; url: string | null; previewPath: string | null; altText: string | null; position: number; isPrimary: boolean };
export type ProductAttribute = AttributeInput & {
  name: string; type: AttributeType; unit: string | null; isAvailable: boolean;
  selectedOptions: { id: string; label: string; value: string; isAvailable: boolean }[];
};
export type ProductOption = { id: string; productId: string; name: string; position: number; categoryAttributeId: string | null; canonicalAvailable: boolean; values: { id: string; productOptionId: string; label: string; value: string; position: number; categoryAttributeOptionId: string | null; canonicalAvailable: boolean }[] };
export type SelectionOption = { id: string; name: string; position: number; values: { id: string; label: string; position: number }[] };
export type Variant = { id: string; productId: string; sku: string; optionValueIds: string[]; priceOverrideMinor: string | null; salePriceOverrideMinor: string | null; regularPriceMinor: string; effectivePriceMinor: string; discountPercent: number | null; stockQuantity: number; isActive: boolean; availability: "IN_STOCK" | "OUT_OF_STOCK"; createdAt: string; updatedAt: string };
export type VariantSummary = { activeVariantCount: number; inStockVariantCount: number; minEffectivePriceMinor: string | null; maxEffectivePriceMinor: string | null };
export type ProductDetail = {
  product: Product;
  store: { id: string; name: string; slug: string; status: string; ownerStatus: string };
  category: { id: string; name: string; path: string; status: string; isLeaf: boolean; breadcrumbs: { id: string; name: string; path: string }[] };
  images: ProductImage[]; attributes: ProductAttribute[];
  history: { id: string; fromStatus: ProductStatus | null; toStatus: ProductStatus; actorType: "OWNER" | "ADMIN"; reason: string | null; createdAt: string }[];
  owner?: { id: string; status: string };
  options: ProductOption[]; variants: Variant[]; variantSummary: VariantSummary;
  modeTransition: { to: "SIMPLE" | "VARIANTS"; allowed: boolean; reason: string | null };
};
export type Pagination = { page: number; pageSize: number; total: number; totalPages: number };
export type ProductList = { items: (Product & { categoryName: string; primaryImage: ProductImage | null; variantSummary: VariantSummary })[]; pagination: Pagination };
export type InventoryList = { items: { id: string; reason: string; reasonText: string | null; quantityBefore: number; quantityDelta: number; quantityAfter: number; createdAt: string; targetType: "PRODUCT" | "VARIANT"; productId: string | null; variantId: string | null; sku: string | null; actor: { id: string; displayName: string | null } | null; operationKey: string; metadata: { reasonText?: string; requestId?: string } | null }[]; pagination: Pagination };
export type StockList = { items: { productId: string; variantId: string | null; productName: string; variantLabel: string | null; sku: string; stockQuantity: number; isActive: boolean; publicationStatus: ProductStatus; lowStockThreshold: number }[]; pagination: Pagination };
export type Upload = { id: string; previewPath: string; contentType: string; byteSize: number; width: number; height: number; expiresAt: null };
export type PublicSchema = { category: PublicCategory; attributes: {
  id: string; categoryId: string; name: string; slug: string; type: AttributeType; required: boolean; variantable: boolean; unit: string | null;
  displayOrder: number; options: { id: string; attributeId: string; label: string; value: string; sortOrder: number }[];
}[] };
export type PublicProductDetail = {
  product: Pick<Product, "id" | "name" | "slug" | "description" | "sku" | "priceMinor" | "salePriceMinor" | "effectivePriceMinor" | "currency" | "stockQuantity" | "availability" | "hasVariants"> & { discountPercent: number | null; rating: number | null; reviewCount: number; reviewSummary: import("@marketplace/shared").ProductReviewSummary };
  store: { id: string; name: string; slug: string; logoUrl: string | null; rating: number | null; reviewCount: number };
  category: { id: string; name: string; path: string; breadcrumbs: { id: string; name: string; path: string }[] };
  images: (Omit<ProductImage, "previewPath" | "url"> & { url: string })[];
  attributes: { attributeId: string; name: string; type: AttributeType; unit: string | null; displayValue: string }[];
  options: SelectionOption[]; variants: Variant[]; variantSummary: VariantSummary;
};
