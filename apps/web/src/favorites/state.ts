import type { FavoriteList, FavoriteMutationResult, FavoriteSort, FavoriteSummary } from "@marketplace/shared";
import { ApiError, apiRequest, safeReturnUrl } from "../auth";
import type { CatalogCard } from "../catalog/types";

type ReadStatus = "idle" | "loading" | "ready" | "error";
export type FavoriteQuery = { page: number; sort: FavoriteSort };
export type FavoritesState = {
  userId: string | null; denied: boolean; count: number | null;
  status: ReadStatus; error: unknown;
  membership: Record<string, boolean | undefined>;
  pending: Record<string, boolean>; errors: Record<string, unknown>;
  list: { query: FavoriteQuery | null; data: FavoriteList<CatalogCard> | null; status: ReadStatus; error: unknown };
};
export const emptyFavoritesState: FavoritesState = {
  userId: null, denied: false, count: null, status: "idle", error: null,
  membership: {}, pending: {}, errors: {}, list: { query: null, data: null, status: "idle", error: null },
};
export const favoriteSorts: { value: FavoriteSort; label: string }[] = [
  { value: "recent", label: "Нещодавно додані" }, { value: "price_asc", label: "Від дешевих до дорогих" },
  { value: "price_desc", label: "Від дорогих до дешевих" }, { value: "rating_desc", label: "За рейтингом" },
];
export function parseFavoriteQuery(search: string): FavoriteQuery {
  const params = new URLSearchParams(search); const rawPage = params.get("page") ?? "1"; const sort = params.get("sort") ?? "recent";
  if (Array.from(params.keys()).some(key => key !== "page" && key !== "sort") || params.getAll("page").length > 1 || params.getAll("sort").length > 1
    || !/^[1-9]\d*$/.test(rawPage) || !Number.isSafeInteger(Number(rawPage)) || !Number.isSafeInteger((Number(rawPage) - 1) * 24)
    || !favoriteSorts.some(item => item.value === sort)) throw new Error("Перевірте номер сторінки та спосіб сортування обраного.");
  return { page: Number(rawPage), sort: sort as FavoriteSort };
}
export function favoritesHref(query: FavoriteQuery) {
  return `/favorites?${new URLSearchParams({ page: String(query.page), sort: query.sort })}`;
}
export function favoriteLoginHref(location: { pathname: string; search: string; hash: string }) {
  return `/login?returnUrl=${encodeURIComponent(safeReturnUrl(`${location.pathname}${location.search}${location.hash}`))}`;
}
// Hooks use this in render, before the identity synchronization layout effect.
export function favoritesForUser(state: FavoritesState, userId: string | null): FavoritesState {
  return userId && state.userId === userId ? state : emptyFavoritesState;
}

