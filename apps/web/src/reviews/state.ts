import type { CreateProductReviewInput, CreateStoreReviewInput, CreateReviewReplyInput, EditProductReviewInput, EditStoreReviewInput, EditReviewReplyInput, DeleteReviewInput, ModerateReviewInput, ModerateReviewReplyInput, ReviewMutationReceipt, ReviewTargetType, ReviewStatus } from "@marketplace/shared";
import { ApiError, apiRequest } from "../auth";

export type ReviewContext = "BUYER" | "SELLER" | "ADMIN";
export type ReviewCommand = { targetId: string } & (
  | { action: "CREATE_PRODUCT"; context: "BUYER"; body: CreateProductReviewInput }
  | { action: "CREATE_STORE"; context: "BUYER"; body: CreateStoreReviewInput }
  | { action: "EDIT_PRODUCT"; context: "BUYER"; body: EditProductReviewInput }
  | { action: "EDIT_STORE"; context: "BUYER"; body: EditStoreReviewInput }
  | { action: "DELETE_PRODUCT" | "DELETE_STORE"; context: "BUYER"; body: DeleteReviewInput }
  | { action: "CREATE_REPLY"; context: "SELLER"; body: CreateReviewReplyInput }
  | { action: "EDIT_REPLY"; context: "SELLER"; body: EditReviewReplyInput }
  | { action: "HIDE_REVIEW" | "RESTORE_REVIEW"; context: "ADMIN"; body: ModerateReviewInput }
  | { action: "HIDE_REPLY" | "RESTORE_REPLY"; context: "ADMIN"; body: ModerateReviewReplyInput }
);
export function reviewRequest(command: ReviewCommand) {
  const id = encodeURIComponent(command.targetId);
  switch (command.action) {
    case "CREATE_PRODUCT": return { path: `/products/${id}/reviews`, method: "POST" };
    case "CREATE_STORE": return { path: `/orders/${id}/store-review`, method: "POST" };
    case "EDIT_PRODUCT": return { path: `/product-reviews/${id}`, method: "PATCH" };
    case "EDIT_STORE": return { path: `/store-reviews/${id}`, method: "PATCH" };
    case "DELETE_PRODUCT": return { path: `/product-reviews/${id}`, method: "DELETE" };
    case "DELETE_STORE": return { path: `/store-reviews/${id}`, method: "DELETE" };
    case "CREATE_REPLY": return { path: "/seller/review-replies", method: "POST" };
    case "EDIT_REPLY": return { path: `/seller/review-replies/${id}`, method: "PATCH" };
    case "HIDE_REVIEW": case "RESTORE_REVIEW": return { path: `/admin/reviews/${id}/${command.action === "HIDE_REVIEW" ? "hide" : "restore"}`, method: "POST" };
    case "HIDE_REPLY": case "RESTORE_REPLY": return { path: `/admin/review-replies/${id}/${command.action === "HIDE_REPLY" ? "hide" : "restore"}`, method: "POST" };
  }
}
export type ReviewState = { userId: string | null; active: boolean; admin: boolean; denied: boolean; phase: "idle" | "pending" | "uncertain" | "confirmed" | "error"; command: ReviewCommand | null; error: unknown; result: ReviewMutationReceipt | null };
export const emptyReviewState: ReviewState = { userId: null, active: false, admin: false, denied: false, phase: "idle", command: null, error: null, result: null };
export const reviewLocked = (state: ReviewState) => !state.active || state.denied || ["pending", "uncertain", "confirmed"].includes(state.phase);
const finalized = new Set(["STATUS_CONFLICT", "VERSION_CONFLICT", "VERSION_LIMIT_REACHED", "REVIEW_NOT_ELIGIBLE", "REVIEW_ALREADY_EXISTS", "REVIEW_REPLY_ALREADY_EXISTS"]);
type Intent = { owner: string; key: string; command: ReviewCommand; phase: ReviewState["phase"]; error: unknown; result: ReviewMutationReceipt | null; serial: number; uncertain: boolean };
export function createReviewStore() {
  let state = emptyReviewState; let current: Intent | null = null; let generation = 0;
  const retained = new Map<string, Intent>(); const listeners = new Set<() => void>();
  const emit = (patch: Partial<ReviewState>) => { state = { ...state, ...patch }; listeners.forEach(listener => listener()); };
  const publish = (intent: Intent) => { if (current === intent && state.userId === intent.owner) emit({ command: intent.command, phase: intent.phase, error: intent.error, result: intent.result }); };
  const permitted = (command: ReviewCommand) => !!state.userId && state.active && !state.denied && (command.context !== "ADMIN" || state.admin);
  const send = async (intent: Intent) => {
    const epoch = generation; const serial = ++intent.serial; intent.phase = "pending"; intent.error = null; publish(intent);
    try {
      const request = reviewRequest(intent.command);
      const result = await apiRequest<ReviewMutationReceipt>(request.path, request.method, intent.command.body, { "Idempotency-Key": intent.key });
      if (epoch !== generation || serial !== intent.serial || current !== intent) return false;
      intent.phase = "confirmed"; intent.error = null; intent.result = result; publish(intent); return true;
    } catch (error) {
      if (epoch !== generation || serial !== intent.serial || current !== intent) return false;
      const api = error instanceof ApiError ? error : null;
      const terminal = !!api && api.status === 409 && finalized.has(api.code);
      const unknown = !api || api.status === 0 || api.status === 401 || api.status === 408 || api.status >= 500 || api.code === "IDEMPOTENCY_IN_PROGRESS" || intent.uncertain && !terminal;
      intent.phase = unknown ? "uncertain" : "error"; intent.uncertain = unknown; intent.error = error; publish(intent);
      if (api?.status === 401) emit({ denied: true });
      return false;
    }
  };
  return {
    snapshot: () => state,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    setActor(userId: string | null, active = true, admin = false) {
      if (state.userId === userId && state.active === active && state.admin === admin && !state.denied) return;
      generation += 1;
      if (current && ["pending", "uncertain", "confirmed"].includes(current.phase)) {
        if (current.phase === "pending") { current.serial += 1; current.phase = "uncertain"; current.uncertain = true; }
        retained.set(current.owner, current);
      } else if (current) retained.delete(current.owner);
      current = userId ? retained.get(userId) ?? null : null;
      state = { ...emptyReviewState, userId, active, admin }; if (current) publish(current); else emit({});
    },
    run(command: ReviewCommand) {
      if (!permitted(command) || reviewLocked(state)) return Promise.resolve(false);
      // Review bodies contain scalar fields only. Snapshot before sending so a
      // form edit cannot change a retained request after a lost response.
      const copy = Object.freeze({ ...command, body: Object.freeze({ ...command.body }) }) as ReviewCommand;
      current = { owner: state.userId!, key: crypto.randomUUID(), command: copy, phase: "idle", error: null, result: null, serial: 0, uncertain: false };
      return send(current);
    },
    retry() { return current && current.phase === "uncertain" && current.owner === state.userId && permitted(current.command) ? send(current) : Promise.resolve(false); },
    acknowledge() {
      if (!current || ["pending", "uncertain"].includes(current.phase)) return false;
      retained.delete(current.owner); current = null; emit({ command: null, phase: "idle", error: null, result: null }); return true;
    },
    hasUnresolved() { return [current, ...retained.values()].some(intent => intent && ["pending", "uncertain"].includes(intent.phase)); },
  };
}
export const validRating = (rating: number) => Number.isInteger(rating) && rating >= 1 && rating <= 5;
export function validReviewText(value: string, max = 5000, required = false) {
  const normalized = value.trim();
  return (!required || normalized.length > 0) && Array.from(normalized).length <= max && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u.test(normalized);
}
export type ReviewFilters = { type: ReviewTargetType; status: ReviewStatus | ""; page: number; reviewId: string | null; reply?: "PRESENT" | "ABSENT" };
export function parseReviewFilters(search: string, admin = false, seller = false): ReviewFilters {
  const params = new URLSearchParams(search); const types = admin ? ["PRODUCT_REVIEW", "STORE_REVIEW", "REVIEW_REPLY"] : ["PRODUCT_REVIEW", "STORE_REVIEW"];
  for (const key of params.keys()) if (!["type", "status", "page", "reviewId", "replyId", ...(seller ? ["reply"] : [])].includes(key) || params.getAll(key).length > 1) throw new Error("Некоректні параметри списку відгуків.");
  const type = params.get("type") ?? "PRODUCT_REVIEW"; const status = params.get("status") ?? ""; const page = params.get("page") ?? "1";
  if (!types.includes(type) || !["", "PUBLISHED", "HIDDEN", ...(type === "REVIEW_REPLY" ? [] : ["USER_DELETED"])].includes(status) || !/^[1-9]\d{0,5}$/.test(page) || Number(page) > 100000) throw new Error("Перевірте тип, стан і номер сторінки відгуків.");
  const reply = params.get("reply");
  if (reply !== null && !["PRESENT", "ABSENT"].includes(reply)) throw new Error("Некоректний фільтр відповіді магазину.");
  const reviewId = params.get("reviewId");
  if (reviewId !== null && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(reviewId)) throw new Error("Некоректний ідентифікатор відгуку.");
  return { type: type as ReviewTargetType, status: status as ReviewFilters["status"], page: reviewId ? 1 : Number(page), reviewId: reviewId?.toLowerCase() ?? null, ...(reply ? { reply: reply as "PRESENT" | "ABSENT" } : {}) };
}
export function reviewListPath(context: ReviewContext, filters: ReviewFilters) {
  const params = new URLSearchParams({ type: filters.type, page: String(filters.reviewId ? 1 : filters.page), pageSize: "20" });
  if (filters.reviewId) params.set("reviewId", filters.reviewId);
  else {
    if (filters.status) params.set("status", filters.status);
    if (context === "SELLER" && filters.reply) params.set("reply", filters.reply);
  }
  return `${context === "BUYER" ? "/reviews/mine" : context === "SELLER" ? "/seller/reviews" : "/admin/reviews"}?${params}`;
}
