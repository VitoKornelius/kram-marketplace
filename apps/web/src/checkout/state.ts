import type { CartDTO, CheckoutDeliveryInput, CheckoutPreviewDTO, CheckoutPreviewInput } from "@marketplace/shared";
import { ApiError, apiRequest } from "../auth";
import { createProductOperation, type OperationState, type ProductRequest } from "../products/client";

export type CheckoutCommand = { kind: "create" | "retry" | "confirm"; checkoutId?: string; paymentId?: string; request: ProductRequest };
export type CheckoutState = {
  userId: string | null; active: boolean; denied: boolean;
  quote: CheckoutPreviewDTO | null; previewPending: boolean; previewError: unknown;
  operation: OperationState; command: CheckoutCommand | null;
};
export const emptyCheckoutState: CheckoutState = { userId: null, active: false, denied: false, quote: null, previewPending: false, previewError: null, operation: { phase: "idle" }, command: null };
export const checkoutLocked = (state: CheckoutState) => state.denied || ["pending", "uncertain", "confirmed"].includes(state.operation.phase);

export function checkoutSourceItemIds(search: string): string[] | undefined {
  const query = new URLSearchParams(search);
  if (!query.size) return undefined;
  if ([...query.keys()].some(key => key !== "cartItemId") || query.getAll("cartItemId").length !== 1 || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(query.get("cartItemId") ?? "")) throw new Error("Некоректна позиція для швидкого оформлення. Відкрийте її з кошика або зі сторінки товару.");
  return [query.get("cartItemId")!.toLowerCase()];
}

export function checkoutSelection(cart: CartDTO | null, sourceCartItemIds?: string[]) {
  const items = cart?.groups.flatMap(group => group.items).filter(item => sourceCartItemIds ? sourceCartItemIds.includes(item.id) : item.isSelected) ?? [];
  return { items, lineCount: items.length, unitCount: items.reduce((sum, item) => sum + item.quantity, 0), ready: sourceCartItemIds ? items.length === sourceCartItemIds.length && items.length > 0 && items.every(item => item.eligible) : !!cart?.selectionReady };
}

export function quoteMatchesScope(quote: CheckoutPreviewDTO, sourceCartItemIds?: string[]) {
  const actual = quote.sourceCartItemIds;
  return sourceCartItemIds ? !!actual && actual.length === sourceCartItemIds.length && sourceCartItemIds.every(id => actual.includes(id)) : actual === undefined;
}
type Context = { owner: string; operation: ReturnType<typeof createProductOperation>; command: CheckoutCommand | null; unsubscribe: () => void };

// Only unresolved commands (and compact receipts awaiting navigation) survive a
// session change. Delivery forms, preview DTOs and every private read are cleared.
// Contexts are never keyed by a shared route or by a payment identifier alone.
export function createCheckoutStore() {
  let state: CheckoutState = emptyCheckoutState;
  let generation = 0; let previewSerial = 0; let context: Context | null = null;
  const retained = new Map<string, Context>();
  const listeners = new Set<() => void>();
  const emit = (patch: Partial<CheckoutState>) => { state = { ...state, ...patch }; listeners.forEach(listener => listener()); };
  const clearQuote = () => { previewSerial += 1; emit({ quote: null, previewPending: false, previewError: null }); };
  const visible = (value: Context) => context === value && state.active && state.userId === value.owner;
  const newContext = (owner: string): Context => {
    const operation = createProductOperation();
    const value: Context = { owner, operation, command: null, unsubscribe: () => {} };
    value.unsubscribe = operation.subscribe(() => {
      const next = operation.snapshot();
      if (!visible(value)) return;
      const denied = next.error instanceof ApiError && (next.error.status === 401 || next.error.code === "ACCOUNT_BLOCKED");
      if (denied) {
        previewSerial += 1;
        emit({ quote: null, previewPending: false, previewError: null, denied: true, operation: next, command: value.command });
      } else {
        // A finalized refusal invalidates the agreement; an uncertain request
        // still owns its exact original payload and cannot be superseded.
        if (["error", "conflict"].includes(next.phase)) previewSerial += 1;
        emit({ operation: next, command: value.command, ...(["error", "conflict"].includes(next.phase) ? { quote: null, previewPending: false } : {}) });
      }
    });
    return value;
  };
  const execute = async (value: Context, send: () => Promise<unknown>) => {
    try { await send(); return visible(value) && !state.denied; }
    catch { return false; }
  };
  return {
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    snapshot: () => state,
    setUser(userId: string | null, active = true) {
      if (state.userId === userId && state.active === active && !state.denied) return;
      if (context && ["pending", "uncertain", "confirmed"].includes(context.operation.snapshot().phase)) retained.set(context.owner, context);
      else if (context) { retained.delete(context.owner); context.unsubscribe(); }
      generation += 1; previewSerial += 1;
      context = userId && active ? retained.get(userId) ?? newContext(userId) : null;
      state = { ...emptyCheckoutState, userId, active: !!userId && active, command: context?.command ?? null, operation: context?.operation.snapshot() ?? { phase: "idle" } };
      emit({});
    },
    clearQuote,
    invalidateCart(cartId: string, version: number) {
      if (state.quote && (state.quote.cartId !== cartId || state.quote.cartVersion !== version)) clearQuote();
    },
    async preview(input: CheckoutPreviewInput) {
      if (!state.userId || !state.active || checkoutLocked(state) || state.previewPending) return false;
      const ownerGeneration = generation; const serial = ++previewSerial;
      const body = JSON.parse(JSON.stringify(input)) as CheckoutPreviewInput;
      emit({ quote: null, previewPending: true, previewError: null });
      try {
        const quote = await apiRequest<CheckoutPreviewDTO>("/checkout/preview", "POST", body);
        if (generation !== ownerGeneration || serial !== previewSerial || !state.active) return false;
        emit({ quote, previewPending: false }); return true;
      } catch (error) {
        if (generation !== ownerGeneration || serial !== previewSerial || !state.active) return false;
        const denied = error instanceof ApiError && (error.status === 401 || error.code === "ACCOUNT_BLOCKED");
        emit({ quote: null, previewPending: false, previewError: error, denied }); return false;
      }
    },
    async run(command: CheckoutCommand) {
      if (!context || !state.active || checkoutLocked(state)) return false;
      const current = context;
      if (current.operation.snapshot().phase !== "idle") current.operation.reconcile();
      current.command = { ...command, request: { ...command.request, body: JSON.parse(JSON.stringify(command.request.body)) as Record<string, unknown> } };
      emit({ command: current.command, previewError: null });
      return execute(current, () => current.operation.run(current.command!.request));
    },
    retry() {
      const current = context;
      return current && state.active && !state.denied && current.operation.snapshot().phase === "uncertain"
        ? execute(current, () => current.operation.retry()) : Promise.resolve(false);
    },
    acknowledge() {
      if (!context || !context.operation.reconcile()) return false;
      retained.delete(context.owner); context.command = null; emit({ command: null }); return true;
    },
    hasUnresolved() { return [context, ...retained.values()].some(value => value && ["pending", "uncertain"].includes(value.operation.snapshot().phase)); },
  };
}

