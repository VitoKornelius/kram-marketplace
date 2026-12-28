import type { PublicSchema } from "../products/types";

export type AttributeFilter =
  | { attributeId: string; kind: "text"; value: string }
  | { attributeId: string; kind: "options"; optionIds: string[] }
  | { attributeId: string; kind: "number"; min: string | null; max: string | null }
  | { attributeId: string; kind: "boolean"; value: boolean };
export type CatalogQuery = {
  q: string | null; categoryId: string | null; storeId: string | null; collectionId: string | null;
  priceFromMinor: string | null; priceToMinor: string | null; inStock: boolean; sale: boolean;
  productRatingMin: number | null; storeRatingMin: number | null;
  sort: "relevance" | "newest" | "price_asc" | "price_desc" | "rating_desc"; page: number; attributes: AttributeFilter[];
};
export type CategoryLink = { id: string; name: string; path: string };
export type CatalogCard = {
  id: string; name: string; slug: string; hasVariants: boolean; currency: "UAH";
  store: { id: string; name: string; slug: string; rating: number | null; reviewCount: number };
  category: CategoryLink; image: { id: string; url: string; altText: string | null } | null;
  rating: number | null; reviewCount: number; availability: "IN_STOCK" | "OUT_OF_STOCK";
  price: { minMinor: string | null; maxMinor: string | null; isFrom: boolean;
    representativeVariantId: string | null; representativeRegularMinor: string | null;
    representativeStockQuantity: number | null; discountPercent: number | null };
  matchingVariantCount: number; matchingInStockVariantCount: number; publishedAt: string | null;
};
export type CatalogResult = {
  query: CatalogQuery; items: CatalogCard[];
  pagination: { page: number; pageSize: 24; total: number; totalPages: number };
  context: { category: (CategoryLink & { isLeaf: boolean }) | null; categoryNavigation?: (CategoryLink & { count: number })[]; breadcrumbs: CategoryLink[];
    children: CategoryLink[]; store: { id: string; name: string; slug: string } | null;
    collection: { id: string; name: string; slug: string } | null };
};
// The public schema already excludes inactive metadata and includes filterable.
// Older product editor types omit that flag, so keep the catalog's contract explicit.
export type CatalogSchema = Omit<PublicSchema, "attributes"> & { attributes: (
  Omit<PublicSchema["attributes"][number], "options"> & { filterable: boolean; status?: "ACTIVE" | "INACTIVE";
    options: (PublicSchema["attributes"][number]["options"][number] & { isActive?: boolean })[] }
)[] };
export type CatalogScope = { storeId: string; collectionId?: string };
export type CatalogRouteScope = { storeSlug: string; collectionSlug?: string };
