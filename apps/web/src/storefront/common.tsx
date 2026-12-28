import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { errorMessage, useAuth } from "../auth";
import { Notice } from "../components";
import { getSellerStore, type StoreDto } from "../store-client";
import { useProductResource, type ProductAction } from "../products/shared";
import "./storefront.css";
export function SellerFrame({ title, children }: { title: string; children: ReactNode }) {
  return <main className="sf-admin"><Link className="text-link" to="/seller">← Мій магазин</Link><header className="sf-admin-heading"><p className="kicker">КРАМ / ВІТРИНА МАГАЗИНУ</p><h1>{title}</h1><nav aria-label="Керування вітриною"><Link to="/seller/store/settings">Налаштування магазину</Link><Link to="/seller/collections">Колекції</Link><Link to="/seller/store/design">Конструктор</Link><Link to="/seller/store/preview">Збережений перегляд</Link></nav></header>{children}</main>;
}
export function SellerStoreGate({ children }: { children: (store: StoreDto, actorId: string) => ReactNode }) {
  const auth = useAuth(); const actor = auth.user?.id ?? "";
  const resource = useProductResource(useCallback(() => getSellerStore(), [actor]));
  if (resource.error) return <Notice kind="error">{errorMessage(resource.error)} <button className="button button-secondary" onClick={() => { void resource.reload().catch(() => undefined); }}>Повторити</button></Notice>;
  if (resource.pending || !resource.data) return <p role="status">Завантажуємо магазин…</p>;
  if (!actor || auth.user?.status !== "ACTIVE" || resource.data.store?.ownerId !== actor || resource.data.store?.status !== "ACTIVE") return <Notice kind="warning">Керування вітриною доступне власнику активного магазину.</Notice>;
  return <>{children(resource.data.store, actor)}</>;
}
export function ActionFeedback({ action, refresh }: { action: ProductAction; refresh?: () => unknown }) {
  const { state, operation } = action;
  if (state.phase === "idle") return null;
  return <Notice kind={state.phase === "error" || state.phase === "conflict" ? "error" : "warning"}>
    {state.phase === "pending" ? <p role="status">{state.label}…</p> : state.phase === "uncertain" ? <><p>Результат «{state.label}» ще не підтверджено. Початкові дані, файл і ключ збережено для повторення. Інші зміни призупинено.</p><button className="button button-primary" type="button" onClick={() => { void operation.retry().catch(() => undefined); }}>Повторити початковий запит</button><p>Повернення до цієї сторінки в поточній вкладці зберігає запит. Не закривайте вкладку до підтвердження.</p></> : state.phase === "confirmed" ? <p role="status">Дію підтверджено.</p> : <p>{errorMessage(state.error)}</p>}
    {state.phase === "uncertain" && !!state.error && <p>{errorMessage(state.error)}</p>}
    {state.phase === "conflict" && <p>Серверна версія змінилася. Локальні правки збережено. Завантажте актуальну версію та порівняйте зміни перед повторним збереженням.</p>}
    {!!state.error && typeof state.error === "object" && "details" in state.error && Array.isArray(state.error.details) && <ul>{state.error.details.map((detail: { field: string; message: string }, i: number) => <li key={i}>{detail.field}: {detail.message}</li>)}</ul>}
    {refresh && state.phase !== "pending" && <button className="button button-secondary" type="button" onClick={() => { void refresh(); }}>Прочитати актуальну версію</button>}
  </Notice>;
}
/** Module memory survives SPA navigation, is isolated by actor + Store + resource. */
const editorMemory = new Map<string, unknown>();
export function useRetainedEditor<T>(key: string, initial: T) {
  const [value, setValue] = useState<T>(() => editorMemory.has(key) ? editorMemory.get(key) as T : initial);
  const current = useRef(value); current.current = value;
  const set = useCallback((next: T | ((previous: T) => T)) => {
    setValue(previous => { const result = typeof next === "function" ? (next as (previous: T) => T)(previous) : next; editorMemory.set(key, result); current.current = result; return result; });
  }, [key]);
  useEffect(() => { editorMemory.set(key, current.current); }, [key]);
  return [value, set] as const;
}





