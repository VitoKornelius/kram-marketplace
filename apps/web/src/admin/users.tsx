import { useState } from "react";
import { Link, useLocation, useParams } from "react-router-dom";
import type { AdminUserDetail, AdminUserPage } from "@marketplace/shared";
import { useAuth } from "../auth";
import { Notice } from "../components";
import { AdminAccess, AdminFailure, AdminPage, Filters, ListBoundary, Pagination, ReadState, Snapshot, date, statusLabels, statusOptions, useListNavigation } from "./common";
import { adminListPath, parseAdminFilters, adminFilterSearch, validAdminId, type AdminFilters } from "./filters";
import { adminStore, useAdminRead, useAdminReconcile } from "./hooks";
import { adminLocked, validReason } from "./state";

export function AdminUsersPage() { return <AdminAccess><ListBoundary kind="users">{filters => <Users filters={filters} />}</ListBoundary></AdminAccess>; }
function Users({ filters }: { filters: AdminFilters }) {
  const resource = useAdminRead<AdminUserPage>(adminListPath("users", filters)); const navigation = useListNavigation(filters);
  return <AdminPage title="Користувачі" intro="Контактні дані, стан облікового запису та пов’язані оплачені замовлення."><Filters key={navigation.search} kind="users" filters={filters} fields={[{ key: "search", label: "Ім’я або email" }, { key: "status", label: "Стан", options: statusOptions(["ACTIVE", "BLOCKED"]) }, { key: "userId", label: "Точний ID користувача" }]} />
    <ReadState resource={resource} empty={resource.data?.items.length === 0}>{resource.data && <><Snapshot asOf={resource.data.asOf} /><div className="admin-table-wrap"><table className="admin-table"><thead><tr><th>Користувач</th><th>Email</th><th>Роль / стан</th><th>Магазин</th><th>Створено</th></tr></thead><tbody>{resource.data.items.map(user => <tr key={user.id}><td><Link to={`/admin/users/${user.id}${navigation.search}`}>{user.name}</Link></td><td>{user.email}</td><td>{user.role === "ADMIN" ? "Адміністратор" : "Користувач"}<br />{statusLabels[user.status]}</td><td>{user.store ? <Link to={`/admin/stores/${user.store.id}`}>{user.store.name} · {user.store.status}</Link> : "—"}</td><td>{date(user.createdAt)}</td></tr>)}</tbody></table></div></>}</ReadState>
    {resource.data && <Pagination data={resource.data} onPage={navigation.page} disabled={resource.status === "loading"} />}
  </AdminPage>;
}
export function AdminUserDetailPage() {
  const { userId = "" } = useParams(); const location = useLocation();
  let back = "/admin/users"; try { back += adminFilterSearch(parseAdminFilters("users", location.search)); } catch { /* An invalid return query must never enter a private API request. */ }
  return <AdminAccess>{validAdminId(userId) ? <UserDetail key={userId} id={userId.toLowerCase()} back={back} /> : <AdminPage title="Користувач недоступний"><AdminFailure error={new Error("Некоректний ID користувача.")} /><Link to={back}>До користувачів</Link></AdminPage>}</AdminAccess>;
}
function UserDetail({ id, back }: { id: string; back: string }) {
  const path = `/admin/users/${id}`; const resource = useAdminRead<AdminUserDetail>(path); const state = useAdminReconcile(resource, path); const auth = useAuth(); const user = resource.data;
  return <AdminPage title={user?.name ?? "Користувач"}><Link to={back}>← До списку користувачів</Link><ReadState resource={resource}>{user && <><section className="panel"><h2>Обліковий запис</h2><dl className="admin-details"><dt>ID</dt><dd>{user.id}</dd><dt>Email</dt><dd>{user.email}</dd><dt>Телефон</dt><dd>{user.phone ?? "Не вказано"}</dd><dt>Роль</dt><dd>{user.role === "ADMIN" ? "Адміністратор" : "Користувач"}</dd><dt>Стан</dt><dd>{statusLabels[user.status]}</dd><dt>Версія модерації</dt><dd>{user.version}</dd><dt>Створено</dt><dd>{date(user.createdAt)}</dd>{user.status === "BLOCKED" && <><dt>Блокування</dt><dd>{date(user.blockedAt)} · {user.blockedBy?.name ?? "—"}</dd><dt>Причина</dt><dd className="admin-plain">{user.blockedReason ?? "—"}</dd></>}</dl></section>
    <section className="panel"><h2>Пов’язані записи</h2><ul className="admin-related"><li>Усього замовлень покупця: {user.counts.buyerOrders}. <Link to={`/admin/orders?buyerId=${user.id}`}>Переглянути оплачені</Link></li>{user.store && <><li><Link to={`/admin/stores/${user.store.id}`}>Магазин: {user.store.name} · {user.store.status}</Link></li><li>Усього замовлень магазину: {user.counts.sellerOrders}. <Link to={`/admin/orders?storeId=${user.store.id}`}>Переглянути оплачені</Link></li><li><Link to={`/admin/orders?storeId=${user.store.id}&blockedSeller=true`}>Незавершені зобов’язання заблокованого продавця</Link></li></>}<li><Link to={`/admin/reports?reporterUserId=${user.id}`}>Подані скарги: {user.counts.reports}</Link></li><li>Відгуки користувача: {user.counts.reviews}. <Link to="/admin/reviews">Загальна черга відгуків</Link></li><li>Спори користувача: {user.counts.disputes}. <Link to="/admin/disputes">Загальна черга спорів</Link></li></ul></section>
    <Notice kind="warning">Блокування забороняє нові покупки та роботу з каталогом. Уже оплачені зобов’язання залишаються: користувач може виконувати дозволені дії доставки, скасування, повернення та спору. Автоматичного повернення коштів немає. Розблокування користувача не знімає окрему санкцію магазину.</Notice>
    {user.role === "ADMIN" || user.id === auth.user?.id ? <Notice>Модерація власного облікового запису та інших адміністраторів у цьому розділі недоступна.</Notice> : <UserModeration key={`${user.id}:${user.version}`} user={user} disabled={resource.status !== "ready" || adminLocked(state)} />}
  </>}</ReadState></AdminPage>;
}
function UserModeration({ user, disabled }: { user: AdminUserDetail; disabled: boolean }) {
  const [reason, setReason] = useState(""); const [confirmed, setConfirmed] = useState(false); const [error, setError] = useState<unknown>(null);
  const block = user.status === "ACTIVE";
  return <form className="panel admin-form" onSubmit={event => { event.preventDefault(); if (disabled) return; if (!validReason(reason) || !confirmed) { setError(new Error("Вкажіть причину (1–2000 символів) та підтвердьте рішення.")); return; } setError(null); void adminStore.run({ action: block ? "BLOCK_USER" : "UNBLOCK_USER", targetId: user.id, body: { expectedVersion: user.version, reason: reason.trim() } }); }}>
    <h2>{block ? "Блокування користувача" : "Розблокування користувача"}</h2><p>Рішення застосовується до версії {user.version} та записується до журналу аудиту.</p><label>Обґрунтування<textarea rows={4} required value={reason} disabled={disabled} onChange={event => setReason(event.target.value)} /></label><small>{[...reason.trim()].length} / 2000 символів</small><label className="admin-checkbox"><input type="checkbox" checked={confirmed} disabled={disabled} onChange={event => setConfirmed(event.target.checked)} />Підтверджую {block ? "блокування" : "розблокування"} користувача {user.name} та розумію, що оплачені зобов’язання зберігаються.</label>{!!error && <AdminFailure error={error} />}<button className="button button-primary" disabled={disabled || !confirmed || !validReason(reason)} type="submit">{block ? "Заблокувати користувача" : "Розблокувати користувача"}</button>
  </form>;
}
