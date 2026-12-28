import { ApiError } from "../auth";
import type { PublicCategoryNode } from "../category-client";
import type { CatalogQuery, CatalogResult, CatalogSchema } from "./types";
import { serializeCatalogState } from "./state";
import type { PublicCollection } from "@marketplace/shared";
import type { CatalogRouteScope } from "./types";

async function request<T>(path: string, signal: AbortSignal): Promise<T> {
  const controller = new AbortController(); const onAbort = () => controller.abort();
  signal.addEventListener("abort", onAbort, { once: true });
  if (signal.aborted) controller.abort();
  const timer = window.setTimeout(() => controller.abort(), 20000);
  try {
    const response = await fetch(`/api/v1${path}`, { credentials: "omit", cache: "no-store", signal: controller.signal });
    const payload = await response.json().catch(() => undefined);
    if (!response.ok) throw new ApiError(response.status, payload?.error?.code || "REQUEST_FAILED",
      response.status === 404 ? "Обрану категорію, магазин або добірку не знайдено чи вони більше не доступні." : payload?.error?.message || "Не вдалося завантажити каталог.");
    if (!payload?.data) throw new ApiError(502, "INVALID_RESPONSE", "Сервіс повернув неповні дані каталогу.");
    return payload.data as T;
  } catch (error) {
    if (signal.aborted || error instanceof ApiError) throw error;
    throw new ApiError(0, "NETWORK_ERROR", "Немає з’єднання з каталогом. Спробуйте ще раз.");
  } finally { window.clearTimeout(timer); signal.removeEventListener("abort", onAbort); }
}
export const getCatalogTree = (signal: AbortSignal) => request<{ items: PublicCategoryNode[] }>("/categories/tree", signal);
export const getCatalogSchema = (id: string, signal: AbortSignal) => request<CatalogSchema>(`/categories/${encodeURIComponent(id)}/schema`, signal);
export const getCatalog = (query: CatalogQuery, signal: AbortSignal) => request<CatalogResult>(`/products?${serializeCatalogState(query)}`, signal);
export async function getScopedCatalog(scope: CatalogRouteScope, query: CatalogQuery, signal: AbortSignal): Promise<{ catalog: CatalogResult; collection: PublicCollection | null }> {
  if (query.storeId || query.collectionId) throw new ApiError(400, "VALIDATION_ERROR", "Магазин і добірка визначаються адресою сторінки.");
  const base = `/stores/${encodeURIComponent(scope.storeSlug)}`;
  const search = serializeCatalogState(query);
  if (scope.collectionSlug) return request<{ catalog: CatalogResult; collection: PublicCollection }>(`${base}/collections/${encodeURIComponent(scope.collectionSlug)}?${search}`, signal);
  return { catalog: await request<CatalogResult>(`${base}/products?${search}`, signal), collection: null };
}

export const getStoreSuggestions = (q: string, signal: AbortSignal) => request<import("@marketplace/shared").PublicStoreDirectoryDTO>(`/stores?${new URLSearchParams({ q, page: "1", pageSize: "3" })}`, signal);
