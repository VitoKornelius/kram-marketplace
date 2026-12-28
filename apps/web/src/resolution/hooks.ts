import { useEffect, useLayoutEffect, useRef, useSyncExternalStore } from "react";
import type { ResolutionContext } from "@marketplace/shared";
import { useAuth } from "../auth";
import { commandResource, createResolutionStore, emptyResolutionState } from "./state";

export const resolutionStore = createResolutionStore();
export function ResolutionSession() {
  const auth = useAuth(); const owner = auth.status === "authenticated" ? auth.user?.id ?? null : null;
  const active = auth.user?.status === "ACTIVE"; const admin = auth.user?.role === "ADMIN";
  useLayoutEffect(() => { resolutionStore.setActor(owner, active, admin); }, [owner, active, admin, auth.user]);
  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => { if (resolutionStore.hasUnresolved()) { event.preventDefault(); event.returnValue = ""; } };
    window.addEventListener("beforeunload", warn); return () => window.removeEventListener("beforeunload", warn);
  }, []);
  return null;
}
export function useResolution() {
  const auth = useAuth(); const state = useSyncExternalStore(resolutionStore.subscribe, resolutionStore.snapshot);
  return auth.status === "authenticated" && auth.user?.id === state.userId && (auth.user.status === "ACTIVE") === state.active && (auth.user.role === "ADMIN") === state.admin ? state : emptyResolutionState;
}
type Resource = { revision: number; status: string; refresh: (fresh?: boolean) => Promise<void> };
export function useResolutionReconcile(kind: "checkout" | "order" | "dispute" | "return", targetId: string, context: ResolutionContext, resource: Resource) {
  const state = useResolution(); const handled = useRef<{ result: unknown; revision: number; refresh: Resource["refresh"] } | null>(null); const handledError = useRef<{ error: unknown; refresh: Resource["refresh"] } | null>(null);
  const matches = !!state.command && commandResource(state.command) === kind && state.command.targetId === targetId && state.command.context === context;
  useEffect(() => {
    if (!matches || state.phase !== "confirmed" || handled.current?.result === state.result && handled.current.refresh === resource.refresh) return;
    handled.current = { result: state.result, revision: resource.revision, refresh: resource.refresh };
    // A replay receipt describes the original instant. Never merge it into a
    // current detail, even when a pre-command read is already in flight.
    void resource.refresh(true);
  }, [matches, state.phase, state.result, resource.revision, resource.refresh]);
  useEffect(() => {
    const current = handled.current;
    if (matches && state.phase === "confirmed" && resource.status === "ready" && current?.result === state.result && current.refresh === resource.refresh && resource.revision > current.revision) resolutionStore.acknowledge();
  }, [matches, state.phase, state.result, resource.status, resource.revision, resource.refresh]);
  useEffect(() => {
    if (!matches || state.phase !== "error" || !state.error || handledError.current?.error === state.error && handledError.current.refresh === resource.refresh) return;
    handledError.current = { error: state.error, refresh: resource.refresh }; void resource.refresh(true);
  }, [matches, state.phase, state.error, resource.refresh]);
  return state;
}
