import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import type { PublicPlatformInfo } from "@marketplace/shared";
import { defaultPlatformInfo as defaults, publicPlatformInfo } from "./platform-info-state";

type PlatformInfo = PublicPlatformInfo & { unavailable: boolean; refresh: () => Promise<void> };
const context = createContext<PlatformInfo>({ ...defaults, unavailable: false, refresh: async () => {} });
/** Only public platform data; account changes never carry private state through this provider. */
export function PlatformInfoProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState({ ...defaults, unavailable: false });
  const serial = useRef(0), controller = useRef<AbortController | null>(null);
  const refresh = useCallback(async () => {
    const attempt = ++serial.current;
    controller.current?.abort();
    const active = new AbortController(); controller.current = active;
    const timeout = window.setTimeout(() => active.abort(), 15_000);
    try {
      const response = await fetch("/api/v1/platform-info", { cache: "no-store", signal: active.signal });
      if (!response.ok) throw new Error("Platform information unavailable");
      const data = publicPlatformInfo((await response.json()).data);
      if (attempt === serial.current) setState({ ...data, unavailable: false });
    } catch {
      if (attempt === serial.current) setState(previous => ({ ...defaults, maintenanceMode: previous.maintenanceMode, unavailable: true }));
    } finally { window.clearTimeout(timeout); }
  }, []);
  useEffect(() => {
    const update = () => { if (document.visibilityState !== "hidden" && navigator.onLine !== false) void refresh(); };
    void refresh();
    const timer = window.setInterval(update, 30_000);
    window.addEventListener("focus", update); window.addEventListener("online", update); document.addEventListener("visibilitychange", update);
    return () => { serial.current++; controller.current?.abort(); window.clearInterval(timer); window.removeEventListener("focus", update); window.removeEventListener("online", update); document.removeEventListener("visibilitychange", update); };
  }, [refresh]);
  return <context.Provider value={{ ...state, refresh }}>{children}</context.Provider>;
}
export const usePlatformInfo = () => useContext(context);
