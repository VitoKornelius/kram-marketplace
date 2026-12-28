import { useEffect, useLayoutEffect, useSyncExternalStore } from "react";
import { useAuth } from "../auth";
import { createCartStore, emptyCartState } from "./state";

const channel = typeof BroadcastChannel !== "undefined" ? new BroadcastChannel("kram-cart") : null;
export const cartStore = createCartStore((userId, version) => channel?.postMessage({ userId, version }));
channel?.addEventListener("message", event => cartStore.invalidate(event.data?.userId, event.data?.version));

export function CartSession() {
  const auth = useAuth();
  const userId = auth.status === "authenticated" && auth.user?.status === "ACTIVE" ? auth.user.id : null;
  useLayoutEffect(() => { cartStore.setUser(userId, true); }, [userId, auth.user]);
  useEffect(() => { if (userId) void cartStore.refresh(); }, [userId, auth.user]);
  useEffect(() => {
    const refresh = () => { void cartStore.refresh(); };
    const beforeUnload = (event: BeforeUnloadEvent) => {
      if (["pending", "uncertain"].includes(cartStore.snapshot().operation.phase)) { event.preventDefault(); event.returnValue = ""; }
    };
    window.addEventListener("focus", refresh); window.addEventListener("online", refresh); window.addEventListener("beforeunload", beforeUnload);
    return () => { window.removeEventListener("focus", refresh); window.removeEventListener("online", refresh); window.removeEventListener("beforeunload", beforeUnload); };
  }, []);
  return null;
}

export function useCart() {
  const auth = useAuth(); const state = useSyncExternalStore(cartStore.subscribe, cartStore.snapshot);
  const userId = auth.status === "authenticated" && auth.user?.status === "ACTIVE" ? auth.user.id : null;
  // Mask before layout effects run: no frame may render the preceding account's cart.
  return userId && state.userId === userId ? state : emptyCartState;
}
