import { useEffect, useLayoutEffect, useMemo, useSyncExternalStore } from "react";
import { useAuth } from "../auth";
import { createCheckoutStore, createPrivateReader, emptyCheckoutState } from "./state";

export const checkoutStore = createCheckoutStore();

export function CheckoutSession() {
  const auth = useAuth();
  const owner = auth.status === "authenticated" ? auth.user?.id ?? null : null;
  const active = !!owner && auth.user?.status === "ACTIVE";
  useLayoutEffect(() => { checkoutStore.setUser(owner, active); }, [owner, active, auth.user]);
  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => {
      if (checkoutStore.hasUnresolved()) { event.preventDefault(); event.returnValue = ""; }
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, []);
  return null;
}

export function useCheckout() {
  const auth = useAuth(); const state = useSyncExternalStore(checkoutStore.subscribe, checkoutStore.snapshot);
  // Mask synchronously, before session layout effects: a new account must never
  // render the prior recipient, quote token, command or price-change details.
  return auth.status === "authenticated" && auth.user?.status === "ACTIVE" && state.userId === auth.user.id && state.active ? state : emptyCheckoutState;
}

export function usePrivateRead<T>(path: string, isPending?: (value: T) => boolean) {
  const auth = useAuth();
  const owner = auth.status === "authenticated" ? auth.user?.id ?? null : null;
  const reader = useMemo(() => createPrivateReader<T>(path, isPending), [path, owner, auth.user?.status, isPending]);
  const state = useSyncExternalStore(reader.subscribe, reader.snapshot);
  useEffect(() => {
    reader.activate();
    const reconcile = () => { if (owner && document.visibilityState === "visible" && navigator.onLine) void reader.refresh(); };
    reconcile();
    window.addEventListener("focus", reconcile); window.addEventListener("online", reconcile); document.addEventListener("visibilitychange", reconcile);
    return () => { reader.clear(); window.removeEventListener("focus", reconcile); window.removeEventListener("online", reconcile); document.removeEventListener("visibilitychange", reconcile); };
  }, [reader, owner]);
  const pending = state.polling !== "stopped";
  useEffect(() => {
    if (!pending || !owner) return;
    // Keep the same bounded cadence through transient failures, even while
    // private data is hidden. Terminal/denied states and session loss stop it.
    const timer = window.setInterval(() => { void reader.poll(document.visibilityState === "visible", navigator.onLine); }, 15_000);
    return () => window.clearInterval(timer);
  }, [pending, reader, owner]);
  return { ...state, refresh: reader.refresh };
}
