import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Link, Navigate, useLocation, useNavigate, useParams } from "react-router-dom";
import type { ChatAdminContext, ChatConversationList, ChatMessage, ChatScope, ChatStartInput, ChatUpload } from "@marketplace/shared";
import { apiRequest, errorMessage, useAuth } from "../auth";
import { Loading, Notice } from "../components";
import { ReportButton } from "../reports";
import { formatMoney, moneyInput } from "../products/money";
import { chatStore, useChatActor, useChatPolling, useChatState } from "./hooks";
import { conversationPreview, chatComposerAccess, chatForActor, chatHref, parseChatContext } from "./state";
import { ChatImage } from "./media";
import "./chat.css";

const readableError = (error: unknown) => error instanceof Error ? error.message : errorMessage(error);
const date = (value: string) => new Intl.DateTimeFormat("uk-UA", { dateStyle: "short", timeStyle: "short" }).format(new Date(value));
const eventLabels = { ORDER_CREATED: "Створено замовлення", ORDER_CONFIRMED: "Замовлення підтверджено", ORDER_SHIPPED: "Замовлення відправлено", DISPUTE_OPENED: "Відкрито спір", DISPUTE_RESOLVED: "Ухвалено рішення щодо спору", RETURN_APPROVED: "Повернення схвалено", RETURN_SHIPPED: "Повернення відправлено", RETURN_RECEIVED: "Повернення отримано" };
const money = (minor: string, currency = "UAH") => currency === "UAH" ? formatMoney(minor) : `${moneyInput(minor)} ${currency}`;

