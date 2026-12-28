import { notificationCopy } from "./copy";
import { useEffect, useState, type ReactNode } from "react";
import { Link, useNavigate } from "react-router-dom";
import type { NotificationPreferences, UpdateNotificationPreferencesInput } from "@marketplace/shared";
import { useAuth } from "../auth";
import { Loading, Notice } from "../components";
import { notificationStore, useNotificationActor, useNotifications } from "./hooks";
import { safeNotificationUrl, type Filters } from "./state";
import "./notifications.css";

const contextLabels = { ALL: "Усі", BUYER: "Покупки", SELLER: "Магазин", SYSTEM: "Системні", ADMIN: "Адміністрування" };
const dateLabel = (value: string) => new Date(value).toLocaleString("uk-UA");
function NotificationAccess({ admin = false, children }: { admin?: boolean; children: ReactNode }) {
  const auth = useAuth(); const state = useNotifications();
  if (auth.status === "loading") return <Loading />;
  if (auth.status !== "authenticated" || !auth.user) return <main className="notification-page"><h1>Сповіщення</h1><Notice kind="warning">Увійдіть, щоб переглянути власні сповіщення.</Notice><Link to={`/login?returnUrl=${encodeURIComponent(admin ? "/admin/notifications" : "/notifications")}`}>Увійти</Link></main>;
  if (admin && (auth.user.status !== "ACTIVE" || auth.user.role !== "ADMIN")) return <main className="notification-page"><Notice kind="error">Цей розділ доступний активним адміністраторам.</Notice></main>;
  if (state.denied) return <main className="notification-page"><Notice kind="error">Доступ змінився. Оновіть сесію, щоб продовжити.</Notice><Link to="/profile">До профілю</Link></main>;
  return <>{auth.user.status === "BLOCKED" && <Notice kind="warning">Історія сповіщень доступна. Доступ до пов’язаних дій перевіряється окремо.</Notice>}{children}</>;
}
export function NotificationCenterPage({ admin = false }: { admin?: boolean }) {
  const actor = useNotificationActor();
  return <NotificationAccess admin={admin}><NotificationList key={`${actor}:${admin}`} admin={admin} /></NotificationAccess>;
}
export function NotificationList({ admin }: { admin: boolean }) {
  const state = useNotifications(); const surface = admin ? state.admin : state.general; const navigate = useNavigate();
  const filters = surface.filters;
  const actor = useNotificationActor();
  useEffect(() => notificationStore.watch(admin), [admin]);
  useEffect(() => { void notificationStore.refresh(admin, true); }, [actor, admin]);
  const change = (patch: Partial<Filters>) => { notificationStore.setFilters({ ...filters, page: 1, ...patch }, admin); void notificationStore.refresh(admin, true); };
  const data = surface.data; const locked = surface.busy || surface.pendingAll;
  const unread = surface.unread ? (admin || filters.context === "ALL" ? surface.unread.total : surface.unread.contexts[filters.context]) : null;
  return <main className="notification-page"><header><Link to={admin ? "/admin" : "/profile"}>← {admin ? "Адміністрування" : "Мій кабінет"}</Link><p className="kicker">СПОВІЩЕННЯ</p><h1>{admin ? "Сповіщення адміністратора" : "Центр сповіщень"}</h1><p>Важливі зміни замовлень, звернень і стану облікового запису. Прочитані сповіщення залишаються в історії.</p>{admin ? <Link to="/notifications">Особисті сповіщення</Link> : <Link to="/account/notification-settings">Налаштування сповіщень</Link>}</header>
    {!admin && <nav className="notification-tabs" aria-label="Контекст сповіщень">{(["ALL", "BUYER", "SELLER", "SYSTEM"] as const).map(context => <button key={context} type="button" className="button button-secondary" aria-pressed={filters.context === context} disabled={locked} onClick={() => change({ context })}>{contextLabels[context]}</button>)}</nav>}
    <div className="notification-controls"><label>Показати<select value={filters.unreadOnly ? "unread" : "all"} disabled={locked} onChange={event => change({ unreadOnly: event.target.value === "unread" })}><option value="all">Усю історію</option><option value="unread">Лише непрочитані</option></select></label><label>На сторінці<select value={filters.pageSize} disabled={locked} onChange={event => change({ pageSize: Number(event.target.value) })}>{[10, 20, 50].map(size => <option key={size} value={size}>{size}</option>)}</select></label><button type="button" className="button button-secondary" disabled={surface.busy || surface.status === "loading"} onClick={() => { void notificationStore.refresh(admin, true); }}>Оновити</button><button type="button" className="button button-primary" disabled={surface.busy || (!!surface.notice && !data) || (!surface.pendingAll && unread === 0)} onClick={() => { void notificationStore.readAll(admin); }}>{surface.pendingAll ? "Повторити попередню дію" : "Позначити всі прочитаними"}</button></div>
    <p className="notification-muted">Непрочитаних у цьому розділі: {unread ?? "уточнюємо"}. Дія «усі прочитані» охоплює всі сторінки вибраного контексту.</p>
    {surface.pendingAll && <Notice kind="warning">Результат попередньої дії ще уточнюється. Повтор використовує ту саму команду та її початковий контекст; нові події не будуть поглинуті повтором.</Notice>}
    {surface.notice && <Notice>{surface.notice}</Notice>}
    {surface.error && <Notice kind="error">{surface.error} Спробуйте повторити дію.</Notice>}
    {surface.status === "loading" && <Loading>Оновлюємо сповіщення…</Loading>}
    {data && <><p className="notification-muted">Усього: {data.total} · Стан на {dateLabel(data.asOf)}</p><div className="notification-list">{data.items.length ? data.items.map(item => { const href = safeNotificationUrl(item.actionUrl); return <article key={item.id} className={`panel notification-card${item.readAt ? "" : " notification-unread"}`}><div className="notification-meta"><span>{contextLabels[item.context]}</span><span>{item.readAt ? "Прочитано" : "Нове"}</span><time dateTime={item.createdAt}>{dateLabel(item.createdAt)}</time></div><h2>{notificationCopy(item.title)}</h2><p className="notification-body">{notificationCopy(item.body)}</p><div className="notification-actions">{!item.readAt && <button type="button" className="button button-secondary" disabled={locked} onClick={() => { void notificationStore.read(item.id, admin); }}>Позначити прочитаним</button>}{href ? <button type="button" className="button button-secondary" disabled={locked} onClick={() => { void notificationStore.read(item.id, admin).then(ok => { if (ok) navigate(href); }); }}>Відкрити</button> : <span className="notification-muted">Перехід для цього сповіщення недоступний.</span>}</div></article>; }) : <section className="panel"><h2>Сповіщень за цими умовами немає</h2><p>Нові події з’являться тут автоматично. Спробуйте інший контекст або всю історію.</p></section>}</div><nav className="notification-pagination" aria-label="Сторінки сповіщень"><button type="button" className="button button-secondary" disabled={locked || surface.status === "loading" || filters.page <= 1} onClick={() => change({ page: filters.page - 1 })}>Попередня</button><span>Сторінка {data.page} з {Math.max(1, Math.ceil(data.total / data.pageSize))}</span><button type="button" className="button button-secondary" disabled={locked || surface.status === "loading" || data.page * data.pageSize >= data.total} onClick={() => change({ page: filters.page + 1 })}>Наступна</button></nav></>}
  </main>;
}
const preferenceLabels = {
  emailOrderUpdates: "Замовлення та оплата", emailDisputeReturnUpdates: "Спори та повернення", emailStoreModeration: "Модерація магазину", emailReviewUpdates: "Відгуки та відповіді", emailLowStock: "Низький або нульовий залишок", marketingEmail: "Маркетингові листи",
};
export function NotificationPreferencesPage() {
  const actor = useNotificationActor();
  return <NotificationAccess><PreferencesContent key={actor} /></NotificationAccess>;
}
function PreferencesContent() {
  const state = useNotifications(); const preferences = state.preferences; const actor = useNotificationActor();
  useEffect(() => { void notificationStore.loadPreferences(); }, [actor]);
  return <main className="notification-page">
    <Link to="/notifications">← Центр сповіщень</Link><h1>Налаштування сповіщень</h1>
    <section className="panel"><h2>Сповіщення на платформі завжди увімкнені</h2><p>Важливі події зберігаються у центрі сповіщень незалежно від вибраних налаштувань email.</p></section>
    <Notice>Доставка email ще не увімкнена. Тут ви зберігаєте налаштування для майбутньої доставки; зараз листи за ними не надсилаються.</Notice>
    {preferences.notice && <Notice>{preferences.notice}</Notice>}
    {preferences.error && <Notice kind="error">{preferences.error}</Notice>}
    {preferences.saved && <p role="status">Налаштування збережено для майбутньої email-доставки.</p>}
    {preferences.status === "loading" && <Loading>Завантажуємо налаштування…</Loading>}
    {preferences.pending && <Notice kind="warning">Потрібно уточнити результат попереднього збереження. Повтор надішле ті самі налаштування з тим самим ключем.</Notice>}
    {preferences.data ? <NotificationPreferencesForm key={preferences.data.version} data={preferences.data} busy={preferences.busy} pending={preferences.pending} /> : <div className="notification-actions"><button type="button" className="button button-secondary" disabled={preferences.status === "loading" || preferences.busy} onClick={() => { void notificationStore.loadPreferences(); }}>Повторити завантаження</button>{preferences.pending && <button type="button" className="button button-primary" disabled={preferences.busy} onClick={() => { void notificationStore.savePreferences(); }}>Повторити попереднє збереження</button>}</div>}
  </main>;
}
export function NotificationPreferencesForm({ data, busy, pending }: { data: NotificationPreferences; busy: boolean; pending: boolean }) {
  const [draft, setDraft] = useState<UpdateNotificationPreferencesInput>(() => ({ expectedVersion: data.version, ...Object.fromEntries(Object.keys(preferenceLabels).map(key => [key, data[key as keyof typeof preferenceLabels]])) } as UpdateNotificationPreferencesInput));
  return <form className="panel notification-preferences" onSubmit={event => { event.preventDefault(); void notificationStore.savePreferences(draft); }}><h2>Майбутні email-сповіщення</h2><fieldset disabled={busy || pending}><legend>Теми листів</legend>{(Object.keys(preferenceLabels) as (keyof typeof preferenceLabels)[]).map(key => <label key={key}><input type="checkbox" checked={draft[key]} onChange={event => setDraft(previous => ({ ...previous, [key]: event.target.checked }))} /><span>{preferenceLabels[key]}</span></label>)}</fieldset><button type="submit" className="button button-primary" disabled={busy}>{busy ? "Зберігаємо…" : pending ? "Повторити попереднє збереження" : "Зберегти налаштування"}</button></form>;
}
