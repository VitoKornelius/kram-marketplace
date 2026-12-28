import { ApiError, apiRequest } from "../auth";
import type { ProductDetail, ProductList, PublicProductDetail, PublicSchema, InventoryList, StockList, Upload, Variant } from "./types";

export async function publicRequest<T>(path: string): Promise<T> {
  const controller = new AbortController(); const timeout = window.setTimeout(() => controller.abort(), 20000);
  try {
    const response = await fetch(`/api/v1${path}`, { credentials: "omit", cache: "no-store", signal: controller.signal });
    const payload = await response.json().catch(() => undefined);
    if (!response.ok) throw new ApiError(response.status, payload?.error?.code || "REQUEST_FAILED", response.status === 404 ? "Товар або категорію не знайдено." : payload?.error?.message || "Не вдалося завантажити дані.");
    if (!payload?.data) throw new ApiError(502, "INVALID_RESPONSE", "Не вдалося отримати дані сервісу.");
    return payload.data;
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(0, "NETWORK_ERROR", "Немає з’єднання із сервісом. Спробуйте ще раз.");
  } finally { window.clearTimeout(timeout); }
}
export const getProducts = (query: string, admin = false) => apiRequest<ProductList>(`/${admin ? "admin" : "seller"}/products?${query}`);
export const getProduct = (id: string, admin = false) => apiRequest<ProductDetail>(`/${admin ? "admin" : "seller"}/products/${encodeURIComponent(id)}`);
export const getInventory = (id: string, page: number, variantId?: string) => apiRequest<InventoryList>(`/seller/products/${encodeURIComponent(id)}/inventory?page=${page}&pageSize=10${variantId ? `&variantId=${encodeURIComponent(variantId)}` : ""}`);
export const getStock = (query: string) => apiRequest<StockList>(`/seller/inventory?${query}`);
export const confirmVariantSelection = (id: string, optionValueIds: string[]) => publicRequest<{ variant: Variant }>(`/products/${encodeURIComponent(id)}/variant-selection?${new URLSearchParams({ optionValueIds: optionValueIds.join(",") })}`);
export const getPublicProduct = (id: string) => publicRequest<PublicProductDetail>(`/products/${encodeURIComponent(id)}`);
export const getProductSchema = (id: string) => publicRequest<PublicSchema>(`/categories/${encodeURIComponent(id)}/schema`);

export type ProductRequest = { path: string; method: "POST" | "PATCH" | "PUT" | "DELETE"; body: Record<string, unknown> | Blob; label: string; kind?: "create" | "upload" };
type Retained = { key: string; request: ProductRequest; uncertain: boolean };
export type OperationState = { phase: "idle" | "pending" | "uncertain" | "confirmed" | "conflict" | "error"; label?: string; error?: unknown; result?: unknown; kind?: ProductRequest["kind"] };
const operations = new Map<string, ReturnType<typeof createProductOperation>>();
const staged = new Map<string, Upload>();
// These product/storefront refusals are finalized by the idempotency transaction.
// Auth, validation, transport, limiter and expired-key responses can happen before
// that transaction and cannot resolve an earlier unknown business outcome.
const terminalBusinessCodes = new Set([
  "STATUS_CONFLICT", "VERSION_CONFLICT", "OWNER_BLOCKED", "CATEGORY_UNAVAILABLE", "CATEGORY_NOT_LEAF", "CATEGORY_INACTIVE",
  "PRODUCT_SLUG_EXISTS", "SKU_ALREADY_EXISTS", "PRODUCT_INCOMPLETE", "PRODUCT_CATEGORY_MIGRATION_REQUIRED",
  "PRODUCT_VARIANTS_UNSUPPORTED", "IMAGE_LIMIT_REACHED", "IMAGE_ALREADY_ATTACHED", "IMAGE_REQUIRED",
  "IMAGE_ORDER_INVALID", "INSUFFICIENT_STOCK", "STOCK_LIMIT_EXCEEDED", "UPLOAD_LIMIT_REACHED",
  "PRODUCT_MODE_CHANGE_NOT_ALLOWED", "VARIANT_COMBINATION_EXISTS", "VARIANT_CONFIGURATION_LOCKED", "VARIANT_LIMIT_REACHED",
  "VARIANT_PRICE_CONFLICT", "VARIANT_OPTIONS_INCOMPLETE", "ATTRIBUTE_VALUE_OVERLAP",
  "COLLECTION_SLUG_EXISTS", "DRAFT_EXISTS", "DESIGN_REFERENCES_INVALID",
  "CART_ITEM_UNAVAILABLE", "CART_LIMIT_REACHED", "CART_AMOUNT_LIMIT_EXCEEDED", "CART_VERSION_LIMIT_REACHED",
  "PRICE_CHANGED", "CHECKOUT_SELECTION_EMPTY", "CHECKOUT_ITEMS_UNAVAILABLE", "CHECKOUT_AMOUNT_LIMIT_EXCEEDED",
  "CHECKOUT_QUOTE_EXPIRED", "CHECKOUT_QUOTE_STALE", "CHECKOUT_QUOTE_USED",
  "PAYMENT_ATTEMPT_PENDING", "CHECKOUT_EXPIRED", "VERSION_LIMIT_REACHED",
  "ORDER_HAS_ACTIVE_DISPUTE", "ORDER_HAS_ACTIVE_RETURN", "TRACKING_ALREADY_USED",
  "DISPUTE_ALREADY_EXISTS", "RETURN_WORKFLOW_UNAVAILABLE", "EVIDENCE_LIMIT_REACHED",
  "EVIDENCE_ALREADY_ATTACHED", "UPLOAD_NOT_AVAILABLE",
  "RETURN_ALREADY_EXISTS", "RETURN_DETAILS_REQUIRED", "RETURN_DISPATCHED_REQUIRES_ADJUDICATION",
  "EVIDENCE_NOT_AVAILABLE",
  "SLUG_ALREADY_EXISTS",
]);
export const getStagedUpload = (scope: string) => staged.get(scope);
export const forgetStagedUpload = (scope: string) => { staged.delete(scope); };
export function getProductOperation(scope: string) {
  let operation = operations.get(scope);
  if (!operation) { operation = createProductOperation(); operations.set(scope, operation); }
  return operation;
}
export function retainUpload(scope: string, upload: Upload) { staged.set(scope, upload); }

