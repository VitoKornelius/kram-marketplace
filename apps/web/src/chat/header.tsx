import { useEffect, useRef, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { MessageCircle } from "lucide-react";
import type { ChatScope, ChatUnread } from "@marketplace/shared";
import { apiRequest, useAuth } from "../auth";
import { useChatActor, useChatPolling } from "./hooks";
import { chatHref } from "./state";
import "./chat.css";

export function ChatHeaderLink({ unread }: { unread?: ChatUnread | null } = {}) {
  const actor = useChatActor();
  return unread === undefined ? <ChatHeaderCounts key={actor ?? "anonymous"} actor={actor} /> : <ChatHeaderContent actor={actor} counts={unread} />;
}
export function useChatHeaderUnread(actor: string | null): ChatUnread | null {
  const alive = useRef(true);
  const currentActor = useRef(actor); currentActor.current = actor;
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const [result, setResult] = useState<{ actor: string; unread: ChatUnread } | null>(null); const [failures, setFailures] = useState(0);
  useEffect(() => { setResult(null); setFailures(0); }, [actor]);
  const refresh = async () => {
    const requested = actor; if (!requested) return;
    try { const unread = await apiRequest<ChatUnread>("/conversations/unread-count"); if (alive.current && currentActor.current === requested) { setResult({ actor: requested, unread }); setFailures(0); } }
    catch { if (alive.current && currentActor.current === requested) { setResult(null); setFailures(value => value + 1); } }
  };
  useChatPolling(refresh, !!actor, failures);
  return result?.actor === actor ? result.unread : null;
}
function ChatHeaderCounts({ actor }: { actor: string | null }) {
  return <ChatHeaderContent actor={actor} counts={useChatHeaderUnread(actor)} />;
}
function ChatHeaderContent({ actor, counts }: { actor: string | null; counts: ChatUnread | null }) {
  return <span className="chat-header"><Link className="nav-profile" to="/messages" aria-label={`Повідомлення покупця${counts ? `: ${counts.buyer} непрочитаних` : ""}`}><MessageCircle size={18} aria-hidden="true" /><span>Повідомлення</span>{actor && <span className="chat-badge">{counts?.buyer ?? "?"}</span>}</Link>{!!counts?.store && <Link to="/seller/messages" className="text-link" aria-label={`Повідомлення магазину: ${counts.store} непрочитаних`}>Магазин: {counts.store}</Link>}</span>;
}
export function ChatStartButton({ storeId, storeOrderId, productId, scope = "BUYER", children }: { storeId?: string; storeOrderId?: string; productId?: string; scope?: ChatScope; children?: ReactNode }) {
  const auth = useAuth(); const params = new URLSearchParams();
  const actor = useChatActor();
  const checkOwnership = !!actor && scope === "BUYER" && !!storeId && !storeOrderId;
  const ownershipKey = checkOwnership ? `${actor}:${storeId}` : null;
  const [ownership, setOwnership] = useState<{ key: string; own: boolean } | null>(null);
  useEffect(() => {
    let active = true;
    setOwnership(null);
    if (ownershipKey) void apiRequest<{ store: { id: string } | null }>("/seller/store")
      .then(result => { if (active) setOwnership({ key: ownershipKey, own: result.store?.id === storeId }); })
      .catch(() => { /* Ownership cannot be established; keep the action unavailable. */ });
    return () => { active = false; };
  }, [ownershipKey, storeId]);
  if (storeId) params.set("storeId", storeId); if (storeOrderId) params.set("storeOrderId", storeOrderId); if (productId) params.set("productId", productId);
  if (ownershipKey && ownership?.key !== ownershipKey) return null;
  if (ownershipKey && ownership?.own) return null;
  const href = `${chatHref(scope)}?${params}`;
  return <Link className="button button-secondary chat-start" to={auth.status === "authenticated" ? href : `/login?${new URLSearchParams({ returnUrl: href })}`}>{children ?? "Написати повідомлення"}</Link>;
}
