import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { ApiError, apiBlob, errorMessage } from "../auth";
import { Loading, Notice } from "../components";
import { getProductOperation, type ProductRequest } from "./client";
import type { Pagination, ProductStatus } from "./types";

export const statusLabels: Record<ProductStatus, string> = { DRAFT: "Чернетка", ACTIVE: "Опубліковано", ARCHIVED: "В архіві", BLOCKED: "Заблоковано" };
export const dateLabel = (value: string) => new Date(value).toLocaleString("uk-UA", { dateStyle: "medium", timeStyle: "short" });
export function ProductPage({ title, description, children, back = "/seller", backLabel = "До магазину" }: { title: string; description?: string; children: ReactNode; back?: string; backLabel?: string }) {
  return <main className="product-page"><Link className="text-link product-back" to={back}>← {backLabel}</Link><header className="product-page-heading"><span className="kicker">КРАМ / ТОВАРИ</span><h1>{title}</h1>{description && <p>{description}</p>}</header>{children}</main>;
}
export function ProductStatusBadge({ status }: { status: ProductStatus }) { return <span className={`product-status product-status-${status.toLowerCase()}`}>{statusLabels[status]}</span>; }
export function useProductResource<T>(loader: () => Promise<T>) {
  const [data, setData] = useState<T | null>(null); const [error, setError] = useState<unknown>(null); const [pending, setPending] = useState(true); const sequence = useRef(0);
  const reload = useCallback(async () => {
    const request = ++sequence.current; setPending(true); setError(null);
    try { const value = await loader(); if (request !== sequence.current) throw new ApiError(409, "STALE_RESPONSE", "Завантаження замінено новішим запитом."); setData(value); return value; }
    catch (failure) { if (request === sequence.current) setError(failure); throw failure; }
    finally { if (request === sequence.current) setPending(false); }
  }, [loader]);
  useEffect(() => { setData(null); void reload().catch(() => undefined); return () => { sequence.current += 1; }; }, [reload]);
  return { data, error, pending, reload };
}
export function ProductResourceState({ pending, error, reload }: { pending: boolean; error: unknown; reload: () => unknown }) {
  return error ? <Notice kind="error"><p>{errorMessage(error)}</p><button className="button button-secondary" onClick={() => { void reload(); }}>Спробувати ще раз</button></Notice> : pending ? <Loading>Завантажуємо товари…</Loading> : null;
}
export function useProductAction(scope: string) {
  const operation = getProductOperation(scope);
  const state = useSyncExternalStore(operation.subscribe, operation.snapshot);
  const locked = ["pending", "uncertain", "confirmed", "conflict"].includes(state.phase);
  return { state, locked, operation, run: (request: ProductRequest) => { void operation.run(request).catch(() => undefined); } };
}
export type ProductAction = ReturnType<typeof useProductAction>;
export function OperationNotice({ action, reload, reloadError }: { action: ProductAction; reload: () => unknown; reloadError?: unknown }) {
  const { state } = action;
  if (state.phase === "idle") return null;
  return <Notice kind={state.phase === "error" || state.phase === "conflict" ? "error" : "warning"}>
    {state.phase === "pending" ? <p>Виконуємо: {state.label}…</p> : state.phase === "uncertain" ? <><p>Сервіс ще не підтвердив результат дії «{state.label}». Збережено початковий запит. Інші зміни тимчасово призупинено.</p><button className="button button-primary" onClick={() => { void action.operation.retry().catch(() => undefined); }}>Повторити початкову дію</button><p className="form-note">Повторення використовує ті самі дані й файл. Оновлення показує поточний стан, але не скасовує непідтверджений запит.</p></> : state.phase === "confirmed" ? <p>Дію підтверджено. Оновлюємо актуальний стан перед наступними змінами.</p> : <p>{errorMessage(state.error)}</p>}
    {state.error instanceof ApiError && state.error.details.length > 0 && <ul>{state.error.details.map((item, index) => <li key={`${item.field}-${index}`}>{item.message}</li>)}</ul>}
    {state.phase === "uncertain" && !!state.error && <p>{errorMessage(state.error)}</p>}
    {state.phase === "conflict" && <p>Дані змінилися. Оновіть сторінку товару та перевірте їх перед новою дією.</p>}
    {state.phase !== "pending" && <button className="button button-secondary" onClick={() => { void reload(); }}>Оновити дані</button>}
    {!!reloadError && <p>{errorMessage(reloadError)}</p>}
  </Notice>;
}
export function PrivateImage({ path, alt, className = "" }: { path: string | null; alt: string; className?: string }) {
  const [url, setUrl] = useState<string | null>(null); const [failed, setFailed] = useState(false);
  useEffect(() => {
    let active = true; let objectUrl: string | null = null; setUrl(null); setFailed(false);
    if (!path) { setFailed(true); return; }
    apiBlob(path).then(blob => { if (active) { objectUrl = URL.createObjectURL(blob); setUrl(objectUrl); } }).catch(() => { if (active) setFailed(true); });
    return () => { active = false; if (objectUrl) URL.revokeObjectURL(objectUrl); };
  }, [path]);
  return url ? <img src={url} alt={alt} className={className} /> : <div className={`product-image-placeholder ${className}`} role="img" aria-label={alt}>{failed ? "Фото недоступне" : "Завантажуємо фото…"}</div>;
}
export function PaginationControls({ pagination, onChange, disabled }: { pagination: Pagination; onChange: (page: number) => void; disabled?: boolean }) {
  return <nav className="product-pagination" aria-label="Сторінки результатів"><span>{pagination.total} записів · Сторінка {pagination.page} з {Math.max(1, pagination.totalPages)}</span><div><button className="button button-secondary" disabled={disabled || pagination.page <= 1} onClick={() => onChange(pagination.page - 1)}>Попередня</button><button className="button button-secondary" disabled={disabled || pagination.page >= pagination.totalPages} onClick={() => onChange(pagination.page + 1)}>Наступна</button></div></nav>;
}