export function ChatPage({ scope = "BUYER" }: { scope?: ChatScope }) {
  const auth = useAuth(); const actor = useChatActor(); const location = useLocation(); const { conversationId } = useParams();
  if (auth.status === "loading") return <Loading />;
  if (!actor) return <Navigate replace to={`/login?${new URLSearchParams({ returnUrl: location.pathname + location.search })}`} />;
  let context: Record<string, string>;
  try { context = parseChatContext(location.search); } catch (error) { return <Notice kind="error">{readableError(error)}</Notice>; }
  return <main className="chat-page" key={`${actor}:${scope}:${conversationId}:${location.search}`}><header className="chat-page-heading"><div><p className="eyebrow">{scope === "STORE" ? "Кабінет магазину" : "Особистий кабінет"}</p><h1>Повідомлення</h1></div><Link className="text-link" to={chatHref(scope === "STORE" ? "BUYER" : "STORE")}>{scope === "STORE" ? "Як покупець" : "Як магазин"}</Link></header>{conversationId ? <Conversation actor={actor} id={conversationId} context={context} scope={scope} /> : <><StartConversation actor={actor} scope={scope} context={context} /><ConversationList actor={actor} scope={scope} /></>}</main>;
}
export function AdminChatPage() {
  const auth = useAuth(); const actor = useChatActor(); const { conversationId } = useParams(); const location = useLocation();
  if (auth.status === "loading") return <Loading />;
  if (!actor || auth.user?.role !== "ADMIN") return <Notice kind="error">Доступ лише для адміністратора.</Notice>;
  let context: ChatAdminContext;
  try { const parsed = parseChatContext(location.search, true); context = parsed.reportId ? { reportId: parsed.reportId } : { disputeId: parsed.disputeId! }; } catch (error) { return <Notice kind="error">{readableError(error)}</Notice>; }
  if (!conversationId) return <Notice kind="error">Розмову не вказано.</Notice>;
  return <main className="chat-page" key={`${actor}:${conversationId}:${location.search}`}><h1>Розмова для розгляду</h1><p>Перегляд у межах {context.reportId ? "скарги" : "спору"}. Доступ фіксується в журналі аудиту.</p><Conversation actor={actor} id={conversationId} context={{}} scope="BUYER" admin={context} /></main>;
}
function StartConversation({ actor, scope, context }: { actor: string; scope: ChatScope; context: Record<string, string> }) {
  const navigate = useNavigate(); const [busy, setBusy] = useState(false); const [error, setError] = useState<unknown>(null); const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  if (!context.storeId && !context.storeOrderId) return null;
  const start = async () => {
    if (busy) return; setBusy(true); setError(null);
    try {
      const input: ChatStartInput = scope === "STORE" ? { storeOrderId: context.storeOrderId! } : { storeId: context.storeId!, ...(context.storeOrderId ? { storeOrderId: context.storeOrderId } : {}) };
      const result = await apiRequest<{ id: string }>("/conversations", "POST", input);
      if (alive.current) navigate(`${chatHref(scope, result.id)}?${new URLSearchParams(context)}`);
    } catch (problem) { if (alive.current) setError(problem); }
    finally { if (alive.current) setBusy(false); }
  };
  const valid = scope === "STORE" ? !!context.storeOrderId : !!context.storeId;
  return <section className="chat-start-panel"><h2>Розпочати розмову</h2><p>{context.productId ? "Товар буде додано до вашого повідомлення." : context.storeOrderId ? "Замовлення буде додано до вашого повідомлення." : "Поставте магазину своє запитання."} Текст можна написати після відкриття розмови.</p>{!valid && <Notice kind="error">Відкрийте розмову зі сторінки магазину або замовлення.</Notice>}{!!error && <Notice kind="error">{readableError(error)}</Notice>}<button type="button" className="button button-primary" disabled={busy || !valid} onClick={() => void start()}>{busy ? "Відкриваємо…" : "Відкрити розмову"}</button></section>;
}
function ConversationList({ actor, scope }: { actor: string; scope: ChatScope }) {
  const [search, setSearch] = useState(""); const [submitted, setSubmitted] = useState(""); const [page, setPage] = useState(1);
  return <section className="chat-list"><form className="chat-search" onSubmit={event => { event.preventDefault(); setSubmitted(search.trim()); setPage(1); }}><label htmlFor="chat-search">{scope === "STORE" ? "Ім’я покупця" : "Назва магазину"}</label><div><input id="chat-search" maxLength={100} value={search} onChange={event => setSearch(event.target.value)} /><button className="button button-secondary">Знайти</button></div></form><ListResults key={`${actor}:${scope}:${submitted}:${page}`} scope={scope} search={submitted} page={page} onPage={setPage} /></section>;
}
function ListResults({ scope, search, page, onPage }: { scope: ChatScope; search: string; page: number; onPage: (page: number) => void }) {
  const [result, setResult] = useState<ChatConversationList | null>(null); const [error, setError] = useState<unknown>(null); const [failures, setFailures] = useState(0); const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const refresh = async () => { try { const data = await apiRequest<ChatConversationList>(`/conversations?${new URLSearchParams({ scope, search, page: String(page), pageSize: "20" })}`); if (alive.current) { setResult(data); setError(null); setFailures(0); } } catch (problem) { if (alive.current) { setError(problem); setFailures(value => value + 1); } } };
  useChatPolling(refresh, true, failures);
  return <>{!!error && <Notice kind="error">{readableError(error)} <button type="button" onClick={() => void refresh()}>Повторити</button></Notice>}{!result && !error && <Loading />}{result && <>{!result.items.length && <p>Розмов поки немає. Напишіть зі сторінки магазину, товару або замовлення.</p>}<ul className="chat-conversations">{result.items.map(item => <li key={item.id}><Link to={chatHref(scope, item.id)}><div><strong>{scope === "STORE" ? item.buyer.name : item.store.name}</strong>{item.unreadCount > 0 && <span className="chat-badge" aria-label={`${item.unreadCount} непрочитаних`}>{item.unreadCount}</span>}</div><p>{conversationPreview(item.lastMessage)}</p>{item.lastMessageAt && <time dateTime={item.lastMessageAt}>{date(item.lastMessageAt)}</time>}</Link></li>)}</ul><nav className="chat-pagination" aria-label="Сторінки розмов"><button className="button button-secondary" disabled={page === 1} onClick={() => onPage(page - 1)}>Попередня</button><span>Сторінка {page}</span><button className="button button-secondary" disabled={page * result.pageSize >= result.total} onClick={() => onPage(page + 1)}>Наступна</button></nav></>}</>;
}
function Conversation({ actor, id, context, scope, admin }: { actor: string; id: string; context: Record<string, string>; scope: ChatScope; admin?: ChatAdminContext }) {
  const raw = useChatState(); const state = chatForActor(raw, actor, id, admin); const area = useRef<HTMLDivElement>(null); const tail = useRef<HTMLDivElement>(null); const initial = useRef(false);
  const [atBottom, setAtBottom] = useState(true); const [visible, setVisible] = useState(document.visibilityState === "visible");
  const adminKey = JSON.stringify(admin);
  useLayoutEffect(() => { chatStore.setTarget(actor, id, admin); return () => chatStore.setTarget(null, null); }, [actor, id, adminKey]);
  useChatPolling(chatStore.refresh, raw.actor === actor && raw.target === id, state.failures);
  useEffect(() => { const change = () => setVisible(document.visibilityState === "visible"); document.addEventListener("visibilitychange", change); return () => document.removeEventListener("visibilitychange", change); }, []);
  const last = state.messages.at(-1);
  useLayoutEffect(() => {
    if (area.current && last && (!initial.current || atBottom)) { area.current.scrollTop = area.current.scrollHeight; initial.current = true; }
  }, [last?.id]);
  useEffect(() => {
    if (!last || !tail.current || !area.current || !visible || admin) return;
    // Observe the rendered final message, not a server timestamp or a fetched but hidden page.
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting && entry.intersectionRatio >= 0.99) && document.visibilityState === "visible") void chatStore.markVisible(last.id, true);
    }, { root: null, threshold: [0.99, 1] });
    observer.observe(tail.current); return () => observer.disconnect();
  }, [last?.id, visible, adminKey, state.conversation]);
  const older = async () => {
    const element = area.current;
    const anchor = element && Array.from(element.querySelectorAll<HTMLElement>("[data-chat-message]")).find(item => item.getBoundingClientRect().bottom > element.getBoundingClientRect().top);
    const anchorTop = anchor?.getBoundingClientRect().top;
    setAtBottom(false); await chatStore.older();
    requestAnimationFrame(() => {
      // Preserve a visible message, so simultaneous tail appends cannot shift the reader.
      if (element && element === area.current && anchor?.isConnected && anchorTop !== undefined) element.scrollTop += anchor.getBoundingClientRect().top - anchorTop;
    });
  };
  return <section className="chat-conversation">{!admin && <Link className="text-link" to={chatHref(scope)}>← Усі розмови</Link>}{state.conversation && <header className="chat-conversation-heading"><h2>{admin ? `${state.conversation.buyer.name} ↔ ${state.conversation.store.name}` : state.conversation.scope === "STORE" ? state.conversation.buyer.name : state.conversation.store.name}</h2>{state.conversation.store.href && <Link className="text-link" to={state.conversation.store.href}>До магазину</Link>}</header>}{!!state.error && <Notice kind="error">{readableError(state.error)} <button type="button" onClick={() => void chatStore.refresh()}>Повторити</button></Notice>}{state.loading && <Loading />}<div className="chat-history" ref={area} role="region" aria-label="Історія повідомлень" tabIndex={0} onScroll={() => { const el = area.current; if (el) setAtBottom(el.scrollHeight - el.scrollTop - el.clientHeight < 32); }}>{state.nextBefore && <button type="button" className="button button-secondary chat-older" disabled={state.olderLoading} onClick={() => void older()}>{state.olderLoading ? "Завантажуємо…" : "Попередні повідомлення"}</button>}{!state.loading && !last && state.conversation && <p>Напишіть перше повідомлення.</p>}{state.messages.map(message => <Message key={message.id} message={message} own={message.senderType === state.conversation?.scope} admin={admin} peerRead={!!state.conversation?.peerLastReadCreatedAt && (message.createdAt < state.conversation.peerLastReadCreatedAt || message.createdAt === state.conversation.peerLastReadCreatedAt && message.id <= (state.conversation.peerLastReadMessageId ?? ""))} />)}<div ref={tail} className="chat-tail" aria-hidden="true" /></div>{!atBottom && last && <button className="button button-secondary chat-new" onClick={() => { if (area.current) area.current.scrollTop = area.current.scrollHeight; setAtBottom(true); }}>До останніх повідомлень</button>}{state.conversation && !admin && <Composer key={`${actor}:${id}`} context={context} />}{admin && <p className="chat-readonly">Лише перегляд. Повідомлення залишаються непрочитаними для учасників.</p>}</section>;
}
function Message({ message, own, admin, peerRead }: { message: ChatMessage; own: boolean; admin?: ChatAdminContext; peerRead: boolean }) {
  return <article data-chat-message={message.id} className={`chat-message ${own ? "chat-own" : ""} ${message.type === "SYSTEM_EVENT" ? "chat-system" : ""}`} aria-label={`Повідомлення: ${message.senderName}`}><header><strong>{message.type === "SYSTEM_EVENT" ? "Система" : message.senderName}</strong><time dateTime={message.createdAt}>{date(message.createdAt)}</time></header>{message.systemEventType && <p>{eventLabels[message.systemEventType]}</p>}{message.text && <p className="chat-text">{message.text}</p>}{message.product && <div className="chat-context">{message.product.available && message.product.href ? <Link to={message.product.href}>{message.product.imageUrl && <img src={message.product.imageUrl} alt="" />}<strong>{message.product.name}</strong>{message.product.priceMinor && <span>{money(message.product.priceMinor)}</span>}</Link> : <span>Товар більше недоступний</span>}</div>}{message.storeOrder && <Link className="chat-context" to={message.storeOrder.href}>Замовлення №{message.storeOrder.publicNumber}<span>{message.storeOrder.status} · {money(message.storeOrder.totalMinor, message.storeOrder.currency)}</span></Link>}{!!message.attachments.length && <div className="chat-images">{message.attachments.map(item => <ChatImage key={item.id} conversationId={message.conversationId} uploadId={item.uploadId} width={item.width} height={item.height} admin={admin} />)}</div>}{own && <small>{peerRead ? "Прочитано" : "Надіслано"}</small>}{!admin && !own && message.type === "USER_CONTENT" && message.canReport && <ReportButton targetType="MESSAGE" targetId={message.id} />}</article>;
}
type Staged = { localId: string; file: File; upload?: ChatUpload; busy: boolean; error?: string };
function Composer({ context }: { context: Record<string, string> }) {
  const state = useChatState(); const [text, setText] = useState(""); const [files, setFiles] = useState<Staged[]>([]); const [fileError, setFileError] = useState<string | null>(null); const [product, setProduct] = useState(context.productId ?? null); const [order, setOrder] = useState(context.storeOrderId ?? null); const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const locked = !!state.pending || state.sending; const { allowed, needsOrder } = chatComposerAccess(state.conversation, order); const uploading = files.some(item => item.busy);
  const upload = async (item: Staged) => { setFiles(previous => previous.map(row => row.localId === item.localId ? { ...row, busy: true, error: undefined } : row)); try { const result = await chatStore.upload(item.file); if (alive.current && result) setFiles(previous => previous.map(row => row.localId === item.localId ? { ...row, busy: false, upload: result } : row)); } catch (error) { if (alive.current) setFiles(previous => previous.map(row => row.localId === item.localId ? { ...row, busy: false, error: readableError(error) } : row)); } };
  const choose = (selected: File[]) => {
    if (files.length + selected.length > 5) { setFileError("Можна додати не більше 5 зображень."); return; }
    if (selected.some(file => !["image/jpeg", "image/png", "image/webp"].includes(file.type) || file.size > (state.conversation?.imageMaxBytes ?? 0))) { setFileError("Перевірте формат і розмір кожного зображення."); return; }
    if (selected.some(file => files.some(item => item.file.name === file.name && item.file.size === file.size && item.file.lastModified === file.lastModified))) { setFileError("Це зображення вже додано."); return; }
    setFileError(null); const added = selected.map(file => ({ localId: crypto.randomUUID(), file, busy: true })); setFiles(previous => [...previous, ...added]); added.forEach(item => void upload(item));
  };
  const send = async () => { const success = await chatStore.send(state.pending ? undefined : { text: text.trim() || null, productId: product, storeOrderId: order, uploadIds: files.flatMap(item => item.upload ? [item.upload.uploadId] : []) }); if (success && alive.current) { setText(""); setFiles([]); setFileError(null); } };
  return <form className="chat-composer" onSubmit={event => { event.preventDefault(); if (!state.sending && !uploading && (state.pending || allowed)) void send(); }}>{!allowed && <Notice kind="error">{state.conversation?.sendUnavailableReason ?? "Надсилання наразі недоступне."}{needsOrder && <><p>Оберіть відповідне активне замовлення та відкрийте розмову з його сторінки.</p><Link className="text-link" to={state.conversation?.scope === "STORE" ? "/seller/orders" : "/orders"}>Обрати замовлення</Link></>}</Notice>}{(product || order) && <div className="chat-context-selection"><span>{product && "Товар додано. "}{order && "Замовлення додано."}</span><button type="button" disabled={locked} onClick={() => { setProduct(null); setOrder(null); }}>Прибрати контекст</button></div>}<label htmlFor="chat-message">Ваше повідомлення</label><textarea id="chat-message" rows={3} maxLength={4000} value={text} disabled={locked || !allowed} onChange={event => setText(event.target.value)} placeholder="Напишіть запитання…" /><small>{text.length} / 4000 · JPEG, PNG, WebP · до 5 зображень, кожне до {((state.conversation?.imageMaxBytes ?? 0) / 1024 / 1024).toLocaleString("uk-UA", { maximumFractionDigits: 2 })} МБ</small><label className="chat-file-label">Додати зображення<input type="file" accept="image/jpeg,image/png,image/webp" multiple disabled={locked || !allowed || files.length >= 5} onChange={event => { choose(Array.from(event.target.files ?? [])); event.target.value = ""; }} /></label>{fileError && <Notice kind="error">{fileError}</Notice>}<ul className="chat-staged">{files.map(item => <li key={item.localId}>{item.upload && state.target && <ChatImage conversationId={state.target} uploadId={item.upload.uploadId} width={item.upload.width} height={item.upload.height} />}<span>{item.file.name}</span>{item.busy && <span role="status">Завантаження…</span>}{item.error && <><span role="alert">{item.error}</span><button type="button" disabled={locked} onClick={() => void upload(item)}>Повторити завантаження</button></>}<button type="button" disabled={locked || item.busy} onClick={() => setFiles(previous => previous.filter(row => row.localId !== item.localId))}>Прибрати</button></li>)}</ul>{!!state.sendError && <Notice kind="error">{readableError(state.sendError)}</Notice>}{state.pending && !state.sending && <p role="status">Результат надсилання ще не підтверджений. Повторна спроба використовує той самий текст, вкладення та ключ; копія повідомлення не створюється.</p>}<button type="submit" className="button button-primary" disabled={state.sending || uploading || (!state.pending && (!allowed || files.some(item => !item.upload) || (!text.trim() && !files.length)))}>{state.sending ? "Надсилаємо…" : state.pending ? "Уточнити результат / повторити" : "Надіслати"}</button></form>;
}