export function createFavoritesStore(publish: (userId: string) => void = () => {}) {
  let state: FavoritesState = emptyFavoritesState;
  let generation = 0; let summarySerial = 0; let listSerial = 0; let readStamp = 0; let countStamp = 0;
  let summaryFlight: Promise<void> | null = null; let listFlight: Promise<void> | null = null;
  let tail: Promise<unknown> = Promise.resolve(); let scheduled = false;
  let listQuery: FavoriteQuery | null = null;
  const registered = new Map<string, number>();
  const membershipStamps = new Map<string, number>();
  const listeners = new Set<() => void>();
  const emit = (patch: Partial<FavoritesState>) => { state = { ...state, ...patch }; listeners.forEach(listener => listener()); };
  const current = (owner: number) => generation === owner && state.userId !== null && !state.denied;
  const writing = () => Object.keys(state.pending).length > 0;
  const invalidateReads = () => { summarySerial += 1; listSerial += 1; countStamp = ++readStamp; summaryFlight = null; listFlight = null; };
  const denied = (error: unknown) => error instanceof ApiError && (error.status === 401 || error.code === "ACCOUNT_BLOCKED");
  const clearPrivateState = (error: unknown) => {
    generation += 1; invalidateReads(); membershipStamps.clear(); tail = Promise.resolve();
    emit({ ...emptyFavoritesState, userId: state.userId, denied: true, status: "error", error,
      list: { query: listQuery, data: null, status: "error", error } });
  };
  const mergeMembership = (values: Record<string, boolean | undefined>, stamp: number) => {
    const membership = { ...state.membership };
    for (const [id, value] of Object.entries(values)) {
      if ((membershipStamps.get(id) ?? 0) > stamp) continue;
      membershipStamps.set(id, stamp); membership[id] = value;
    }
    return membership;
  };
  const refreshSummary = (force = false): Promise<void> => {
    if (!state.userId || state.denied || writing()) return Promise.resolve();
    if (summaryFlight && !force) return summaryFlight;
    const owner = generation; const serial = ++summarySerial; const stamp = ++readStamp; countStamp = stamp;
    const ids = [...registered.keys()];
    // Each request contains at most 100 distinct visible products, never the entire saved list.
    const chunks: string[][] = []; for (let offset = 0; offset < ids.length; offset += 100) chunks.push(ids.slice(offset, offset + 100));
    if (!chunks.length) chunks.push([]);
    emit({ status: "loading", error: null });
    const work = async () => {
      const values: Record<string, boolean> = {}; let count: number | null = null;
      try {
        for (const chunk of chunks) {
          const query = chunk.length ? `?${new URLSearchParams({ productIds: chunk.join(",") })}` : "";
          const result = await apiRequest<FavoriteSummary>(`/favorites/summary${query}`);
          if (!current(owner) || serial !== summarySerial) return;
          const saved = new Set(result.savedProductIds); chunk.forEach(id => { values[id] = saved.has(id); }); count = result.count;
        }
        if (!current(owner) || serial !== summarySerial) return;
        emit({ membership: mergeMembership(values, stamp), ...(countStamp === stamp ? { count } : {}), status: "ready", error: null });
      } catch (error) {
        if (!current(owner) || serial !== summarySerial) return;
        if (denied(error)) clearPrivateState(error);
        else emit({ membership: mergeMembership(Object.fromEntries(ids.map(id => [id, undefined])), stamp),
          ...(countStamp === stamp ? { count: null } : {}), status: "error", error });
      } finally {
        if (serial === summarySerial) summaryFlight = null;
      }
    };
    summaryFlight = work(); return summaryFlight;
  };
  const refreshList = (force = false): Promise<void> => {
    if (!state.userId || state.denied || writing() || !listQuery) return Promise.resolve();
    if (listFlight && !force) return listFlight;
    const owner = generation; const serial = ++listSerial; const stamp = ++readStamp; countStamp = stamp; const query = listQuery;
    emit({ list: { ...state.list, query, status: "loading", error: null } });
    const flight = apiRequest<FavoriteList<CatalogCard>>(favoritesHref(query)).then(data => {
      if (!current(owner) || serial !== listSerial) return;
      emit({ list: { query, data, status: "ready", error: null },
        membership: mergeMembership(Object.fromEntries(data.items.map(item => [item.productId, true])), stamp),
        ...(countStamp === stamp ? { count: data.count } : {}) });
    }).catch(error => {
      if (!current(owner) || serial !== listSerial) return;
      if (denied(error)) clearPrivateState(error);
      else emit({ list: { query, data: null, status: "error", error }, ...(countStamp === stamp ? { count: null } : {}) });
    }).finally(() => { if (serial === listSerial) listFlight = null; });
    listFlight = flight; return flight;
  };
  const refresh = async (force = false) => { await Promise.all([refreshSummary(force), refreshList(force)]); };
  const schedule = () => {
    if (scheduled) return; scheduled = true;
    queueMicrotask(() => { scheduled = false; if (state.userId && !state.denied && !writing()) void refresh(); });
  };
  return {
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    snapshot: () => state,
    setUser(userId: string | null, restored = false) {
      if (state.userId === userId && !(state.denied && restored)) return;
      generation += 1; invalidateReads(); membershipStamps.clear(); tail = Promise.resolve();
      state = { ...emptyFavoritesState, userId, list: { query: listQuery, data: null, status: "idle", error: null } }; emit({});
    },
    watchProduct(productId: string) {
      registered.set(productId, (registered.get(productId) ?? 0) + 1);
      if (state.membership[productId] === undefined) {
        // A request already in flight did not include this new visible product.
        // Supersede it once in the microtask batch, preserving the no-N+1 boundary.
        summarySerial += 1; summaryFlight = null; schedule();
      }
      return () => { const count = registered.get(productId) ?? 0; if (count <= 1) registered.delete(productId); else registered.set(productId, count - 1); };
    },
    setListQuery(query: FavoriteQuery | null) {
      if (listQuery?.page === query?.page && listQuery?.sort === query?.sort) return;
      listQuery = query; listSerial += 1; listFlight = null;
      emit({ list: { query, data: null, status: "idle", error: null } });
      if (query) schedule();
    },
    refresh,
    scheduleRefresh: schedule,
    async setFavorite(productId: string, isFavorite: boolean): Promise<boolean> {
      if (!state.userId || state.denied || state.pending[productId]) return false;
      const owner = generation; const userId = state.userId;
      invalidateReads();
      emit({ count: null, status: "loading", error: null, pending: { ...state.pending, [productId]: true },
        errors: { ...state.errors, [productId]: null }, list: { ...state.list, status: listQuery ? "loading" : "idle" } });
      // Serialize this session's writes; an earlier receipt can never overwrite a later count.
      // Counts from receipts are deliberately not merged; a post-settlement read is authoritative.
      const operation = tail.then(async () => {
        if (!current(owner)) return false;
        let success = false;
        try {
          const result = await apiRequest<FavoriteMutationResult>(`/favorites/${encodeURIComponent(productId)}`, isFavorite ? "PUT" : "DELETE");
          if (!current(owner)) return false;
          emit({ membership: mergeMembership({ [productId]: result.isFavorite }, ++readStamp) });
          publish(userId); success = true;
        } catch (error) {
          if (!current(owner)) return false;
          if (denied(error)) { clearPrivateState(error); return false; }
          emit({ membership: mergeMembership({ [productId]: undefined }, ++readStamp), errors: { ...state.errors, [productId]: error } });
        } finally {
          if (current(owner)) {
            const pending = { ...state.pending }; delete pending[productId]; emit({ pending });
            // Ambiguous network failures also reconcile by GET, without replaying a toggle.
            if (!writing()) await refresh(true);
          }
        }
        return success;
      });
      tail = operation.catch(() => {}); return operation;
    },
    invalidate(userId: unknown) { if (userId === state.userId && !state.denied) { invalidateReads(); schedule(); } },
  };
}
