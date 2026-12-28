import { useEffect, useLayoutEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { useAuth } from "../auth";
import { createPrivateReader } from "../checkout/state";
import { createAdminStore, emptyAdminState, type AdminReceipt } from "./state";

export const adminStore = createAdminStore();
export function AdminSession() {
  const auth = useAuth(); const owner = auth.status === "authenticated" ? auth.user?.id ?? null : null;
  const active = !!owner && auth.user?.status === "ACTIVE"; const admin = !!owner && auth.user?.role === "ADMIN";
  useLayoutEffect(() => { adminStore.setActor(owner, active, admin); }, [owner, active, admin, auth.user]);
  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => { if (adminStore.hasUnresolved()) { event.preventDefault(); event.returnValue = ""; } };
    window.addEventListener("beforeunload", warn); return () => window.removeEventListener("beforeunload", warn);
  }, []);
  return null;
}
export function useAdminState() {
  const auth = useAuth(); const state = useSyncExternalStore(adminStore.subscribe, adminStore.snapshot);
  return auth.status === "authenticated" && auth.user?.id === state.userId && auth.user.status === "ACTIVE" && auth.user.role === "ADMIN" && state.active && state.admin ? state : emptyAdminState;
}
export function useAdminRead<T>(path: string) {
  const auth = useAuth(); const owner = auth.status === "authenticated" ? auth.user?.id ?? null : null;
  const permitted = !!owner && auth.user?.status === "ACTIVE" && auth.user.role === "ADMIN";
  // Including role and status recreates the reader during render, before the
  // previous effect cleanup, so no private row survives an identity change.
  const reader = useMemo(() => createPrivateReader<T>(path), [path, owner, auth.user?.status, auth.user?.role]);
  const state = useSyncExternalStore(reader.subscribe, reader.snapshot);
  useEffect(() => {
    if (!permitted) return;
    reader.activate();
    const refresh = () => { if (document.visibilityState === "visible" && navigator.onLine) void reader.refresh(); };
    refresh(); window.addEventListener("focus", refresh); window.addEventListener("online", refresh); document.addEventListener("visibilitychange", refresh);
    return () => { reader.clear(); window.removeEventListener("focus", refresh); window.removeEventListener("online", refresh); document.removeEventListener("visibilitychange", refresh); };
  }, [reader, permitted]);
  return { ...state, ...(permitted ? {} : { data: null, status: "idle" as const, error: null }), refresh: reader.refresh };
}
type Resource = { status: string; revision: number; refresh: (fresh?: boolean) => Promise<void> };
export function useAdminReconcile(resource: Resource, path: string, onConfirmed?: (receipt: AdminReceipt) => void) {
  const state = useAdminState(); const callback = useRef(onConfirmed); callback.current = onConfirmed;
  const handled = useRef<{ command: unknown; outcome: unknown; revision: number; refresh: Resource["refresh"]; finish: () => boolean; result: AdminReceipt | null } | null>(null);
  useEffect(() => {
    if (!["confirmed", "error"].includes(state.phase)) { handled.current = null; return; }
    const outcome = state.result ?? state.error;
    if (handled.current?.command === state.command && handled.current.outcome === outcome && handled.current.refresh === resource.refresh) return;
    const finish = adminStore.beginReconcile(path); if (!finish) return;
    handled.current = { command: state.command, outcome, revision: resource.revision, refresh: resource.refresh, finish, result: state.result };
    void resource.refresh(true);
  }, [state.phase, state.command, state.result, state.error, state.denied, state.active, state.admin, state.userId, path, resource.refresh, resource.revision]);
  useEffect(() => {
    const current = handled.current;
    if (current && resource.status === "ready" && current.refresh === resource.refresh && resource.revision > current.revision && current.finish()) {
      if (current.result) callback.current?.(current.result);
      handled.current = null;
    }
  }, [resource.status, resource.revision, resource.refresh]);
  return state;
}
