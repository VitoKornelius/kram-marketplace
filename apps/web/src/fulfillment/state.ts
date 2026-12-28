import type { FulfillmentReceipt, OrderHistoryDTO, SellerOrderAction, ShipOrderInput } from "@marketplace/shared";
import { ApiError, apiRequest } from "../auth";

export const receiptAcknowledgement = "Підтверджую, що отримав усі товари цього магазину та перевірив їх. Замовлення буде завершено, кошти — передано продавцю. Після підтвердження відкрити спір або повернення через цей маркетплейс для цього замовлення не можна.";
export type FulfillmentCommand = {
  orderId: string; action: SellerOrderAction | "CONFIRM_RECEIPT";
  body: { expectedVersion: number; carrier?: string; trackingNumber?: string; acknowledged?: true };
};
export type FulfillmentState = {
  userId: string | null; denied: boolean; command: FulfillmentCommand | null;
  phase: "idle" | "pending" | "uncertain" | "confirmed" | "error";
  error: unknown; result: FulfillmentReceipt | null;
};
export const emptyFulfillmentState: FulfillmentState = { userId: null, denied: false, command: null, phase: "idle", error: null, result: null };
export const fulfillmentLocked = (state: FulfillmentState) => state.denied || ["pending", "uncertain", "confirmed"].includes(state.phase);
export function fulfillmentPath(command: Pick<FulfillmentCommand, "orderId" | "action">) {
  const id = encodeURIComponent(command.orderId);
  return command.action === "CONFIRM_RECEIPT" ? `/orders/${id}/confirm-receipt`
    : `/seller/orders/${id}/${command.action === "CONFIRM" ? "confirm" : command.action === "START_PROCESSING" ? "start-processing" : "ship"}`;
}
export function normalizeShipment(expectedVersion: number, carrier: string, trackingNumber: string): ShipOrderInput {
  return { expectedVersion, carrier: carrier.trim(), trackingNumber: trackingNumber.trim() };
}
export function validShipment(input: ShipOrderInput) {
  return Number.isInteger(input.expectedVersion) && input.expectedVersion >= 0 && input.expectedVersion <= 2_147_483_647
    && input.carrier.length >= 1 && input.carrier.length <= 80 && input.trackingNumber.length >= 1 && input.trackingNumber.length <= 120;
}
export const hasHistoryGap = (history: OrderHistoryDTO[]) => history.some((event, index) =>
  index === 0 ? event.fromStatus !== null : event.fromStatus !== history[index - 1]?.toStatus);
const finalized = new Set(["STATUS_CONFLICT", "VERSION_CONFLICT", "VERSION_LIMIT_REACHED", "ORDER_HAS_ACTIVE_DISPUTE", "ORDER_HAS_ACTIVE_RETURN", "TRACKING_ALREADY_USED", "STORE_NOT_ACTIVE"]);
type Intent = { owner: string; key: string; command: FulfillmentCommand; phase: FulfillmentState["phase"]; error: unknown; result: FulfillmentReceipt | null; serial: number; uncertain: boolean };

// This map lives only in memory. A different account cannot see or send an old
// account's intent. Reads/forms are never retained; only unresolved intent and a
// compact receipt waiting for a fresh GET survive a session change.
export function createFulfillmentStore() {
  let state: FulfillmentState = emptyFulfillmentState;
  let generation = 0; let current: Intent | null = null;
  const retained = new Map<string, Intent>(); const listeners = new Set<() => void>();
  const emit = (patch: Partial<FulfillmentState>) => { state = { ...state, ...patch }; listeners.forEach(listener => listener()); };
  const publish = (intent: Intent) => {
    if (current !== intent || state.userId !== intent.owner) return;
    emit({ command: intent.command, phase: intent.phase, error: intent.error, result: intent.result });
  };
  const send = async (intent: Intent) => {
    const epoch = generation; const serial = ++intent.serial;
    intent.phase = "pending"; intent.error = null; publish(intent);
    try {
      const result = await apiRequest<FulfillmentReceipt>(fulfillmentPath(intent.command), "POST", intent.command.body, { "Idempotency-Key": intent.key });
      if (epoch !== generation || serial !== intent.serial || current !== intent) return false;
      intent.phase = "confirmed"; intent.result = result; intent.error = null; publish(intent); return true;
    } catch (error) {
      if (epoch !== generation || serial !== intent.serial || current !== intent) return false;
      const api = error instanceof ApiError ? error : null;
      const terminal = !!api && api.status === 409 && finalized.has(api.code);
      const unknown = !api || api.status === 0 || api.status === 401 || api.status === 408 || api.status >= 500
        || api.code === "IDEMPOTENCY_IN_PROGRESS" || intent.uncertain && !terminal;
      intent.phase = unknown ? "uncertain" : "error"; intent.uncertain = unknown; intent.error = error;
      publish(intent);
      if (api?.status === 401 || api?.code === "ACCOUNT_BLOCKED") emit({ denied: true });
      return false;
    }
  };
  return {
    snapshot: () => state,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    setUser(userId: string | null) {
      if (state.userId === userId && !state.denied) return;
      generation += 1;
      if (current && ["pending", "uncertain", "confirmed"].includes(current.phase)) {
        if (current.phase === "pending") { current.serial += 1; current.phase = "uncertain"; current.uncertain = true; }
        retained.set(current.owner, current);
      } else if (current) retained.delete(current.owner);
      current = userId ? retained.get(userId) ?? null : null;
      state = { ...emptyFulfillmentState, userId }; if (current) publish(current); else emit({});
    },
    run(command: FulfillmentCommand) {
      if (!state.userId || fulfillmentLocked(state)) return Promise.resolve(false);
      // Copy and freeze the scalar payload before handing it to transport.
      const copy = Object.freeze({ ...command, body: Object.freeze({ ...command.body }) });
      current = { owner: state.userId, key: crypto.randomUUID(), command: copy, phase: "idle", error: null, result: null, serial: 0, uncertain: false };
      return send(current);
    },
    retry() { return current && state.userId === current.owner && !state.denied && current.phase === "uncertain" ? send(current) : Promise.resolve(false); },
    acknowledge() {
      if (!current || ["pending", "uncertain"].includes(current.phase)) return false;
      retained.delete(current.owner); current = null;
      emit({ command: null, phase: "idle", error: null, result: null }); return true;
    },
    hasUnresolved() { return [current, ...retained.values()].some(intent => intent && ["pending", "uncertain"].includes(intent.phase)); },
  };
}
