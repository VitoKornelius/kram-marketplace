import { ApiError, apiRequest } from "./auth";

export type StoreStatus = "DRAFT" | "PENDING_REVIEW" | "REJECTED" | "ACTIVE" | "BLOCKED";
export type StoreDto = {
  id: string; ownerId: string; name: string; slug: string; shortDescription: string;
  description: string | null; logoUrl: string | null; primaryCategoryId: string | null;
  status: StoreStatus; version: number; submittedAt: string | null; reviewedAt: string | null;
  moderationReason: string | null; blockedAt: string | null; createdAt: string; updatedAt: string;
};
export type StoreHistory = {
  id: string; fromStatus: StoreStatus | null; toStatus: StoreStatus;
  actorType: "OWNER" | "ADMIN"; reason: string | null; createdAt: string;
};
export type StoreOwner = {
  id: string; firstName: string; lastName: string; email: string; phone: string | null; status: "ACTIVE" | "BLOCKED";
};
export type SellerStore = { store: StoreDto | null; history: StoreHistory[] };
export type StoreDetail = { store: StoreDto; owner: StoreOwner; history: StoreHistory[] };
export type StoreList = {
  items: (StoreDto & { owner: StoreOwner })[];
  pagination: { page: number; pageSize: number; totalItems: number; totalPages: number };
};
export type StoreInput = { name: string; slug: string; shortDescription: string; description: string | null; primaryCategoryId: string | null };
export type ModerationAction = "approve" | "reject" | "block" | "unblock";

export const getSellerStore = () => apiRequest<SellerStore>("/seller/store");
export const createStore = (input: StoreInput) => apiRequest<{ store: StoreDto }>("/seller/store", "POST", input);
export const updateStore = (input: StoreInput, expectedVersion: number) => apiRequest<{ store: StoreDto }>("/seller/store", "PATCH", { ...input, expectedVersion });
export const getStoreDetail = (id: string) => apiRequest<StoreDetail>(`/admin/stores/${encodeURIComponent(id)}`);
export const getStores = (query: { page: number; status: string; search: string }) => {
  const params = new URLSearchParams({ page: String(query.page), pageSize: "10" });
  if (query.status) params.set("status", query.status);
  if (query.search) params.set("search", query.search);
  return apiRequest<StoreList>(`/admin/stores?${params}`);
};

// Keep an uncertain attempt's key and payload together. A retry after a lost response
// may replay a historical result, so callers always read the live resource afterwards.
export function createStoreAttempt() {
  let attempt: { signature: string; key: string } | null = null;
  return {
    clear() { attempt = null; },
    async run(path: string, body: unknown): Promise<void> {
      const signature = JSON.stringify({ path, body });
      if (attempt?.signature !== signature) attempt = { signature, key: crypto.randomUUID() };
      try {
        await apiRequest<{ store: StoreDto }>(path, "POST", body, { "Idempotency-Key": attempt.key });
        attempt = null;
      } catch (error) {
        // These failures leave the outcome unknown; reuse exactly this attempt on retry.
        const uncertain = error instanceof ApiError && (error.status === 0 || error.status >= 500 || error.code === "IDEMPOTENCY_IN_PROGRESS");
        if (!uncertain) attempt = null;
        throw error;
      }
    },
  };
}

const reservedSlugs = new Set(["admin", "api", "auth", "seller", "catalog", "search", "login", "register", "profile", "cart", "checkout", "orders", "store", "stores"]);
export function validateStore(input: StoreInput): StoreInput {
  const normalized = { ...input, name: input.name.trim(), slug: input.slug.trim().toLowerCase(), shortDescription: input.shortDescription.trim(), description: input.description?.trim() || null };
  const details: { field: string; message: string }[] = [];
  if (!normalized.name || normalized.name.length > 100) details.push({ field: "name", message: "Вкажіть назву від 1 до 100 символів." });
  if (normalized.slug.length < 3 || normalized.slug.length > 80 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(normalized.slug)) details.push({ field: "slug", message: "Використайте 3–80 латинських літер, цифр або одиночних дефісів між словами." });
  else if (reservedSlugs.has(normalized.slug)) details.push({ field: "slug", message: "Цю адресу зарезервовано. Оберіть іншу." });
  if (!normalized.shortDescription || normalized.shortDescription.length > 240) details.push({ field: "shortDescription", message: "Додайте короткий опис від 1 до 240 символів." });
  if (normalized.description && normalized.description.length > 10000) details.push({ field: "description", message: "Повний опис має містити не більше 10 000 символів." });
  if (details.length) throw new ApiError(400, "VALIDATION_ERROR", "Перевірте позначені поля.", details);
  return normalized;
}
