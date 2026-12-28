import type { ComparisonAttribute, ComparisonDetail, ComparisonIndex, ComparisonItem, ComparisonSummary } from "@marketplace/shared";
import { ApiError, apiRequest, safeReturnUrl } from "../auth";

type Membership = ComparisonSummary["items"][number];
export type ComparisonState = {
  userId: string | null; denied: boolean; count: number | null;
  status: "idle" | "loading" | "ready" | "error"; error: unknown; operationError: unknown;
  membership: Record<string, Membership | null | undefined>;
  index: ComparisonIndex | null; categoryId: string | null; detail: ComparisonDetail | null; pending: boolean;
};
export const emptyComparisonState: ComparisonState = {
  userId: null, denied: false, count: null, status: "idle", error: null, operationError: null,
  membership: {}, index: null, categoryId: null, detail: null, pending: false,
};
export const comparisonForUser = (state: ComparisonState, userId: string | null) => userId && state.userId === userId ? state : emptyComparisonState;
export const comparisonHref = (categoryId?: string | null) => categoryId ? `/compare?${new URLSearchParams({ categoryId })}` : "/compare";
export function comparisonLoginHref(location: { pathname: string; search: string; hash: string }) {
  return `/login?returnUrl=${encodeURIComponent(safeReturnUrl(`${location.pathname}${location.search}${location.hash}`))}`;
}
export function parseComparisonCategory(search: string): string | null {
  const params = new URLSearchParams(search); const id = params.get("categoryId");
  if (Array.from(params.keys()).some(key => key !== "categoryId") || params.getAll("categoryId").length > 1
    || id !== null && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) throw new Error("Перевірте адресу категорії порівняння.");
  return id?.toLowerCase() ?? null;
}
// Canonical values keep false, zero, missing and option identities distinct.
export function differentAttributes(attributes: ComparisonAttribute[], items: ComparisonItem[]) {
  const visible = items.filter(item => item.product !== null);
  if (visible.length < 2) return [];
  return attributes.filter(attribute => {
    const values = visible.map(item => {
      const value = attribute.values[item.productId]?.value ?? null;
      return JSON.stringify(Array.isArray(value) ? [...new Set(value)].sort() : value);
    });
    return new Set(values).size > 1;
  });
}
export type ComparisonAction =
  | { kind: "add"; categoryId: string; productId: string; selectedVariantId: string | null }
  | { kind: "replace"; categoryId: string; productId: string; selectedVariantId: string | null; expectedSelectedVariantId: string | null }
  | { kind: "remove"; categoryId: string; productId: string }
  | { kind: "clear"; categoryId: string };

