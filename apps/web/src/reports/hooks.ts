import { useEffect, useLayoutEffect, useRef, useSyncExternalStore } from "react";
import { useAuth } from "../auth";
import { createReportStore, emptyReportState } from "./state";

export const reportStore = createReportStore();
export function ReportActorSession() {
  const auth = useAuth(); const owner = auth.status === "authenticated" ? auth.user?.id ?? null : null;
  const active = auth.user?.status === "ACTIVE"; const admin = auth.user?.role === "ADMIN";
  useLayoutEffect(() => { reportStore.setActor(owner, active, admin); }, [owner, active, admin, auth.user]);
  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => { if (reportStore.hasUnresolved()) { event.preventDefault(); event.returnValue = ""; } };
    window.addEventListener("beforeunload", warn); return () => window.removeEventListener("beforeunload", warn);
  }, []);
  return null;
}
export function useReports() {
  const auth = useAuth(); const state = useSyncExternalStore(reportStore.subscribe, reportStore.snapshot);
  return auth.status === "authenticated" && auth.user?.id === state.userId && (auth.user.status === "ACTIVE") === state.active && (auth.user.role === "ADMIN") === state.admin ? state : emptyReportState;
}
type Resource = { revision: number; status: string; refresh: (fresh?: boolean) => Promise<void> };
export function useReportReconcile(resource: Resource) {
  const state = useReports(); const handled = useRef<{ result: unknown; revision: number; refresh: Resource["refresh"] } | null>(null); const failed = useRef<unknown>(null);
  useEffect(() => {
    if (state.phase !== "confirmed" || handled.current?.result === state.result && handled.current.refresh === resource.refresh) return;
    handled.current = { result: state.result, revision: resource.revision, refresh: resource.refresh }; void resource.refresh(true);
  }, [state.phase, state.command, state.result, resource.revision, resource.refresh]);
  useEffect(() => {
    const current = handled.current;
    if (state.phase === "confirmed" && state.command?.action !== "CREATE" && resource.status === "ready" && current?.result === state.result && current.refresh === resource.refresh && resource.revision > current.revision) reportStore.acknowledge();
  }, [state.phase, state.command, state.result, resource.status, resource.revision, resource.refresh]);
  useEffect(() => { if (state.phase === "error" && state.error && failed.current !== state.error) { failed.current = state.error; void resource.refresh(true); } }, [state.phase, state.error, resource.refresh]);
  return state;
}
