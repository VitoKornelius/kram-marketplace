import { useEffect, useLayoutEffect, useRef, useSyncExternalStore } from "react";
import { useAuth } from "../auth";
import { createFulfillmentStore, emptyFulfillmentState } from "./state";

export const fulfillmentStore = createFulfillmentStore();
export function FulfillmentSession() {
  const auth = useAuth(); const owner = auth.status === "authenticated" ? auth.user?.id ?? null : null;
  // Existing paid obligations remain available to ACTIVE and BLOCKED accounts.
  useLayoutEffect(() => { fulfillmentStore.setUser(owner); }, [owner, auth.user]);
  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => { if (fulfillmentStore.hasUnresolved()) { event.preventDefault(); event.returnValue = ""; } };
    window.addEventListener("beforeunload", warn); return () => window.removeEventListener("beforeunload", warn);
  }, []);
  return null;
}
export function useFulfillment() {
  const auth = useAuth(); const state = useSyncExternalStore(fulfillmentStore.subscribe, fulfillmentStore.snapshot);
  return auth.status === "authenticated" && auth.user?.id === state.userId ? state : emptyFulfillmentState;
}
type Resource = { revision: number; status: string; refresh: (fresh?: boolean) => Promise<void> };
export function useFulfillmentReconcile(orderId: string, resource: Resource) {
  const state = useFulfillment(); const handled = useRef<{ result: unknown; revision: number } | null>(null); const handledError = useRef<unknown>(null);
  useEffect(() => {
    if (state.command?.orderId !== orderId || state.phase !== "confirmed" || handled.current?.result === state.result) return;
    handled.current = { result: state.result, revision: resource.revision };
    // Never merge a replay receipt into the detail. Request a trailing fresh GET
    // even when a read begun before the command is still in flight.
    void resource.refresh(true);
  }, [orderId, state.command?.orderId, state.phase, state.result, resource.revision, resource.refresh]);
  useEffect(() => {
    const current = handled.current;
    if (state.command?.orderId === orderId && state.phase === "confirmed" && resource.status === "ready"
      && current && current.result === state.result && resource.revision > current.revision) fulfillmentStore.acknowledge();
  }, [orderId, state.command?.orderId, state.phase, state.result, resource.status, resource.revision]);
  useEffect(() => {
    if (state.command?.orderId !== orderId || state.phase !== "error" || !state.error || handledError.current === state.error) return;
    handledError.current = state.error; void resource.refresh(true);
  }, [orderId, state.command?.orderId, state.phase, state.error, resource.refresh]);
  return state;
}
