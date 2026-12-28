import { useEffect, useLayoutEffect, useSyncExternalStore } from "react";
import { useAuth } from "../auth";
import { comparisonForUser, createComparisonStore } from "./state";

const channel = typeof BroadcastChannel !== "undefined" ? new BroadcastChannel("kram-comparisons") : null;
export const comparisonStore = createComparisonStore(userId => channel?.postMessage({ userId }));
channel?.addEventListener("message", event => comparisonStore.invalidate(event.data?.userId));
export function ComparisonSession() {
  const auth = useAuth(); const userId = auth.status === "authenticated" && auth.user?.status === "ACTIVE" ? auth.user.id : null;
  useLayoutEffect(() => { comparisonStore.setUser(userId, true); }, [userId, auth.user]);
  useEffect(() => { if (userId) comparisonStore.scheduleRefresh(); }, [userId, auth.user]);
  useEffect(() => {
    const refresh = () => { void comparisonStore.refresh(true); };
    window.addEventListener("focus", refresh); window.addEventListener("online", refresh);
    return () => { window.removeEventListener("focus", refresh); window.removeEventListener("online", refresh); };
  }, []);
  return null;
}
export function useComparison() {
  const auth = useAuth(); const state = useSyncExternalStore(comparisonStore.subscribe, comparisonStore.snapshot);
  return comparisonForUser(state, auth.status === "authenticated" && auth.user?.status === "ACTIVE" ? auth.user.id : null);
}
export function useComparisonProduct(productId: string, enabled = true) {
  const state = useComparison();
  useEffect(() => enabled ? comparisonStore.watchProduct(productId) : undefined, [productId, enabled]);
  return state;
}
