import { ApiError, apiRequest } from "../auth";
import { publicRequest } from "../products/client";
import type { CollectionWarning, SellerCollection, SellerCollectionSummary, StoreDesign, StoreDesignList, StorePagination, Storefront, StorefrontPreview, StoreReviewPage } from "@marketplace/shared";
import type { CatalogCard } from "../catalog/types";
export type CollectionList = { items: SellerCollectionSummary[]; pagination: StorePagination };
export const getCollections = (page = 1, q = "", status = "") => apiRequest<CollectionList>(`/seller/collections?${new URLSearchParams({ page: String(page), pageSize: "20", ...(q ? { q } : {}), ...(status ? { status } : {}) })}`);
export const getCollection = (id: string) => apiRequest<SellerCollection>(`/seller/collections/${encodeURIComponent(id)}`);
export const getDesigns = (page = 1) => apiRequest<StoreDesignList>(`/seller/store/designs?page=${page}&pageSize=20`);
export const getDesign = (id: string) => apiRequest<StoreDesign>(`/seller/store/designs/${encodeURIComponent(id)}`);
export const getDesignPreview = (id: string) => apiRequest<StorefrontPreview<CatalogCard>>(`/seller/store/designs/${encodeURIComponent(id)}/preview`);
export const getStorefront = (slug: string) => publicRequest<Storefront<CatalogCard>>(`/stores/${encodeURIComponent(slug)}`);
export type StorefrontSource = { data: Storefront<CatalogCard>; reviewPage: null } | { data: null; reviewPage: StoreReviewPage };
export async function getStorefrontSource(slug: string, allowCatalogFallback: boolean): Promise<StorefrontSource> {
  try { return { data: await getStorefront(slug), reviewPage: null }; }
  catch (error) {
    if (!allowCatalogFallback || !(error instanceof ApiError) || error.status !== 404) throw error;
    // A store can have reviews before it publishes a builder design. Resolve
    // public visibility and the real summary before exposing a fallback shell.
    const reviewPage = await publicRequest<StoreReviewPage>(`/stores/${encodeURIComponent(slug)}/reviews?pageSize=1`);
    return { data: null, reviewPage };
  }
}
export type { CollectionWarning };
