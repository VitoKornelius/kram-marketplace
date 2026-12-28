import type { FavoriteSort } from "@marketplace/shared";

export type AttributeFilter =
  | { attributeId: string; kind: "text"; value: string }
  | { attributeId: string; kind: "options"; optionIds: string[] }
  | { attributeId: string; kind: "number"; min: string | null; max: string | null }
  | { attributeId: string; kind: "boolean"; value: boolean };

export type CatalogQuery = {
  q: string | null;
  categoryId: string | null;
  storeId: string | null;
  collectionId: string | null;
  priceFromMinor: string | null;
  priceToMinor: string | null;
  inStock: boolean;
  sale: boolean;
  productRatingMin: number | null;
  storeRatingMin: number | null;
  sort: "relevance" | "newest" | "price_asc" | "price_desc" | "rating_desc";
  page: number;
  attributes: AttributeFilter[];
};

/** Server-only projection controls; never accepted by the public query parser. */
export type CatalogProjectionOptions = {
  productIds?: string[];
  limit?: number;
  order?: "CATALOG" | "MANUAL";
};

/** Owned membership scope is server-only and cannot be supplied to public Catalog routes. */
export type FavoriteProjectionQuery = { actorId: string; page: number; sort: Exclude<FavoriteSort, "recent"> };

export type CollectionVisibility = {
  visibleProductCount: number;
  suggestedCategoryId: string | null;
  image: { url: string; altText: string | null } | null;
};

export type CategoryLink = { id: string; name: string; path: string };
export type CatalogCard = {
  id: string; name: string; slug: string; hasVariants: boolean; currency: "UAH";
  store: { id: string; name: string; slug: string; rating: number | null; reviewCount: number };
  category: CategoryLink;
  image: { id: string; url: string; altText: string | null } | null;
  rating: number | null; reviewCount: number;
  availability: "IN_STOCK" | "OUT_OF_STOCK";
  price: {
    minMinor: string | null; maxMinor: string | null; isFrom: boolean;
    representativeVariantId: string | null; representativeRegularMinor: string | null;
    representativeStockQuantity: number | null; discountPercent: number | null;
  };
  matchingVariantCount: number;
  matchingInStockVariantCount: number;
  publishedAt: string | null;
};
export type CatalogResult = {
  query: CatalogQuery;
  items: CatalogCard[];
  pagination: { page: number; pageSize: 24; total: number; totalPages: number };
  context: {
    category: (CategoryLink & { isLeaf: boolean }) | null;
    categoryNavigation?: (CategoryLink & { count: number })[]; breadcrumbs: CategoryLink[]; children: CategoryLink[];
    store: { id: string; name: string; slug: string } | null;
    collection: { id: string; name: string; slug: string } | null;
  };
};