export function createComparisonStore(publish: (userId: string) => void = () => {}) {
  let state = emptyComparisonState; let generation = 0; let serial = 0;
  let selectedCategory: string | null = null; let viewing = false; let scheduled = false;
  let flight: Promise<void> | null = null;
  const registered = new Map<string, number>(); const listeners = new Set<() => void>();
  const emit = (patch: Partial<ComparisonState>) => { state = { ...state, ...patch }; listeners.forEach(listener => listener()); };
  const current = (owner: number) => owner === generation && !!state.userId && !state.denied;
  const invalidate = () => { serial += 1; flight = null; };
  const isDenied = (error: unknown) => error instanceof ApiError && (error.status === 401 || error.code === "ACCOUNT_BLOCKED");
  const deny = (error: unknown) => { generation += 1; invalidate(); emit({ ...emptyComparisonState, userId: state.userId, denied: true, status: "error", error }); };
  const refresh = (force = false): Promise<void> => {
    if (!state.userId || state.denied || state.pending) return Promise.resolve();
    if (flight && !force) return flight;
    const owner = generation; const request = ++serial; const ids = [...registered.keys()];
    const category = selectedCategory; const page = viewing;
    emit({ status: "loading", error: null });
    const work = async () => {
      try {
        const chunks: string[][] = []; for (let start = 0; start < ids.length; start += 100) chunks.push(ids.slice(start, start + 100));
        if (!chunks.length) chunks.push([]);
        const [index, summaries] = await Promise.all([
          apiRequest<ComparisonIndex>("/comparisons"),
          Promise.all(chunks.map(chunk => apiRequest<ComparisonSummary>(`/comparisons/summary${chunk.length ? `?${new URLSearchParams({ productIds: chunk.join(",") })}` : ""}`))),
        ]);
        if (!current(owner) || request !== serial) return;
        const categoryId = page ? category ?? index.lists[0]?.categoryId ?? null : null;
        let detail: ComparisonDetail | null = null;
        if (categoryId) {
          try { detail = await apiRequest<ComparisonDetail>(`/comparisons/${encodeURIComponent(categoryId)}`); }
          catch (error) {
            // Clearing a retained hidden category can remove its last owned row.
            if (!(error instanceof ApiError && error.status === 404 && !index.lists.some(list => list.categoryId === categoryId))) throw error;
          }
        }
        if (!current(owner) || request !== serial) return;
        const membership: ComparisonState["membership"] = Object.fromEntries(ids.map(id => [id, null]));
        summaries.forEach(summary => summary.items.forEach(item => { membership[item.productId] = item; }));
        detail?.items.forEach(item => { membership[item.productId] = { productId: item.productId, categoryId: detail!.categoryId, selectedVariantId: item.selectedVariantId }; });
        emit({ index, detail, categoryId, membership, count: index.count, status: "ready", error: null });
      } catch (error) {
        if (!current(owner) || request !== serial) return;
        if (isDenied(error)) deny(error);
        else emit({ status: "error", error, index: null, detail: null, membership: {}, count: null });
      } finally { if (request === serial) flight = null; }
    };
    flight = work(); return flight;
  };
  const schedule = () => {
    if (scheduled) return; scheduled = true;
    queueMicrotask(() => { scheduled = false; void refresh(); });
  };
  return {
    snapshot: () => state,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    setUser(userId: string | null, restored = false) {
      if (state.userId === userId && !(restored && state.denied)) return;
      generation += 1; invalidate(); emit({ ...emptyComparisonState, userId });
    },
    watchProduct(productId: string) {
      registered.set(productId, (registered.get(productId) ?? 0) + 1);
      if (state.membership[productId] === undefined) { invalidate(); schedule(); }
      return () => { const count = registered.get(productId) ?? 0; if (count <= 1) registered.delete(productId); else registered.set(productId, count - 1); };
    },
    setPage(categoryId: string | null, active = true) {
      if (selectedCategory === categoryId && viewing === active) return;
      selectedCategory = categoryId; viewing = active; invalidate(); emit({ categoryId: null, detail: null }); schedule();
    },
    refresh, scheduleRefresh: schedule,
    invalidate(userId: unknown) { if (userId === state.userId && !state.denied) { invalidate(); schedule(); } },
    async run(action: ComparisonAction): Promise<boolean> {
      if (!state.userId || state.denied || state.pending) return false;
      const owner = generation; const userId = state.userId;
      invalidate(); emit({ pending: true, count: null, operationError: null });
      const base = `/comparisons/${encodeURIComponent(action.categoryId)}`;
      let success = false;
      try {
        if (action.kind === "clear") await apiRequest(base, "DELETE");
        else if (action.kind === "remove") await apiRequest(`${base}/items/${encodeURIComponent(action.productId)}`, "DELETE");
        else if (action.kind === "add") await apiRequest(`${base}/items`, "POST", { productId: action.productId, selectedVariantId: action.selectedVariantId });
        else await apiRequest(`${base}/items/${encodeURIComponent(action.productId)}`, "PATCH", { selectedVariantId: action.selectedVariantId, expectedSelectedVariantId: action.expectedSelectedVariantId });
        if (!current(owner)) return false;
        success = true; publish(userId);
      } catch (error) {
        if (!current(owner)) return false;
        if (isDenied(error)) { deny(error); return false; }
        emit({ operationError: error });
        // An unknown receipt may still have committed; other tabs should reconcile too.
        publish(userId);
      } finally {
        if (current(owner)) { emit({ pending: false, membership: {} }); await refresh(true); }
      }
      return success;
    },
  };
}
