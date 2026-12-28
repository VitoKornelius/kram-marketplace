import { ApiError, apiRequest } from "./auth";

export type CategoryStatus = "ACTIVE" | "INACTIVE";
export type AttributeType = "TEXT" | "NUMBER" | "BOOLEAN" | "SELECT" | "MULTISELECT";
export type PublicCategory = {
  id: string; parentId: string | null; name: string; slug: string; path: string; sortOrder: number; isLeaf: boolean;
};
export type PublicCategoryNode = PublicCategory & { children: PublicCategoryNode[] };
export type AdminCategory = PublicCategory & {
  status: CategoryStatus; version: number; createdAt: string; updatedAt: string;
  usage: { children: number; attributes: number; products: number; stores: number; comparisons: number };
};
export type AdminCategoryNode = AdminCategory & { children: AdminCategoryNode[] };
export type AdminOption = {
  id: string; attributeId: string; label: string; value: string; sortOrder: number;
  isActive: boolean; createdAt: string; updatedAt: string;
  usage: { productSelections: number; productOptionValues: number };
};
export type AdminAttribute = {
  id: string; categoryId: string; name: string; slug: string; type: AttributeType;
  required: boolean; filterable: boolean; comparable: boolean; variantable: boolean;
  unit: string | null; displayOrder: number; options: AdminOption[];
  status: CategoryStatus; firstUsedAt: string | null; createdAt: string; updatedAt: string;
  usage: { productValues: number; productOptions: number };
};
export type CategorySchema = { category: AdminCategory; attributes: AdminAttribute[] };
export type CategoryMutation = { path: string; method: "POST" | "PATCH" | "DELETE"; body: Record<string, unknown> };

export const getAdminCategoryTree = () => apiRequest<{ items: AdminCategoryNode[] }>("/admin/categories/tree");
export const getCategorySchema = (id: string) => apiRequest<CategorySchema>(`/admin/categories/${encodeURIComponent(id)}/attributes`);

export async function getPublicCategoryTree(): Promise<{ items: PublicCategoryNode[] }> {
  const controller = new AbortController(); const timeout = window.setTimeout(() => controller.abort(), 20000);
  try {
    const response = await fetch("/api/v1/categories/tree", { signal: controller.signal, cache: "no-store", credentials: "same-origin" });
    const payload = await response.json().catch(() => undefined);
    if (!response.ok) throw new ApiError(response.status, payload?.error?.code || "REQUEST_FAILED", payload?.error?.message || "Не вдалося завантажити категорії.");
    if (!Array.isArray(payload?.data?.items)) throw new ApiError(502, "INVALID_RESPONSE", "Не вдалося отримати перелік категорій.");
    return payload.data;
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(0, "NETWORK_ERROR", "Немає з’єднання із сервісом категорій. Спробуйте ще раз.");
  } finally { window.clearTimeout(timeout); }
}

export function flattenCategories<T extends PublicCategory & { children: T[] }>(nodes: T[], parentLabel = ""): { node: T; label: string }[] {
  return nodes.flatMap(node => {
    const label = parentLabel ? `${parentLabel} / ${node.name}` : node.name;
    return [{ node, label }, ...flattenCategories(node.children, label)];
  });
}

export function createCategoryAttempt() {
  type Attempt = { signature: string; key: string; request: CategoryMutation };
  let attempt: Attempt | null = null;
  const send = async (current: Attempt): Promise<void> => {
    try {
      await apiRequest<unknown>(current.request.path, current.request.method, current.request.body, { "Idempotency-Key": current.key });
      if (attempt === current) attempt = null;
    } catch (error) {
      const uncertain = error instanceof ApiError && (error.status === 0 || error.status >= 500 || error.code === "IDEMPOTENCY_IN_PROGRESS");
      if (!uncertain && attempt === current) attempt = null;
      throw error;
    }
  };
  return {
    clear() { attempt = null; },
    async run(request: CategoryMutation): Promise<void> {
      const signature = JSON.stringify(request);
      if (attempt && attempt.signature !== signature) {
        throw new ApiError(409, "UNRESOLVED_OPERATION", "Попередній запит ще не підтверджено. Повторіть його або оновіть дані перед новою дією.");
      }
      // Detach the normalized payload from caller-owned form state. An uncertain
      // create must never become a second create by replacing its payload or key.
      if (!attempt) attempt = { signature, key: crypto.randomUUID(), request: JSON.parse(signature) as CategoryMutation };
      await send(attempt);
    },
    async retry(): Promise<void> {
      if (!attempt) throw new ApiError(409, "NO_UNRESOLVED_OPERATION", "Немає непідтвердженого запиту. Оновіть дані перед наступною дією.");
      await send(attempt);
    },
  };
}

export function requiredText(value: string, field: string, max: number, label: string) {
  const normalized = value.trim();
  if (!normalized || normalized.length > max) throw new ApiError(400, "VALIDATION_ERROR", "Перевірте позначені поля.", [{ field, message: `${label}: від 1 до ${max} символів.` }]);
  return normalized;
}

export function categorySlug(value: string) {
  const slug = requiredText(value.toLowerCase(), "slug", 80, "Адреса");
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) throw new ApiError(400, "VALIDATION_ERROR", "Перевірте адресу.", [{ field: "slug", message: "Латинські літери, цифри та одиночні дефіси між словами." }]);
  return slug;
}

export function sortNumber(value: string, field: string) {
  const number = Number(value);
  if (!value.trim() || !Number.isInteger(number) || number < 0 || number > 2147483647) throw new ApiError(400, "VALIDATION_ERROR", "Перевірте порядок відображення.", [{ field, message: "Вкажіть ціле число від 0 до 2147483647." }]);
  return number;
}
