import type { AddDisputeEvidenceInput, CancelCheckoutInput, CancelOrderInput, CheckoutCancellationReceipt, DisputeDetailDTO, DisputeReceipt, EvidenceReceipt, EvidenceUploadDTO, OpenDisputeInput, OrderResolutionDTO, ResolutionContext, ResolutionReceipt, ResolveDisputeInput, TakeDisputeInput } from "@marketplace/shared";
import type { AdminReceiveReturnInput, CancelReturnInput, DecideReturnInput, DenyReturnReceiptInput, ReceiveReturnInput, RequestReturnInput, ReturnReceipt, ShipReturnInput } from "@marketplace/shared";
import { ApiError, apiRequest } from "../auth";

type CommandBase = { targetId: string };
export type ResolutionCommand = CommandBase & (
  | { action: "CANCEL_CHECKOUT"; context: "BUYER"; body: CancelCheckoutInput }
  | { action: "CANCEL_ORDER"; context: ResolutionContext; body: CancelOrderInput }
  | { action: "OPEN_DISPUTE"; context: "BUYER"; body: OpenDisputeInput }
  | { action: "UPLOAD_EVIDENCE"; context: "BUYER" | "SELLER"; body: Blob }
  | { action: "ADD_EVIDENCE"; context: "BUYER" | "SELLER"; body: AddDisputeEvidenceInput }
  | { action: "TAKE"; context: "ADMIN"; body: TakeDisputeInput }
  | { action: "RESOLVE"; context: "ADMIN"; body: ResolveDisputeInput }
  | { action: "REQUEST_RETURN"; context: "BUYER"; body: RequestReturnInput }
  | { action: "APPROVE_RETURN" | "REJECT_RETURN"; context: "SELLER"; body: DecideReturnInput }
  | { action: "CANCEL_RETURN"; context: "BUYER"; body: CancelReturnInput }
  | { action: "SHIP_RETURN"; context: "BUYER"; body: ShipReturnInput }
  | { action: "RECEIVE_RETURN"; context: "SELLER"; body: ReceiveReturnInput }
  | { action: "RECEIVE_RETURN"; context: "ADMIN"; body: AdminReceiveReturnInput }
  | { action: "DENY_RETURN_RECEIPT"; context: "ADMIN"; body: DenyReturnReceiptInput }
);
export type ResolutionResult = CheckoutCancellationReceipt | DisputeReceipt | EvidenceReceipt | EvidenceUploadDTO | ResolutionReceipt | ReturnReceipt;
export type ResolutionState = {
  userId: string | null; active: boolean; admin: boolean; denied: boolean;
  command: ResolutionCommand | null; phase: "idle" | "pending" | "uncertain" | "confirmed" | "error";
  error: unknown; result: ResolutionResult | null; staged: Readonly<Record<string, EvidenceUploadDTO>>;
};
export const emptyResolutionState: ResolutionState = { userId: null, active: false, admin: false, denied: false, command: null, phase: "idle", error: null, result: null, staged: {} };
export const resolutionLocked = (state: ResolutionState) => state.denied || ["pending", "uncertain", "confirmed"].includes(state.phase);
export const contextPrefix = (context: ResolutionContext) => context === "BUYER" ? "" : context === "SELLER" ? "/seller" : "/admin";
export const stagedScope = (context: ResolutionContext, disputeId: string) => `${context}:${disputeId}`;
export const commandResource = (command: ResolutionCommand) => command.action === "CANCEL_CHECKOUT" ? "checkout" : ["CANCEL_ORDER", "OPEN_DISPUTE", "REQUEST_RETURN"].includes(command.action) ? "order" : ["APPROVE_RETURN", "REJECT_RETURN", "CANCEL_RETURN", "SHIP_RETURN", "RECEIVE_RETURN", "DENY_RETURN_RECEIPT"].includes(command.action) ? "return" : "dispute";
export function resolutionPath(command: ResolutionCommand) {
  const id = encodeURIComponent(command.targetId); const prefix = contextPrefix(command.context);
  switch (command.action) {
    case "CANCEL_CHECKOUT": return `/checkouts/${id}/cancel`;
    case "CANCEL_ORDER": return `${prefix}/orders/${id}/cancel`;
    case "OPEN_DISPUTE": return `/orders/${id}/disputes`;
    case "UPLOAD_EVIDENCE": return `${prefix}/disputes/${id}/uploads`;
    case "ADD_EVIDENCE": return `${prefix}/disputes/${id}/evidence`;
    case "TAKE": return `/admin/disputes/${id}/take`;
    case "RESOLVE": return `/admin/disputes/${id}/resolve`;
    case "REQUEST_RETURN": return `/orders/${id}/returns`;
    case "APPROVE_RETURN": return `/seller/returns/${id}/approve`;
    case "REJECT_RETURN": return `/seller/returns/${id}/reject`;
    case "CANCEL_RETURN": return `/returns/${id}/cancel`;
    case "SHIP_RETURN": return `/returns/${id}/ship`;
    case "RECEIVE_RETURN": return `${prefix}/returns/${id}/receive-and-refund`;
    case "DENY_RETURN_RECEIPT": return `/admin/returns/${id}/deny-receipt-and-release`;
  }
}
export const commandHref = (command: ResolutionCommand) => commandResource(command) === "checkout" ? `/checkout/${encodeURIComponent(command.targetId)}` : `${contextPrefix(command.context)}/${commandResource(command) === "order" ? "orders" : commandResource(command) === "return" ? "returns" : "disputes"}/${encodeURIComponent(command.targetId)}`;
export const exactOrderLookup = (value: string) => value.length >= 1 && value.length <= 64 ? `/admin/orders?${new URLSearchParams({ publicNumber: value })}` : null;
export function privateEvidencePath(path: string | null, context: ResolutionContext, disputeId: string): string | null {
  if (!path) return null;
  // Only the scoped API route may be fetched. Never follow a legacy image URL,
  // external URL, query parameter or server-supplied storage path.
  const prefix = `${contextPrefix(context)}/disputes/${encodeURIComponent(disputeId)}/uploads/`;
  const relative = path.startsWith("/api/v1/") ? path.slice(7) : path;
  return relative.startsWith(prefix) && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(relative.slice(prefix.length)) ? relative : null;
}
export function stagedEvidenceStatus(state: ResolutionState, context: ResolutionContext, detail: Pick<DisputeDetailDTO, "id" | "status" | "evidence" | "activeEvidencePhase" | "requiredReturnPending">) {
  const staged = state.staged[stagedScope(context, detail.id)];
  if (!staged) return null;
  const expectedPath = privateEvidencePath(`${contextPrefix(context)}/disputes/${encodeURIComponent(detail.id)}/uploads/${staged.uploadId}`, context, detail.id);
  const attached = !!expectedPath && detail.evidence.some(item => !item.imageUnavailable && privateEvidencePath(item.imagePath, context, detail.id) === expectedPath);
  const command = state.command;
  // A lost response leaves the upload staged locally even if attachment committed.
  // Current evidence can identify the photo, but only replay settles that command.
  const unresolved = command?.action === "ADD_EVIDENCE" && command.targetId === detail.id && command.body.uploadId === staged.uploadId && (state.phase === "pending" || state.phase === "uncertain");
  const closed = detail.status === "RESOLVED" && !detail.requiredReturnPending && !detail.activeEvidencePhase;
  return { attached, status: unresolved ? "UNRESOLVED" as const : attached ? "ATTACHED" as const : closed ? "NOT_ATTACHED" as const : "STAGED" as const };
}
export function completionText(authority: OrderResolutionDTO["completionAuthority"]) {
  return authority === "BUYER" ? "Покупець підтвердив отримання; замовлення завершено."
    : authority === "ADMIN" ? "Замовлення завершено за рішенням адміністратора; кошти в обліку передано магазину."
      : "Замовлення завершено. Підстава завершення в доступних записах не уточнена.";
}
export function shipmentCompletionLabel(authority: OrderResolutionDTO["completionAuthority"]) {
  return authority === "BUYER" ? "Отримання підтверджене покупцем" : authority === "ADMIN" ? "Завершено за рішенням адміністратора" : "Зафіксовано завершення відправлення";
}
// Only business refusals finalized inside the idempotency transaction can end
// an earlier unknown result. Authentication/validation/limiting cannot do so.
const finalized = new Set(["STATUS_CONFLICT", "VERSION_CONFLICT", "VERSION_LIMIT_REACHED", "CHECKOUT_EXPIRED", "ORDER_HAS_ACTIVE_DISPUTE", "ORDER_HAS_ACTIVE_RETURN", "STOCK_LIMIT_EXCEEDED", "UPLOAD_LIMIT_REACHED", "DISPUTE_ALREADY_EXISTS", "RETURN_WORKFLOW_UNAVAILABLE", "RETURN_ALREADY_EXISTS", "RETURN_DETAILS_REQUIRED", "RETURN_DISPATCHED_REQUIRES_ADJUDICATION", "EVIDENCE_LIMIT_REACHED", "EVIDENCE_NOT_AVAILABLE", "EVIDENCE_ALREADY_ATTACHED", "UPLOAD_NOT_AVAILABLE"]);
function immutableBody<T>(value: T): T {
  if (Array.isArray(value)) return Object.freeze(value.map(item => immutableBody(item))) as T;
  if (value && typeof value === "object") return Object.freeze(Object.fromEntries(Object.entries(value).map(([key, item]) => [key, immutableBody(item)]))) as T;
  return value;
}
type Intent = { owner: string; key: string; command: ResolutionCommand; phase: ResolutionState["phase"]; error: unknown; result: ResolutionResult | null; serial: number; uncertain: boolean };

