export type ComparisonCategory = { id: string; name: string; path: string };
export type ComparisonVariant = {
  id: string; sku: string; label: string;
  options: { name: string; value: string }[];
  regularPriceMinor: string; salePriceMinor: string | null; effectivePriceMinor: string;
  discountPercent: number | null; stockQuantity: number;
  availability: "IN_STOCK" | "OUT_OF_STOCK";
};
export type ComparisonProduct = {
  id: string; categoryId: string; name: string; slug: string; hasVariants: boolean;
  image: { url: string; altText: string | null } | null;
  store: { id: string; name: string; slug: string; rating: number | null; reviewCount: number };
  rating: number | null; reviewCount: number; currency: string;
  sku: string | null; regularPriceMinor: string | null; salePriceMinor: string | null;
  effectivePriceMinor: string | null; discountPercent: number | null;
  stockQuantity: number | null; availability: "IN_STOCK" | "OUT_OF_STOCK" | "UNAVAILABLE";
  selectedVariant: ComparisonVariant | null; variants: ComparisonVariant[];
};
export type ComparisonItem = {
  productId: string; selectedVariantId: string | null; position: number; addedAt: string;
  state: "PUBLIC" | "UNAVAILABLE" | "VARIANT_UNAVAILABLE";
  product: ComparisonProduct | null;
};
export type ComparisonCell = { value: string | boolean | string[] | null; displayValue: string | null };
export type ComparisonAttribute = {
  id: string; name: string; type: "TEXT" | "NUMBER" | "BOOLEAN" | "SELECT" | "MULTISELECT";
  unit: string | null; displayOrder: number; values: Record<string, ComparisonCell>;
};
export type ComparisonListSummary = {
  categoryId: string; category: ComparisonCategory | null; unavailable: boolean; count: number;
};
export type ComparisonIndex = { lists: ComparisonListSummary[]; count: number };
export type ComparisonSummary = {
  count: number;
  items: { productId: string; categoryId: string; selectedVariantId: string | null }[];
};
export type ComparisonDetail = ComparisonListSummary & {
  items: ComparisonItem[]; attributes: ComparisonAttribute[]; totalCount: number;
};
export type ComparisonMutationResult = { categoryId: string; productId: string | null; changed: boolean; count: number };