export function createProductOperation() {
  let retained: Retained | null = null;
  let state: OperationState = { phase: "idle" };
  const listeners = new Set<() => void>();
  const emit = (next: OperationState) => { state = next; listeners.forEach(listener => listener()); };
  const send = async () => {
    const current = retained!;
    emit({ phase: "pending", label: current.request.label, kind: current.request.kind });
    try {
      const result = await apiRequest(current.request.path, current.request.method, current.request.body, { "Idempotency-Key": current.key });
      retained = null;
      // Keep a successful response until a live read reconciles it. Create identity
      // survives route changes so a lost navigation cannot accidentally create twice.
      emit({ phase: "confirmed", result, label: current.request.label, kind: current.request.kind });
      return result;
    } catch (error) {
      const terminal = error instanceof ApiError && (error.status === 409 && terminalBusinessCodes.has(error.code)
        || error.status === 400 && (error.code === "DESIGN_INCOMPLETE" || current.request.path === "/seller/store/settings" && error.code === "CATEGORY_UNAVAILABLE"));
      const uncertain = !(error instanceof ApiError) || error.status === 0 || error.status >= 500 || error.code === "IDEMPOTENCY_IN_PROGRESS" || current.uncertain && !terminal;
      const conflict = error instanceof ApiError && (error.code === "VERSION_CONFLICT" || error.code === "STATUS_CONFLICT");
      if (uncertain) current.uncertain = true;
      if (!uncertain) retained = null;
      emit({ phase: uncertain ? "uncertain" : conflict ? "conflict" : "error", error, label: current.request.label, kind: current.request.kind });
      throw error;
    }
  };
  return {
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    snapshot: () => state,
    async run(request: ProductRequest) {
      if (retained || state.phase === "confirmed" || state.phase === "conflict") throw new ApiError(409, "UNRESOLVED_OPERATION", "Спершу підтвердьте попередню дію або оновіть дані.");
      const body = typeof Blob !== "undefined" && request.body instanceof Blob ? request.body : JSON.parse(JSON.stringify(request.body)) as Record<string, unknown>;
      retained = { key: crypto.randomUUID(), request: { ...request, body }, uncertain: false };
      return send();
    },
    async retry() {
      if (!retained || state.phase !== "uncertain") throw new ApiError(409, "NO_UNRESOLVED_OPERATION", "Немає непідтвердженої дії для повторення.");
      return send();
    },
    reconcile() {
      // Reading current state cannot prove an uncertain create/upload failed.
      if (retained) return false;
      emit({ phase: "idle" }); return true;
    },
  };
}

if (typeof window !== "undefined") window.addEventListener("beforeunload", event => {
  if ([...operations.values()].some(operation => ["pending", "uncertain"].includes(operation.snapshot().phase))) { event.preventDefault(); event.returnValue = ""; }
});
