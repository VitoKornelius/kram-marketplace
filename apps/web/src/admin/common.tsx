import { useState, type ReactNode } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { ApiError, errorMessage, refreshSession, useAuth } from "../auth";
import { Loading, Notice } from "../components";
import { adminStore, useAdminState } from "./hooks";
import { adminCommandHref } from "./state";
import { adminFilterSearch, parseAdminFilters, type AdminFilters, type AdminListKind } from "./filters";

export const date = (value: string | null) => value ? new Date(value).toLocaleString("uk-UA", { dateStyle: "medium", timeStyle: "short" }) : "—";
export function AdminAccess({ children }: { children: ReactNode }) {
  const auth = useAuth(); const location = useLocation();
  if (auth.status === "loading") return <Loading />;
  if (auth.status !== "authenticated" || !auth.user) return <main className="admin-page"><Notice kind="warning">Увійдіть до облікового запису адміністратора.</Notice><Link to={`/login?returnUrl=${encodeURIComponent(location.pathname + location.search)}`}>Увійти</Link></main>;
  if (auth.user.role !== "ADMIN" || auth.user.status !== "ACTIVE") return <main className="admin-page"><Notice kind="error">Цей розділ доступний лише активним адміністраторам.</Notice></main>;
  return <div key={`${auth.user.id}:${auth.user.role}:${auth.user.status}`}>{children}</div>;
}
export function AdminPage({ title, children, intro }: { title: string; children: ReactNode; intro?: string }) {
  return <main className="admin-page"><header><p className="kicker">АДМІНІСТРУВАННЯ</p><h1>{title}</h1>{intro && <p>{intro}</p>}</header>{children}</main>;
}
export function AdminFailure({ error }: { error: unknown }) {
  const message = error instanceof ApiError ? error.status === 403 ? "Доступ заборонено. Дані приховано; перевірте поточну сесію адміністратора." : error.status === 404 ? "Запис не знайдено або він недоступний." : error.status === 409 ? "Стан або версія змінилися. Потрібно перечитати запис та підтвердити нову дію." : errorMessage(error) : error instanceof Error ? error.message : errorMessage(error);
  return <Notice kind="error">{message}</Notice>;
}
export function AdminFeedback() {
  const state = useAdminState();
  if (!state.command || state.phase === "idle") return null;
  return <div className="admin-feedback">{state.phase === "error" ? <AdminFailure error={state.error} /> : <Notice kind={state.phase === "confirmed" ? "success" : "warning"}>
    {state.phase === "pending" ? <p>Зберігаємо підтверджену дію…</p> : state.phase === "confirmed" ? <p>{state.result && "changed" in state.result && !state.result.changed ? "Значення вже було таким самим. Зміни та новий запис аудиту не створено." : "Дію підтверджено."} Перечитуємо поточний стан перед наступною дією.</p> : <><p>Результат дії невідомий. Початкові дані та ключ збережено в цій вкладці для вашого облікового запису. Нові дії призупинено.</p><button type="button" className="button button-secondary" disabled={state.denied || !state.active || !state.admin} onClick={() => { void adminStore.retry(); }}>Уточнити результат початкової дії</button><p>Не закривайте вкладку до уточнення результату.</p></>}
  </Notice>}{state.denied && <button type="button" className="button button-secondary" onClick={() => { void refreshSession().catch(() => undefined); }}>Перевірити сесію</button>}<Link to={adminCommandHref(state.command)}>Відкрити запис цієї дії</Link></div>;
}
export function ReadState({ resource, children, empty }: { resource: { status: string; error: unknown; data: unknown; refresh: (fresh?: boolean) => Promise<void> }; children: ReactNode; empty?: boolean }) {
  // Keep mounted forms during a background read. Callers disable writes while
  // loading; a denied/failed read or new actor still removes the private data.
  const visible = (resource.status === "ready" || resource.status === "loading") && !!resource.data && !resource.error;
  return <>{!!resource.error && <AdminFailure error={resource.error} />}{resource.status === "loading" && <Loading>Завантажуємо адміністративні дані…</Loading>}<button type="button" className="button button-secondary" disabled={resource.status === "loading"} onClick={() => { void resource.refresh(true); }}>Оновити дані</button>{visible && (empty ? <section className="panel"><h2>Записів за цими умовами немає</h2><p>Змініть фільтри або поверніться до всіх записів.</p></section> : children)}</>;
}
export function Snapshot({ asOf }: { asOf: string }) { return <p className="admin-muted">Дані станом на <time dateTime={asOf}>{date(asOf)}</time></p>; }
export function Pagination({ data, onPage, disabled = false }: { data: { page: number; pageSize: number; total: number }; onPage: (page: number) => void; disabled?: boolean }) {
  const pages = Math.max(1, Math.ceil(data.total / data.pageSize));
  return <nav className="admin-pagination" aria-label="Сторінки списку"><button className="button button-secondary" disabled={disabled || data.page <= 1} onClick={() => onPage(Math.min(data.page - 1, pages))}>Попередня</button><span>Сторінка {data.page} / {pages} · Записів {data.total}</span><button className="button button-secondary" disabled={disabled || data.page >= pages || data.page >= 100000} onClick={() => onPage(data.page + 1)}>Наступна</button></nav>;
}
export function ListBoundary({ kind, children }: { kind: AdminListKind; children: (filters: AdminFilters) => ReactNode }) {
  const location = useLocation(); let filters: AdminFilters;
  try { filters = parseAdminFilters(kind, location.search); } catch (error) { return <AdminPage title="Перевірте параметри списку"><AdminFailure error={error} /><Link to={location.pathname}>Скинути фільтри</Link></AdminPage>; }
  return <>{children(filters)}</>;
}
export function useListNavigation(filters: AdminFilters) {
  const location = useLocation(); const navigate = useNavigate();
  return { search: adminFilterSearch(filters), page: (page: number) => navigate(`${location.pathname}${adminFilterSearch({ ...filters, page })}`), apply: (values: Record<string, string>) => navigate(`${location.pathname}${adminFilterSearch({ ...filters, values, page: 1 })}`) };
}
export type FilterField = { key: string; label: string; options?: { value: string; label: string }[]; placeholder?: string };
export function Filters({ kind, filters, fields }: { kind: AdminListKind; filters: AdminFilters; fields: FilterField[] }) {
  const navigation = useListNavigation(filters); const [values, setValues] = useState(filters.values); const [error, setError] = useState<unknown>(null);
  return <form className="admin-filters" onSubmit={event => { event.preventDefault(); try { const parsed = parseAdminFilters(kind, adminFilterSearch({ ...filters, values, page: 1 })); setError(null); navigation.apply(parsed.values); } catch (failure) { setError(failure); } }}>
    {fields.map(field => <label key={field.key}>{field.label}{field.options ? <select value={values[field.key] ?? ""} onChange={event => setValues({ ...values, [field.key]: event.target.value })}><option value="">Усі</option>{field.options.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}</select> : <input value={values[field.key] ?? ""} placeholder={field.placeholder} onChange={event => setValues({ ...values, [field.key]: event.target.value })} />}</label>)}
    <button className="button button-primary" type="submit">Застосувати</button><button className="button button-secondary" type="button" onClick={() => { setValues({}); setError(null); navigation.apply({}); }}>Скинути</button>{!!error && <AdminFailure error={error} />}
  </form>;
}
export function StoreFlags({ store }: { store: { status: string; ownerBlocked: boolean } }) { return <>{store.status === "BLOCKED" && <span className="admin-badge warning">Магазин заблоковано</span>}{store.ownerBlocked && <span className="admin-badge warning">Власника заблоковано</span>}</>; }
export const statusLabels: Record<string, string> = { ACTIVE: "Активний", BLOCKED: "Заблокований", PENDING: "Очікує оплати", PROCESSING: "В обробці", PAID: "Оплачено", PARTIALLY_REFUNDED: "Частково повернено", REFUNDED: "Повернено", FAILED: "Помилка оплати", CANCELLED: "Скасовано", CONFIRMED: "Підтверджено", SHIPPED: "Відправлено", COMPLETED: "Завершено", DISPUTED: "Спір", HELD: "Утримано", RELEASED: "Розблоковано", PAID_OUT: "Історичний PAID_OUT" };
export const statusOptions = (statuses: string[]) => statuses.map(value => ({ value, label: statusLabels[value] ?? value }));
