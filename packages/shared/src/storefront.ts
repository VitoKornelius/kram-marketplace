/** Store Builder V1 wire contract. Money/product cards are supplied by the catalog type. */
import type { StoreReviewsProjection } from "./reviews.js";
export type StoreTemplate = "CLASSIC" | "MODERN";
export type StorePage = "HOME" | "CATALOG" | "ABOUT" | "REVIEWS";
export type StoreTarget = { type: "PRODUCT"; id: string } | { type: "COLLECTION"; id: string } | { type: "STORE_PAGE"; page: StorePage };
export type StoreImageInput = { mediaId: string; altText: string };
export type StoreImage = { url: string; altText: string };
export type StoreButtonInput = { label: string; target: StoreTarget };
export type StoreButton = { label: string; href: string };
export type StoreAlignment = "LEFT" | "CENTER" | "RIGHT";
export type StoreGlobalConfig = {
  displayName: string; shortDescription: string; logoMediaId: string | null;
  primaryColor: string; secondaryColor: string; font: "SYSTEM" | "SERIF" | "MONO";
  buttonStyle: "ROUNDED" | "SQUARE";
  header: { showSearch: boolean; menu: { label: string; target: StoreTarget }[] };
  announcement: { enabled: boolean; text: string; target: StoreTarget | null };
  footer: { text: string };
};
export type StoreSectionConfigMap = {
  HERO: { title: string; subtitle: string; image: StoreImageInput | null; button: StoreButtonInput | null; align: StoreAlignment; size: "SMALL" | "MEDIUM" | "LARGE"; overlay: boolean };
  COLLECTION_LIST: { title: string; collectionIds: string[]; itemsPerRow: 3 | 4 | 5 };
  FEATURED_PRODUCTS: { title: string; source: { type: "MANUAL"; productIds: string[] } | { type: "COLLECTION"; collectionId: string }; limit: number; itemsPerRow: 2 | 3 | 4; showAll: boolean };
  NEW_PRODUCTS: { title: string; limit: number; itemsPerRow: 2 | 3 | 4; showAll: boolean };
  PROMO_BANNER: { title: string; subtitle: string; image: StoreImageInput | null; button: StoreButtonInput | null; align: StoreAlignment };
  IMAGE_WITH_TEXT: { title: string; body: string; image: StoreImageInput | null; imageSide: "LEFT" | "RIGHT"; button: StoreButtonInput | null };
  STORE_REVIEWS: { title: string; limit: number; showAll: boolean };
  TEXT_BLOCK: { title: string; body: string; align: StoreAlignment };
};
export type StoreSectionType = keyof StoreSectionConfigMap;
export type StoreSectionDraft = { [K in StoreSectionType]: { id: string; type: K; position: number; isVisible: boolean; config: StoreSectionConfigMap[K] } }[StoreSectionType];
export type StoreDesignSummary = {
  id: string; storeId: string; versionNumber: number; revision: number; configVersion: 1;
  status: "DRAFT" | "PUBLISHED" | "ARCHIVED"; template: StoreTemplate;
  createdAt: string; publishedAt: string | null;
};
export type StoreDesign = StoreDesignSummary & { globalConfig: StoreGlobalConfig; sections: StoreSectionDraft[] };
export type StorePagination = { page: number; pageSize: number; total: number; totalPages: number };
export type StoreDesignList = { draft: StoreDesign | null; activePublished: StoreDesignSummary | null; history: StoreDesignSummary[]; pagination: StorePagination };
export type CollectionWarning = { productId: string; productName: string; reason: string };
export type SellerCollectionSummary = {
  id: string; storeId: string; name: string; slug: string; description: string | null;
  imageMediaId: string | null; image: StoreImage | null; status: "ACTIVE" | "INACTIVE";
  type: "MANUAL"; version: number; visibleProductCount: number; createdAt: string; updatedAt: string;
};
export type SellerCollection = SellerCollectionSummary & { productIds: string[]; warnings: CollectionWarning[] };
export type PublicCollection = {
  id: string; storeId: string; name: string; slug: string; description: string | null;
  image: StoreImage | null; type: "MANUAL"; visibleProductCount: number; suggestedCategoryId: string | null;
};
export type PublicStoreGlobalConfig = Omit<StoreGlobalConfig, "logoMediaId" | "header" | "announcement"> & {
  logo: StoreImage | null; header: { showSearch: boolean; menu: StoreButton[] };
  announcement: { enabled: boolean; text: string; href: string | null };
};
type ResolvedVisual<T> = Omit<T, "image" | "button"> & { image: StoreImage | null; button: StoreButton | null };
export type HydratedSectionConfigMap = {
  HERO: ResolvedVisual<StoreSectionConfigMap["HERO"]>;
  COLLECTION_LIST: Omit<StoreSectionConfigMap["COLLECTION_LIST"], "collectionIds">;
  FEATURED_PRODUCTS: Omit<StoreSectionConfigMap["FEATURED_PRODUCTS"], "source">;
  NEW_PRODUCTS: StoreSectionConfigMap["NEW_PRODUCTS"];
  PROMO_BANNER: ResolvedVisual<StoreSectionConfigMap["PROMO_BANNER"]>;
  IMAGE_WITH_TEXT: ResolvedVisual<StoreSectionConfigMap["IMAGE_WITH_TEXT"]>;
  STORE_REVIEWS: StoreSectionConfigMap["STORE_REVIEWS"];
  TEXT_BLOCK: StoreSectionConfigMap["TEXT_BLOCK"];
};
export type EmptyStoreReviews = StoreReviewsProjection;
export type HydratedStoreSection<TProduct> = { [K in StoreSectionType]: {
  id: string; type: K; position: number; config: HydratedSectionConfigMap[K];
  products: TProduct[]; collections: PublicCollection[]; reviews: EmptyStoreReviews; showAllHref: string | null;
} }[StoreSectionType];
export type Storefront<TProduct> = {
  store: { id: string; name: string; slug: string; shortDescription: string | null; rating: number | null; reviewCount: number };
  design: { id: string; versionNumber: number; template: StoreTemplate; globalConfig: PublicStoreGlobalConfig };
  sections: HydratedStoreSection<TProduct>[];
};
export type StorefrontPreview<TProduct> = Storefront<TProduct> & { warnings: string[] };
