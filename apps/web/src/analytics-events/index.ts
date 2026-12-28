import { useEffect } from "react";
import { useLocation } from "react-router-dom";
import type { AnalyticsViewInput } from "@marketplace/shared";
import { useAuth } from "../auth";
import { sendPublicView } from "./client";

/** Call with a target only when the current public resource rendered successfully. */
export function usePublicView(input: AnalyticsViewInput | null) {
  const auth = useAuth(); const location = useLocation();
  const target = input ? JSON.stringify(input) : null;
  useEffect(() => {
    if (!target || !["anonymous", "authenticated"].includes(auth.status)) return;
    if (auth.status === "authenticated" && (!auth.user || auth.user.status !== "ACTIVE")) return;
    const controller = new AbortController(); let current = true;
    const route = `${location.pathname}${location.search}`;
    const isCurrent = () => current && `${window.location.pathname}${window.location.search}` === route;
    // Cleanup wins over StrictMode's first setup and any abandoned render.
    void Promise.resolve().then(() => sendPublicView(JSON.parse(target) as AnalyticsViewInput, auth.status === "authenticated", isCurrent, controller.signal));
    return () => { current = false; controller.abort(); };
  }, [target, auth.status, auth.user?.id, auth.user?.status, auth.user?.role, location.key, location.pathname, location.search]);
}