export type PrivateReadState<T> = { data: T | null; status: "idle" | "loading" | "ready" | "error"; error: unknown; receivedAt: number; revision: number; polling: "stopped" | "pending" | "recovering" };
// One read in flight per visible resource. A command may request one trailing
// fresh read, so a pre-command GET cannot become the final displayed state.
export function createPrivateReader<T>(path: string, isPending?: (value: T) => boolean) {
  let state: PrivateReadState<T> = { data: null, status: "idle", error: null, receivedAt: 0, revision: 0, polling: "stopped" };
  let epoch = 0; let flight: Promise<void> | null = null; let followUp = false; let enabled = true;
  const listeners = new Set<() => void>();
  const emit = (patch: Partial<PrivateReadState<T>>) => { state = { ...state, ...patch }; listeners.forEach(listener => listener()); };
  const refresh = (fresh = false): Promise<void> => {
    if (!enabled) return Promise.resolve();
    if (flight) { if (fresh) followUp = true; return flight; }
    const current = epoch;
    emit({ status: "loading", error: null });
    const pending = apiRequest<T>(path).then(data => {
      if (enabled && epoch === current && !followUp) emit({ data, status: "ready", error: null, receivedAt: Date.now(), revision: state.revision + 1, polling: isPending?.(data) ? "pending" : "stopped" });
    }).catch(error => {
      if (!enabled || epoch !== current) return;
      const transient = !(error instanceof ApiError) || error.status === 0 || error.status === 408 || error.status === 429 || error.status >= 500;
      // Retain only the need to recover a known pending resource, never its
      // private DTO. Access/ownership refusals also cancel a queued fresh read.
      if (!transient) followUp = false;
      if (!followUp) emit({ data: null, status: "error", error, receivedAt: 0, polling: transient && state.polling !== "stopped" ? "recovering" : "stopped" });
    }).finally(() => {
      if (epoch !== current) return;
      flight = null;
      if (followUp && enabled) { followUp = false; void refresh(); }
    });
    flight = pending; return pending;
  };
  return {
    snapshot: () => state,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    refresh,
    poll(visible: boolean, online: boolean) { return enabled && visible && online && state.polling !== "stopped" ? refresh() : Promise.resolve(); },
    activate() { enabled = true; },
    clear() { enabled = false; epoch += 1; flight = null; followUp = false; emit({ data: null, status: "idle", error: null, receivedAt: 0, revision: 0, polling: "stopped" }); },
  };
}

export const emptyDelivery = (): CheckoutDeliveryInput => ({ recipientFirstName: "", recipientLastName: "", recipientPhone: "", recipientEmail: "", city: "", deliveryMethod: "BRANCH", requestedCarrier: "", branchNumber: "", addressLine: null, postalCode: null, deliveryNote: null });
export function changeDeliveryMode(delivery: CheckoutDeliveryInput, deliveryMethod: CheckoutDeliveryInput["deliveryMethod"]): CheckoutDeliveryInput {
  if (delivery.deliveryMethod === deliveryMethod) return delivery;
  return { ...delivery, deliveryMethod, branchNumber: deliveryMethod === "BRANCH" ? "" : null, addressLine: deliveryMethod === "COURIER" ? "" : null };
}
export function normalizeDelivery(delivery: CheckoutDeliveryInput): CheckoutDeliveryInput {
  const optional = (value: string | null) => value?.trim() || null;
  return { recipientFirstName: delivery.recipientFirstName.trim(), recipientLastName: delivery.recipientLastName.trim(), recipientPhone: delivery.recipientPhone.trim(), recipientEmail: delivery.recipientEmail.trim().toLowerCase(), city: delivery.city.trim(), requestedCarrier: delivery.requestedCarrier.trim(), deliveryMethod: delivery.deliveryMethod,
    branchNumber: delivery.deliveryMethod === "BRANCH" ? delivery.branchNumber?.trim() || "" : null,
    addressLine: delivery.deliveryMethod === "COURIER" ? delivery.addressLine?.trim() || "" : null,
    postalCode: optional(delivery.postalCode), deliveryNote: optional(delivery.deliveryNote) };
}

export const serverRemaining = (expiresAt: string, serverNow: string, receivedAt: number, now: number) => Math.max(0, Date.parse(expiresAt) - Date.parse(serverNow) - Math.max(0, now - receivedAt));
