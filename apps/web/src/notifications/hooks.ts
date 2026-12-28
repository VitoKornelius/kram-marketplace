import { useEffect, useLayoutEffect, useSyncExternalStore } from "react";
import { useAuth } from "../auth";
import { createNotificationStore, notificationActor, notificationPollDelay, notificationsForActor } from "./state";

export const notificationStore = createNotificationStore();
export function useNotificationActor() {
  const auth = useAuth(); return auth.status === "authenticated" ? notificationActor(auth.user) : null;
}
export function useNotifications() {
  const actor = useNotificationActor(); const state = useSyncExternalStore(notificationStore.subscribe, notificationStore.snapshot);
  return notificationsForActor(state, actor);
}
export function NotificationSession() {
  const actor = useNotificationActor(); const auth = useAuth();
  useLayoutEffect(() => { notificationStore.setActor(actor); }, [actor, auth.user]);
  useEffect(() => {
    if (!actor) return;
    let disposed = false; let running = false; let timer: number | undefined;
    const refresh = async () => {
      window.clearTimeout(timer);
      if (disposed || running || document.visibilityState !== "visible" || navigator.onLine === false) return;
      running = true;
      try { await Promise.all([notificationStore.refresh(), ...(notificationStore.hasAdminWatcher() ? [notificationStore.refresh(true)] : [])]); }
      finally {
        running = false;
        if (!disposed) { const state = notificationStore.snapshot(); timer = window.setTimeout(refresh, notificationPollDelay(Math.max(state.general.failures, state.admin.failures))); }
      }
    };
    const resume = () => { if (document.visibilityState === "visible") void refresh(); else window.clearTimeout(timer); };
    window.addEventListener("focus", resume); window.addEventListener("online", resume); document.addEventListener("visibilitychange", resume);
    void refresh();
    return () => { disposed = true; window.clearTimeout(timer); window.removeEventListener("focus", resume); window.removeEventListener("online", resume); document.removeEventListener("visibilitychange", resume); };
  }, [actor]);
  return null;
}