export function createResolutionStore() {
  let state = emptyResolutionState; let generation = 0; let current: Intent | null = null;
  const retained = new Map<string, Intent>(); const uploads = new Map<string, Record<string, EvidenceUploadDTO>>();
  const listeners = new Set<() => void>();
  const emit = (patch: Partial<ResolutionState>) => { state = { ...state, ...patch }; listeners.forEach(listener => listener()); };
  const permitted = (command: ResolutionCommand) => !!state.userId && !state.denied && (command.context !== "ADMIN" || state.active && state.admin) && (command.action !== "CANCEL_CHECKOUT" || state.active);
  const publish = (intent: Intent) => {
    if (current === intent && state.userId === intent.owner) emit({ command: intent.command, phase: intent.phase, error: intent.error, result: intent.result, staged: { ...uploads.get(intent.owner) } });
  };
  const send = async (intent: Intent) => {
    const epoch = generation; const serial = ++intent.serial;
    intent.phase = "pending"; intent.error = null; publish(intent);
    try {
      const result = await apiRequest<ResolutionResult>(resolutionPath(intent.command), "POST", intent.command.body, { "Idempotency-Key": intent.key });
      if (epoch !== generation || serial !== intent.serial || current !== intent) return false;
      const saved = uploads.get(intent.owner) ?? {};
      if (intent.command.action === "UPLOAD_EVIDENCE") {
        saved[stagedScope(intent.command.context, intent.command.targetId)] = Object.freeze({ ...result as EvidenceUploadDTO }); uploads.set(intent.owner, saved);
      } else if (intent.command.action === "ADD_EVIDENCE") {
        const scope = stagedScope(intent.command.context, intent.command.targetId);
        if (saved[scope]?.uploadId === intent.command.body.uploadId) delete saved[scope];
      }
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
      state = { ...emptyResolutionState, userId, active, admin, staged: userId ? { ...uploads.get(userId) } : {} };
      if (current) publish(current); else emit({});
    },
    run(command: ResolutionCommand) {
      if (!permitted(command) || resolutionLocked(state)) return Promise.resolve(false);
      const body = command.body instanceof Blob ? command.body.slice(0, command.body.size, command.body.type) : immutableBody(command.body);
      const copy = Object.freeze({ ...command, body }) as ResolutionCommand;
      current = { owner: state.userId!, key: crypto.randomUUID(), command: copy, phase: "idle", error: null, result: null, serial: 0, uncertain: false };
      return send(current);
    },
    retry() { return current && current.owner === state.userId && current.phase === "uncertain" && permitted(current.command) ? send(current) : Promise.resolve(false); },
    acknowledge() {
      if (!current || ["pending", "uncertain"].includes(current.phase)) return false;
      retained.delete(current.owner); current = null; emit({ command: null, phase: "idle", error: null, result: null }); return true;
    },
    forgetUpload(context: ResolutionContext, disputeId: string) {
      if (!state.userId || resolutionLocked(state)) return;
      const saved = uploads.get(state.userId); if (saved) delete saved[stagedScope(context, disputeId)];
      emit({ staged: { ...saved } });
    },
    hasUnresolved() { return [current, ...retained.values()].some(intent => intent && ["pending", "uncertain"].includes(intent.phase)); },
  };
}
