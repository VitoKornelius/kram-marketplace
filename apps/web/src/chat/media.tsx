import { useLayoutEffect, useState } from "react";
import type { ChatAdminContext } from "@marketplace/shared";
import { apiBlob } from "../auth";
import { chatBase, chatQuery } from "./state";
import { useChatActor } from "./hooks";

export function ChatImage({ conversationId, uploadId, admin, width, height }: { conversationId: string; uploadId: string; admin?: ChatAdminContext; width: number; height: number }) {
  const actor = useChatActor(); const context = JSON.stringify(admin); const identity = `${actor}:${conversationId}:${uploadId}:${context}`;
  const [result, setResult] = useState<{ identity: string; url?: string; failed?: boolean } | null>(null);
  useLayoutEffect(() => {
    let disposed = false; let objectUrl: string | undefined;
    setResult(null);
    if (actor) void apiBlob(`${chatBase(conversationId, admin)}/uploads/${encodeURIComponent(uploadId)}${chatQuery(admin)}`).then(blob => {
      if (disposed) return;
      objectUrl = URL.createObjectURL(blob); setResult({ identity, url: objectUrl });
    }).catch(() => { if (!disposed) setResult({ identity, failed: true }); });
    return () => { disposed = true; if (objectUrl) URL.revokeObjectURL(objectUrl); };
  }, [identity]);
  if (!actor || result?.identity !== identity) return <span role="status">Завантаження зображення…</span>;
  return result.url ? <a href={result.url} target="_blank" rel="noreferrer" aria-label="Відкрити вкладене зображення"><img src={result.url} width={width} height={height} alt="Зображення в розмові" /></a> : <span role="status">Зображення недоступне.</span>;
}
