import { useEffect, useMemo, useSyncExternalStore } from "react";
import { useAuth } from "../auth";
import { actorKey } from "./model";
import { createSellerReader } from "./state";

export function useSellerRead<T>(path: string, enabled = true) {
  const auth = useAuth(); const actor = actorKey(auth);
  const reader = useMemo(() => createSellerReader<T>(path), [path, actor]);
  const state = useSyncExternalStore(reader.subscribe, reader.snapshot);
  useEffect(() => {
    if (!actor || !enabled) return;
    reader.activate(); void reader.refresh();
    const refresh = () => { if (document.visibilityState === "visible" && navigator.onLine) void reader.refresh(); };
    window.addEventListener("focus", refresh); window.addEventListener("online", refresh); document.addEventListener("visibilitychange", refresh);
    return () => { reader.clear(); window.removeEventListener("focus", refresh); window.removeEventListener("online", refresh); document.removeEventListener("visibilitychange", refresh); };
  }, [reader, actor, enabled]);
  return { ...(actor && enabled ? state : { data: null, loading: false, error: null }), refresh: reader.refresh };
}
