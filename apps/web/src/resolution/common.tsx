import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import type { CancellationReason, DisputeDetailDTO, DisputeEvidencePhase, DisputeReason, DisputeStatus, ResolutionContext, ReturnReason } from "@marketplace/shared";
import { ApiError, apiBlob, errorMessage, useAuth } from "../auth";
import { Loading, Notice } from "../components";
import { resolutionStore, useResolution } from "./hooks";
import { commandHref, contextPrefix, privateEvidencePath, type ResolutionState } from "./state";

export const date = (value: string) => new Date(value).toLocaleString("uk-UA", { dateStyle: "medium", timeStyle: "short" });
export const disputeStatuses: Record<DisputeStatus, string> = { OPEN: "Відкрито", UNDER_REVIEW: "На розгляді", RESOLVED: "Вирішено" };
export const cancellationReasons: Record<CancellationReason, string> = { BUYER_CHANGED_MIND: "Передумав купувати", BUYER_ORDER_MISTAKE: "Помилка в замовленні", SELLER_OUT_OF_STOCK: "Товар закінчився", SELLER_ITEM_DAMAGED: "Товар пошкоджено", SELLER_CANNOT_FULFILL: "Не можу виконати замовлення", ADMIN_DECISION: "Рішення адміністратора", OTHER: "Інша причина" };
export const disputeReasons: Record<DisputeReason, string> = { NOT_RECEIVED: "Не отримано", WRONG_ITEM: "Отримано інший товар", DAMAGED: "Товар пошкоджений", NOT_AS_DESCRIBED: "Не відповідає опису", MISSING_ITEMS: "Неповна комплектація", OTHER: "Інша проблема" };
export const returnReasons: Record<ReturnReason, string> = { WRONG_ITEM: "Отримано інший товар", DAMAGED: "Товар пошкоджений", NOT_AS_DESCRIBED: "Не відповідає опису", MISSING_ITEMS: "Неповна комплектація", OTHER: "Інша причина" };
export const evidencePhaseNames: Record<DisputeEvidencePhase, string> = { DISPUTE: "Початковий розгляд спору", RETURN_RECEIPT: "Отримання фізичного повернення" };
export function ResolutionDemo() {
  return <div className="checkout-demo"><p>Скасування, повернення та розблокування суми змінюють лише внутрішній облік. Реальні гроші не списуються, не повертаються і не переказуються продавцю.</p></div>;
}
export function ResolutionFailure({ error }: { error: unknown }) {
  const code = error instanceof ApiError ? error.code : "";
  const messages: Record<string, string> = {
    STATUS_CONFLICT: "Стан уже змінився. Оновлюємо дані; перевірте їх перед новою дією.",
    VERSION_CONFLICT: "Інший учасник змінив замовлення або додав докази. Перегляньте актуальні дані перед новим підтвердженням.",
    CHECKOUT_EXPIRED: "Час оплати минув. Оформлення завершене без оплати.",
    DISPUTE_ALREADY_EXISTS: "Для цього замовлення вже існує спір. Відкрийте його зі сторінки замовлення.",
    ORDER_HAS_ACTIVE_DISPUTE: "Для замовлення є активний спір. Перейдіть до його розгляду.",
    ORDER_HAS_ACTIVE_RETURN: "За цим замовленням триває повернення. Поточна дія недоступна.",
    RETURN_WORKFLOW_UNAVAILABLE: "Початкова дія не виконала фізичне повернення. Перегляньте актуальну справу й підготуйте нове рішення з даними повернення.",
    RETURN_DETAILS_REQUIRED: "Для рішення потрібні причина нового повернення або актуальне наявне повернення. Перегляньте справу й підготуйте рішення знову.",
    RETURN_ALREADY_EXISTS: "Для замовлення вже існує повернення. Відкрийте його зі сторінки замовлення.",
    RETURN_DISPATCHED_REQUIRES_ADJUDICATION: "Повернення вже відправлено. Потрібне окреме обґрунтоване рішення щодо його отримання.",
    EVIDENCE_LIMIT_REACHED: "Досягнуто ліміту доказів для поточного етапу. Перегляньте лічильники записів і фото нижче.",
    EVIDENCE_ALREADY_ATTACHED: "Це фото вже додано до доказів. Перевірте актуальний список.",
    UPLOAD_NOT_AVAILABLE: "Завантажене фото недоступне для додавання до цього спору.",
    UPLOAD_LIMIT_REACHED: "Досягнуто ліміту завантажень. Зачекайте перед новою спробою.",
    STORE_NOT_ACTIVE: "Поточний стан магазину не дозволяє виконати цю дію.",
  };
  return <Notice kind="error">{messages[code] || errorMessage(error)}</Notice>;
}
export function ResolutionNotice({ state }: { state?: ResolutionState }) {
  const current = useResolution(); const value = state ?? current;
  if (!value.command || value.phase === "idle") return null;
  const upload = value.command.action === "UPLOAD_EVIDENCE"; const attach = value.command.action === "ADD_EVIDENCE";
  if (value.phase === "pending") return <Notice><p>{upload ? "Крок 1: завантажуємо приватне фото. До доказів його ще не додано." : attach ? "Крок 2: додаємо доказ до спору…" : "Зберігаємо підтверджену дію…"}</p><p>Дочекайтеся відповіді перед наступною дією.</p></Notice>;
  if (value.phase === "uncertain") return <Notice kind="warning"><p><strong>{upload ? "Результат завантаження фото ще невідомий." : attach ? "Додавання доказу ще не підтверджено." : "Результат дії ще не підтверджено."}</strong></p><p>Початкові дані й ключ збережено лише в цій вкладці для вашого облікового запису. Повторення уточнить ту саму дію.</p><p>{errorMessage(value.error)}</p><button type="button" className="button button-secondary" disabled={value.denied || value.command.context === "ADMIN" && (!value.active || !value.admin) || value.command.action === "CANCEL_CHECKOUT" && !value.active} onClick={() => { void resolutionStore.retry(); }}>Уточнити результат початкової дії</button><p><Link className="text-link" to={commandHref(value.command)}>Відкрити сторінку цієї дії</Link></p><p>Не закривайте вкладку до уточнення результату. За потреби увійдіть знову до початкового облікового запису.</p></Notice>;
  if (value.phase === "confirmed") return <Notice kind="success"><p>{upload ? "Крок 1 завершено: фото завантажено приватно. Воно ще не є доказом. Оновлюємо спір перед окремим додаванням." : attach ? "Доказ додано. Завантажуємо актуальний список доказів." : "Дію підтверджено. Завантажуємо актуальний стан."}</p><Link className="text-link" to={commandHref(value.command)}>Переглянути актуальні дані</Link></Notice>;
  return <ResolutionFailure error={value.error} />;
}
export function ResolutionNavigation({ context }: { context: ResolutionContext }) {
  const prefix = contextPrefix(context);
  return <nav className="resolution-navigation" aria-label="Замовлення, спори та повернення"><Link className="text-link" to={`${prefix}/orders`}>{context === "ADMIN" ? "Пошук замовлення" : context === "SELLER" ? "Замовлення магазину" : "Мої замовлення"}</Link><Link className="text-link" to={`${prefix}/disputes`}>{context === "ADMIN" ? "Черга спорів" : context === "SELLER" ? "Спори магазину" : "Мої спори"}</Link><Link className="text-link" to={`${prefix}/returns`}>{context === "ADMIN" ? "Черга повернень" : context === "SELLER" ? "Повернення магазину" : "Мої повернення"}</Link>{context === "ADMIN" && <Link className="text-link" to="/admin/orders/shipped-attention">Увага до відправлень</Link>}</nav>;
}
export function EvidenceGroups({ detail, context, selectedIds, onSelect, disabled = false }: { detail: DisputeDetailDTO; context: ResolutionContext; selectedIds?: string[]; onSelect?: (id: string, checked: boolean) => void; disabled?: boolean }) {
  return <section className="resolution-evidence"><h2>Докази ({detail.evidence.length})</h2><p>Докази після додавання незмінні. Фото доступні лише учасникам спору й активним адміністраторам.</p>{(["DISPUTE", "RETURN_RECEIPT"] as const).map(phase => {
    const items = detail.evidence.filter(item => item.phase === phase); const budget = detail.evidencePhases.find(item => item.phase === phase);
    return <section className="resolution-evidence-phase" key={phase}><h3>{evidencePhaseNames[phase]}{detail.activeEvidencePhase === phase ? " · поточний етап" : ""}</h3>{budget && <><p>Ваші записи: {budget.ownEntries} / {budget.ownEntryLimit}; фото: {budget.ownImages} / {budget.ownImageLimit}.</p><p>Усі учасники: {budget.totalEntries} / {budget.totalEntryLimit} записів; {budget.totalImages} / {budget.totalImageLimit} фото.</p></>}{items.length ? <ol className="resolution-evidence-list">{items.map(item => <li className="panel" key={item.id}>{onSelect && <label className="return-evidence-choice"><input type="checkbox" checked={selectedIds?.includes(item.id) ?? false} disabled={disabled || !selectedIds?.includes(item.id) && (selectedIds?.length ?? 0) >= 100} onChange={event => onSelect(item.id, event.target.checked)} /> Використати цей доказ в обґрунтуванні</label>}<p><strong>{item.authorContext === "BUYER_AND_SELLER" ? "Покупець і власник магазину" : item.authorContext === "BUYER" ? "Покупець" : "Магазин"}</strong> · {date(item.createdAt)}</p>{item.description && <p className="resolution-text">{item.description}</p>}<PrivateEvidenceImage path={item.imagePath} unavailable={item.imageUnavailable} context={context} disputeId={detail.id} /></li>)}</ol> : <p>На цьому етапі докази ще не додані.</p>}</section>; })}</section>;
}
export function ResolutionPage({ title, context, children }: { title: string; context: ResolutionContext; children: ReactNode }) {
  const auth = useAuth();
  return <main className="checkout-page resolution-page"><ResolutionNavigation context={context} /><header className="checkout-heading"><span className="kicker">КРАМ / {context === "ADMIN" ? "РОЗГЛЯД ЗАМОВЛЕНЬ" : "ВИРІШЕННЯ ПИТАНЬ"}</span><h1>{title}</h1></header>{auth.user?.status === "BLOCKED" && context !== "ADMIN" && <Notice kind="warning">Обліковий запис заблокований. Перегляд і вирішення власних уже оплачених замовлень залишаються доступними.</Notice>}<ResolutionDemo /><ResolutionNotice />{children}</main>;
}
export function Modal({ title, children, onClose }: { title: string; children: ReactNode; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null); const close = useRef<HTMLButtonElement>(null); const id = useId();
  useEffect(() => {
    const opener = document.activeElement; const node = dialog.current;
    node?.showModal(); close.current?.focus();
    return () => { node?.close(); if (opener instanceof HTMLElement && opener.isConnected) opener.focus(); };
  }, []);
  return <dialog ref={dialog} className="resolution-dialog" aria-labelledby={`${id}-title`} onCancel={event => { event.preventDefault(); onClose(); }}><div className="resolution-dialog-heading"><h2 id={`${id}-title`}>{title}</h2><button ref={close} type="button" className="inline-button" onClick={onClose} aria-label="Закрити діалог">Закрити</button></div>{children}</dialog>;
}
export function TextArea({ id, label, value, setValue, maxLength, required = false, disabled = false }: { id: string; label: string; value: string; setValue: (value: string) => void; maxLength: number; required?: boolean; disabled?: boolean }) {
  return <div className="field"><label htmlFor={id}>{label}{required ? " *" : ""}</label><textarea id={id} rows={4} value={value} onChange={event => setValue(event.target.value)} maxLength={maxLength} required={required} disabled={disabled} aria-describedby={`${id}-limit`} /><small id={`${id}-limit`} className="field-hint">{value.length} / {maxLength} символів</small></div>;
}
export function PrivateEvidenceImage({ path, context, disputeId, unavailable = false }: { path: string | null; context: ResolutionContext; disputeId: string; unavailable?: boolean }) {
  const auth = useAuth(); const owner = auth.status === "authenticated" ? auth.user?.id ?? null : null;
  const safePath = unavailable ? null : privateEvidencePath(path, context, disputeId);
  const [loaded, setLoaded] = useState<{ owner: string; path: string; url: string } | null>(null); const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true; let objectUrl: string | null = null; setLoaded(null); setFailed(false);
    if (owner && safePath) void apiBlob(safePath).then(blob => {
      if (!live) return;
      if (blob.type !== "image/webp") { setFailed(true); return; }
      objectUrl = URL.createObjectURL(blob); setLoaded({ owner, path: safePath, url: objectUrl });
    }).catch(() => { if (live) setFailed(true); });
    return () => { live = false; if (objectUrl) URL.revokeObjectURL(objectUrl); };
  }, [owner, auth.user?.status, auth.user?.role, safePath, attempt]);
  if (unavailable || path && !safePath) return <p className="resolution-image-unavailable">Зображення з попереднього запису недоступне.</p>;
  if (!safePath) return null;
  if (failed) return <div><p>Не вдалося завантажити приватне фото.</p><button className="inline-button" type="button" onClick={() => setAttempt(value => value + 1)}>Спробувати фото ще раз</button></div>;
  return loaded?.owner === owner && loaded.path === safePath ? <img className="resolution-evidence-image" src={loaded.url} alt="Фото, надане як доказ у спорі" /> : <Loading>Завантажуємо приватне фото…</Loading>;
}
