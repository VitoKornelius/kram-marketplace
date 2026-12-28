import { useEffect, useLayoutEffect, useSyncExternalStore } from "react";
import { useAuth } from "../auth";
import { createFavoritesStore, favoritesForUser } from "./state";

const channel = typeof BroadcastChannel !== "undefined" ? new BroadcastChannel("kram-favorites") : null;
export const favoritesStore = createFavoritesStore(userId => channel?.postMessage({ userId }));
channel?.addEventListener("message", event => favoritesStore.invalidate(event.data?.userId));

export function FavoritesSession() {
  const auth = useAuth();
  const userId = auth.status === "authenticated" && auth.user?.status === "ACTIVE" ? auth.user.id : null;
  useLayoutEffect(() => { favoritesStore.setUser(userId, true); }, [userId, auth.user]);
  useEffect(() => { if (userId) favoritesStore.scheduleRefresh(); }, [userId, auth.user]);
  useEffect(() => {
    const refresh = () => { void favoritesStore.refresh(true); };
    window.addEventListener("focus", refresh); window.addEventListener("online", refresh);
    return () => { window.removeEventListener("focus", refresh); window.removeEventListener("online", refresh); };
  }, []);
  return null;
}

export function useFavorites() {
  const auth = useAuth(); const state = useSyncExternalStore(favoritesStore.subscribe, favoritesStore.snapshot);
  const userId = auth.status === "authenticated" && auth.user?.status === "ACTIVE" ? auth.user.id : null;
  return favoritesForUser(state, userId);
}
export function useFavorite(productId: string, enabled = true) {
  const state = useFavorites();
  useEffect(() => enabled ? favoritesStore.watchProduct(productId) : undefined, [productId, enabled]);
  return state;
}
