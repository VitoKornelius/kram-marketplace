import { useEffect, useLayoutEffect, useRef, useSyncExternalStore } from "react";
import { useAuth } from "../auth";
import { chatPollDelay, createChatStore } from "./state";

export const chatStore = createChatStore();
export function useChatActor() {
  const auth = useAuth(); return auth.status === "authenticated" && auth.user ? `${auth.user.id}:${auth.user.status}:${auth.user.role}` : null;
}
export function useChatState() { return useSyncExternalStore(chatStore.subscribe, chatStore.snapshot); }
export function ChatSession() {
  const actor = useChatActor();
  useLayoutEffect(() => {
    if (chatStore.snapshot().actor !== actor) chatStore.setTarget(actor, null);
  }, [actor]);
  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => { if (chatStore.snapshot().pending) { event.preventDefault(); event.returnValue = ""; } };
    window.addEventListener("beforeunload", warn); return () => window.removeEventListener("beforeunload", warn);
  }, []);
  return null;
}
export function useChatPolling(refresh: () => Promise<void>, enabled: boolean, failures = 0) {
  const callback = useRef(refresh); callback.current = refresh;
  const delay = useRef(5_000); delay.current = chatPollDelay(failures);
  useEffect(() => {
    if (!enabled) return;
    let disposed = false; let running = false; let timer: number | undefined;
    const run = async () => {
      window.clearTimeout(timer);
      if (disposed || running || document.visibilityState !== "visible" || navigator.onLine === false) return;
      running = true;
      try { await callback.current(); } finally { running = false; if (!disposed) timer = window.setTimeout(run, delay.current); }
    };
    const resume = () => { if (document.visibilityState === "visible") void run(); else window.clearTimeout(timer); };
    window.addEventListener("focus", resume); window.addEventListener("online", resume); document.addEventListener("visibilitychange", resume);
    void run();
    return () => { disposed = true; window.clearTimeout(timer); window.removeEventListener("focus", resume); window.removeEventListener("online", resume); document.removeEventListener("visibilitychange", resume); };
  }, [enabled]);
}
