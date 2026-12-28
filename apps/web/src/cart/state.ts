import type { CartAddReceipt, CartDTO, CartItemDTO, CartMutationReceipt } from "@marketplace/shared";
import { ApiError, apiRequest } from "../auth";
import { createProductOperation, type OperationState, type ProductRequest } from "../products/client";

export type CartActivity = { scope: string; message: string; kind: "success" | "warning" | "error" };
export type CartState = {
  userId: string | null; data: CartDTO | null; status: "idle" | "loading" | "ready" | "error";
  error: unknown; denied: boolean; operation: OperationState; activity: CartActivity | null;
};
export const emptyCartState: CartState = { userId: null, data: null, status: "idle", error: null, denied: false, operation: { phase: "idle" }, activity: null };
export const cartLocked = (state: CartState) => state.denied || ["pending", "uncertain", "confirmed", "conflict"].includes(state.operation.phase);

export function parseCartQuantity(value: string): number {
  if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) > 2147483647) {
    throw new Error("Вкажіть цілу кількість від 1 до 2 147 483 647. Щоб прибрати товар, скористайтеся кнопкою «Видалити».");
  }
  return Number(value);
}

// Group controls touch eligible rows only; unavailable selections remain explicit user intent.
export function eligibleSelection(items: CartItemDTO[]) {
  const eligible = items.filter(item => item.eligible); const selected = eligible.filter(item => item.isSelected).length;
  return { ids: eligible.map(item => item.id), checked: eligible.length > 0 && selected === eligible.length, mixed: selected > 0 && selected < eligible.length };
}

