import type { ChatAdminContext, ChatConversation, ChatMessage, ChatMessagePage, ChatReadReceipt, ChatSendInput, ChatUpload } from "@marketplace/shared";
import { ApiError, apiRequest } from "../auth";

export function conversationPreview(message: ChatConversation["lastMessage"]) {
  if (!message) return "Нова розмова";
  if (message.text) return message.text;
  if (message.senderType === "SYSTEM") return "Системне повідомлення про замовлення";
  return message.hasImages ? "Зображення" : "Повідомлення";
}

export const chatBase = (id: string, admin?: ChatAdminContext) => `${admin ? "/admin" : ""}/conversations/${encodeURIComponent(id)}`;
export const chatQuery = (admin?: ChatAdminContext, params: Record<string, string> = {}) => {
  const query = new URLSearchParams(params);
  if (admin?.reportId) query.set("reportId", admin.reportId);
  if (admin?.disputeId) query.set("disputeId", admin.disputeId);
  return query.size ? `?${query}` : "";
};
export const chatHref = (scope: "BUYER" | "STORE", id?: string) => `${scope === "STORE" ? "/seller" : ""}/messages${id ? `/${encodeURIComponent(id)}` : ""}`;
export function parseChatContext(search: string, admin = false) {
  const query = new URLSearchParams(search); const allowed = admin ? ["reportId", "disputeId"] : ["storeId", "storeOrderId", "productId"];
  for (const [key, value] of query) if (!allowed.includes(key) || query.getAll(key).length !== 1 || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) throw new Error("Некоректний контекст розмови.");
  if (admin && Number(query.has("reportId")) + Number(query.has("disputeId")) !== 1) throw new Error("Відкрийте розмову з конкретної скарги або спору.");
  return Object.fromEntries(query) as Record<string, string>;
}
export const mergeMessages = (old: ChatMessage[], added: ChatMessage[]) => [...new Map([...old, ...added].map(item => [item.id, item])).values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
export const ambiguousChatError = (error: unknown) => !(error instanceof ApiError) || error.status === 0 || error.status >= 500 || error.status === 408 || error.status === 429;
type Pending = { key: string; body: ChatSendInput };
export type ChatState = {
  actor: string | null; target: string | null; context: string; conversation: ChatConversation | null; messages: ChatMessage[];
  loading: boolean; olderLoading: boolean; nextBefore: string | null; cursor: string | null; error: unknown;
  pending: Pending | null; sending: boolean; sendError: unknown; failures: number;
};
export const emptyChatState: ChatState = { actor: null, target: null, context: "", conversation: null, messages: [], loading: false, olderLoading: false, nextBefore: null, cursor: null, error: null, pending: null, sending: false, sendError: null, failures: 0 };
export const chatForActor = (state: ChatState, actor: string | null, target: string, admin?: ChatAdminContext) => actor && state.actor === actor && state.target === target && state.context === (JSON.stringify(admin) ?? "") ? state : emptyChatState;
export const chatPollDelay = (failures: number) => Math.min(60_000, 5_000 * 2 ** Math.min(failures, 4));
export function chatComposerAccess(conversation: ChatConversation | null, orderId: string | null) {
  const needsOrder = !!conversation?.requiresOrderContext && !orderId;
  return { needsOrder, allowed: !!conversation?.canSend && !needsOrder };
}
const digest = async (bytes: BufferSource) => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))).map(value => value.toString(16).padStart(2, "0")).join("");
// Only fingerprints and keys survive a page/account change; private text, files and DTOs do not.
const uncertainKeys = new Map<string, string>();
const uploadFingerprints = new Map<string, string>();
async function intentKey(actor: string, target: string, payload: string | ArrayBuffer, kind: string) {
  const hash = await digest(typeof payload === "string" ? new TextEncoder().encode(payload) : payload);
  const fingerprint = `${actor.split(":")[0]}:${target}:${kind}:${hash}`;
  const previous = uncertainKeys.get(fingerprint);
  const key = previous ?? crypto.randomUUID(); uncertainKeys.set(fingerprint, key);
  return { key, fingerprint, hash, reused: !!previous };
}
export function createChatStore() {
  let state = emptyChatState; let generation = 0; let admin: ChatAdminContext | undefined; let flight: Promise<void> | null = null; let reading = false;
  const listeners = new Set<() => void>();
  const emit = (patch: Partial<ChatState>) => { state = { ...state, ...patch }; listeners.forEach(fn => fn()); };
  const current = (owner: number) => owner === generation && !!state.actor;
  const path = (suffix = "", params: Record<string, string> = {}) => `${chatBase(state.target!, admin)}${suffix}${chatQuery(admin, params)}`;
  const fail = (owner: number, error: unknown) => {
    if (!current(owner)) return;
    if (error instanceof ApiError && [401, 403, 404].includes(error.status)) {
      generation += 1; flight = null; emit({ ...emptyChatState, actor: state.actor, target: state.target, context: state.context, error });
    } else emit({ error, failures: state.failures + 1 });
  };
  const refresh = (): Promise<void> => {
    if (!state.actor || !state.target) return Promise.resolve(); if (flight) return flight;
    const owner = generation; emit({ loading: !state.conversation });
    flight = (async () => {
      try {
        const conversation = await apiRequest<ChatConversation>(path()); if (!current(owner)) return;
        emit({ conversation });
        let cursor = state.cursor; const initial = !cursor;
        const seen = new Set<string>();
        do {
          const page = await apiRequest<ChatMessagePage>(path("/messages", cursor ? { after: cursor } : {})); if (!current(owner)) return;
          emit({ messages: mergeMessages(state.messages, page.items), cursor: page.latestCursor ?? state.cursor,
            ...(initial && !cursor ? { nextBefore: page.nextBefore } : {}) });
          cursor = page.nextAfter;
          if (cursor && seen.has(cursor)) throw new Error("Повторення курсора історії.");
          if (cursor) seen.add(cursor);
        } while (cursor);
        emit({ error: null, failures: 0 });
      } catch (error) { fail(owner, error); }
      finally { if (current(owner)) { flight = null; emit({ loading: false }); } }
    })(); return flight;
  };
  return {
    snapshot: () => state,
    subscribe(fn: () => void) { listeners.add(fn); return () => { listeners.delete(fn); }; },
    setTarget(actor: string | null, target: string | null, context?: ChatAdminContext) {
      if (state.actor === actor && state.target === target && JSON.stringify(admin) === JSON.stringify(context)) return;
      generation += 1; flight = null; reading = false; admin = context; emit({ ...emptyChatState, actor, target, context: JSON.stringify(context) ?? "" });
    },
    refresh,
    async older() {
      if (!state.nextBefore || state.olderLoading || !state.actor) return;
      const owner = generation; const before = state.nextBefore; emit({ olderLoading: true });
      try { const page = await apiRequest<ChatMessagePage>(path("/messages", { before })); if (current(owner)) emit({ messages: mergeMessages(state.messages, page.items), nextBefore: page.nextBefore }); }
      catch (error) { fail(owner, error); }
      finally { if (current(owner)) emit({ olderLoading: false }); }
    },
    async markVisible(id: string, visible: boolean) {
      if (!visible || admin || reading || !state.actor || !state.messages.some(message => message.id === id) || state.conversation?.ownLastReadMessageId === id) return;
      const owner = generation; const selected = state.messages.find(message => message.id === id)!;
      const prior = state.messages.find(message => message.id === state.conversation?.ownLastReadMessageId);
      if (prior && (prior.createdAt > selected.createdAt || prior.createdAt === selected.createdAt && prior.id >= selected.id)) return;
      reading = true;
      try { const receipt = await apiRequest<ChatReadReceipt>(path("/read"), "PUT", { lastReadMessageId: id }); if (current(owner) && state.conversation) emit({ conversation: { ...state.conversation, ownLastReadMessageId: receipt.lastReadMessageId, unreadCount: receipt.unreadCount } }); }
      catch (error) { fail(owner, error); }
      finally { if (current(owner)) reading = false; }
    },
    async send(input?: ChatSendInput) {
      if (!state.actor || admin || state.sending || !state.target) return false;
      if (!state.pending && !input) return false;
      const owner = generation; const actor = state.actor; const target = state.target; emit({ sending: true, sendError: null });
      let fingerprint: string | null = null; let previouslyUncertain = !!state.pending;
      try {
        const body = state.pending?.body ?? { ...input!, text: input!.text?.trim() || null, uploadIds: [...input!.uploadIds] };
        const intent = await intentKey(actor, target, JSON.stringify(body), "send"); fingerprint = intent.fingerprint;
        previouslyUncertain ||= intent.reused;
        if (!current(owner)) return false;
        const pending = state.pending ?? { key: intent.key, body }; emit({ pending });
        await apiRequest<ChatMessage>(path("/messages"), "POST", pending.body, { "Idempotency-Key": pending.key });
        if (!current(owner)) return false;
        uncertainKeys.delete(fingerprint);
        pending.body.uploadIds.forEach(id => { const hash = uploadFingerprints.get(id); if (hash) uncertainKeys.delete(hash); uploadFingerprints.delete(id); });
        emit({ pending: null });
        // Do not move the polling cursor to the send receipt: unseen concurrent messages may precede it.
        await refresh(); return current(owner);
      } catch (error) {
        if (current(owner)) {
          if (!previouslyUncertain && !ambiguousChatError(error)) { if (fingerprint) uncertainKeys.delete(fingerprint); emit({ pending: null }); }
          emit({ sendError: error });
        }
        return false;
      } finally { if (current(owner)) emit({ sending: false }); }
    },
    async upload(file: File): Promise<ChatUpload | null> {
      if (!state.actor || !state.target || admin) return null;
      const owner = generation; const actor = state.actor; const target = state.target;
      if (!["image/jpeg", "image/png", "image/webp"].includes(file.type) || file.size > (state.conversation?.imageMaxBytes ?? 0)) throw new Error("Оберіть JPEG, PNG або WebP у межах дозволеного розміру.");
      const intent = await intentKey(actor, target, await file.arrayBuffer(), `upload:${file.type}`); if (!current(owner)) return null;
      try {
        const upload = await apiRequest<ChatUpload>(path("/uploads"), "POST", file, { "Idempotency-Key": intent.key, "Content-Type": file.type });
        uploadFingerprints.set(upload.uploadId, intent.fingerprint);
        return current(owner) ? upload : null;
      } catch (error) { if (!intent.reused && !ambiguousChatError(error)) uncertainKeys.delete(intent.fingerprint); throw error; }
    },
  };
}