export function createCartStore(publish: (userId: string, version: number) => void = () => {}) {
  let state: CartState = emptyCartState;
  let generation = 0; let readSerial = 0; let flight: Promise<void> | null = null;
  let reconciliationSerial = 0;
  let highestInvalidation = 0; let invalidationPending = false;
  let operation = createProductOperation(); let unsubscribeOperation: (() => void) | null = null;
  let lastRequest: ProductRequest | null = null;
  let executingGeneration: number | null = null;
  const unresolved = new Map<string, { operation: ReturnType<typeof createProductOperation>; request: ProductRequest | null; activity: CartActivity | null }>();
  const listeners = new Set<() => void>();
  const emit = (patch: Partial<CartState>) => { state = { ...state, ...patch }; listeners.forEach(listener => listener()); };
  const current = (value: number) => generation === value && state.userId !== null && !state.denied;
  const successMessage = (receipt: CartMutationReceipt | CartAddReceipt, request: ProductRequest) => "itemId" in receipt
    ? `Додано ${request.body instanceof Blob ? "" : request.body.quantity} шт. У кошику для цього товару: ${receipt.quantity} шт.${receipt.isSelected ? "" : " Товар залишається невибраним."}`
    : receipt.changed ? "Зміни в кошику збережено." : "Кошик уже відповідає цій дії.";
  const rememberUnresolved = () => {
    if (!state.userId || state.denied) return;
    if (["pending", "uncertain", "confirmed"].includes(operation.snapshot().phase)) unresolved.set(state.userId, { operation, request: lastRequest, activity: state.activity });
    else unresolved.delete(state.userId);
  };
  const attachOperation = (restored = false) => {
    const ownerGeneration = generation;
    unsubscribeOperation = operation.subscribe(() => {
      if (!current(ownerGeneration)) return;
      const value = operation.snapshot(); emit({ operation: value });
      // A pending request can finish while its account is hidden, then be restored.
      if (restored && executingGeneration !== ownerGeneration && ["confirmed", "conflict", "error"].includes(value.phase)) {
        if (value.phase === "confirmed" && lastRequest && state.activity) emit({ activity: { ...state.activity, kind: "success", message: successMessage(value.result as CartMutationReceipt, lastRequest) } });
        reconciliationSerial = readSerial + 1;
        void refresh(true);
      }
    });
  };
  const clearPrivateState = (error: unknown) => {
    // A refusal before idempotency replay cannot settle an earlier unknown write.
    // Keep only its owner-bound intent; all cart display data is removed immediately.
    rememberUnresolved();
    generation += 1; readSerial += 1; flight = null; highestInvalidation = 0; invalidationPending = false; unsubscribeOperation?.();
    operation = createProductOperation(); lastRequest = null;
    emit({ data: null, status: "error", error, denied: true, operation: { phase: "idle" }, activity: null });
  };
  const refresh = (force = false): Promise<void> => {
    if (!state.userId || state.denied) return Promise.resolve();
    if (flight && !force) return flight;
    const ownerGeneration = generation; const serial = ++readSerial;
    emit({ status: "loading", error: null });
    const pending = apiRequest<CartDTO>("/cart").then(data => {
      if (!current(ownerGeneration) || serial !== readSerial) return;
      emit({ data, status: "ready", error: null });
      // A fresh read reconciles receipts/conflicts, never an unknown write.
      if (serial >= reconciliationSerial && ["confirmed", "conflict", "error"].includes(operation.snapshot().phase)) operation.reconcile();
    }).catch(error => {
      if (!current(ownerGeneration) || serial !== readSerial) return;
      if (error instanceof ApiError && (error.status === 401 || error.code === "ACCOUNT_BLOCKED")) clearPrivateState(error);
      else emit({ status: "error", error });
    }).finally(() => {
      if (serial !== readSerial) return;
      flight = null;
      const followUp = invalidationPending && current(ownerGeneration) && (!state.data || highestInvalidation > state.data.version);
      invalidationPending = false;
      if (followUp) void refresh();
    });
    flight = pending; return pending;
  };
  const execute = async (send: () => Promise<unknown>): Promise<boolean> => {
    const ownerGeneration = generation; const ownerId = state.userId!; const request = lastRequest!;
    executingGeneration = ownerGeneration;
    try {
      const receipt = await send() as CartMutationReceipt | CartAddReceipt;
      if (!current(ownerGeneration)) return false;
      const message = successMessage(receipt, request);
      emit({ activity: { scope: state.activity!.scope, kind: "success", message } });
      publish(ownerId, receipt.version);
      // Even a replayed receipt is only acknowledgement. Never merge its version or quantities into the DTO.
      reconciliationSerial = readSerial + 1;
      await refresh(true);
      return current(ownerGeneration) && state.status === "ready";
    } catch (error) {
      if (!current(ownerGeneration)) return false;
      if (error instanceof ApiError && (error.status === 401 || error.code === "ACCOUNT_BLOCKED")) { clearPrivateState(error); return false; }
      const conflict = error instanceof ApiError && error.code === "VERSION_CONFLICT";
      emit({ activity: { scope: state.activity!.scope, kind: "error", message: conflict
        ? "Кошик змінився в іншій вкладці. Перевірте оновлені дані та повторіть потрібну зміну. Вашу введену кількість збережено."
        : error instanceof Error ? error.message : "Не вдалося підтвердити дію." } });
      if (operation.snapshot().phase !== "uncertain") { reconciliationSerial = readSerial + 1; await refresh(true); }
      return false;
    }
  };
  return {
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    snapshot: () => state,
    setUser(userId: string | null, restored = false) {
      if (state.userId === userId && !(state.denied && restored)) return;
      rememberUnresolved();
      generation += 1; readSerial += 1; flight = null; highestInvalidation = 0; invalidationPending = false; unsubscribeOperation?.();
      const saved = userId ? unresolved.get(userId) : undefined;
      if (userId) unresolved.delete(userId);
      operation = saved?.operation ?? createProductOperation(); lastRequest = saved?.request ?? null;
      reconciliationSerial = saved ? readSerial + 1 : 0;
      state = { ...emptyCartState, userId, operation: operation.snapshot(), activity: saved?.activity ?? null };
      if (state.operation.phase === "confirmed" && lastRequest && state.activity) state.activity = { ...state.activity, kind: "success", message: successMessage(state.operation.result as CartMutationReceipt, lastRequest) };
      attachOperation(!!saved); emit({});
    },
    refresh,
    async run(scope: string, request: ProductRequest) {
      if (!state.userId || cartLocked(state)) return false;
      reconciliationSerial = Infinity;
      lastRequest = { ...request, body: JSON.parse(JSON.stringify(request.body)) as Record<string, unknown> };
      emit({ activity: { scope, kind: "warning", message: request.label } });
      return execute(() => operation.run(request));
    },
    retry() { return state.userId && !state.denied && operation.snapshot().phase === "uncertain" ? execute(() => operation.retry()) : Promise.resolve(false); },
    invalidate(userId: unknown, version: unknown) {
      if (userId !== state.userId || typeof version !== "number" || !Number.isSafeInteger(version) || version <= highestInvalidation || version <= 0 || state.data && version <= state.data.version) return;
      highestInvalidation = version;
      if (flight) invalidationPending = true; else void refresh();
    },
  };
}
