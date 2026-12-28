import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Link, Navigate, useLocation, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { ArrowLeft, ArrowRight, Check, ClipboardList, Clock3, RefreshCw, ShieldCheck, Store, UserRound } from "lucide-react";
import { ApiError, errorMessage, loadProfile, useAuth, type User } from "./auth";
import { Field, Loading, Notice } from "./components";
import { PublicCategorySelector } from "./category-pages";
import {
  createStore, createStoreAttempt, getSellerStore, getStoreDetail, getStores, updateStore, validateStore,
  type ModerationAction, type StoreDto, type StoreHistory, type StoreInput, type StoreOwner, type StoreStatus,
} from "./store-client";

const statusLabels: Record<StoreStatus, string> = { DRAFT: "Чернетка", PENDING_REVIEW: "На розгляді", REJECTED: "Потребує змін", ACTIVE: "Активний", BLOCKED: "Заблоковано" };
const dateFormatter = new Intl.DateTimeFormat("uk-UA", { dateStyle: "medium", timeStyle: "short" });
const formatDate = (value: string) => dateFormatter.format(new Date(value));
const storeRoute = (store: StoreDto | null) => !store || store.status === "DRAFT" ? "/seller/onboarding" : store.status === "REJECTED" ? "/seller/application/edit" : store.status === "ACTIVE" ? "/seller/dashboard" : "/seller/application";

function useResource<T>(load: () => Promise<T>, scope: string) {
  const sequence = useRef(0);
  const [result, setResult] = useState<{ scope: string; data: T | null; loading: boolean; error: string | null }>({ scope, data: null, loading: true, error: null });
  const reload = useCallback(async () => {
    const request = ++sequence.current;
    setResult({ scope, data: null, loading: true, error: null });
    try {
      const data = await load();
      if (sequence.current === request) setResult({ scope, data, loading: false, error: null });
      return sequence.current === request ? data : undefined;
    } catch (error) {
      if (sequence.current === request) setResult({ scope, data: null, loading: false, error: errorMessage(error) });
      return undefined;
    }
  }, [load, scope]);
  useEffect(() => { void reload(); return () => { sequence.current += 1; }; }, [reload]);
  return { ...(result.scope === scope ? result : { data: null, loading: true, error: null }), reload };
}

function useStoreAction() {
  const inFlight = useRef(false);
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<unknown>(null);
  const error = failure instanceof ApiError ? failure : null;
  const conflict = !!error && ["VERSION_CONFLICT", "STATUS_CONFLICT", "STORE_ALREADY_EXISTS", "OWNER_BLOCKED"].includes(error.code);
  const uncertain = !!error && (error.status === 0 || error.status >= 500 || error.code === "IDEMPOTENCY_IN_PROGRESS");
  const fields = error ? Object.fromEntries(error.details.map(detail => [detail.field, detail.message])) : {};
  const run = async (action: () => Promise<void>) => {
    if (inFlight.current || conflict) return;
    inFlight.current = true; setPending(true); setFailure(null);
    try { await action(); }
    catch (caught) {
      setFailure(caught);
      if (caught instanceof ApiError && caught.code === "ACCOUNT_BLOCKED") await loadProfile().catch(() => undefined);
    } finally { inFlight.current = false; setPending(false); }
  };
  return { pending, failure, fields, conflict, uncertain, run, clear: () => setFailure(null) };
}

function Failure({ action, reload }: { action: ReturnType<typeof useStoreAction>; reload: () => void }) {
  if (!action.failure) return null;
  return <Notice kind={action.uncertain ? "warning" : "error"}>
    {action.conflict ? <><strong>Потрібно оновити дані.</strong><p>{errorMessage(action.failure)}</p><p>Перевірте актуальний стан перед наступною дією.</p><button className="inline-button" type="button" onClick={reload}>Оновити дані</button></> : <>{errorMessage(action.failure)}{action.uncertain && <><p>Результат запиту ще не підтверджено. Повторіть ту саму дію з незміненими даними або перевірте актуальний стан.</p><button className="inline-button" type="button" onClick={reload}>Перевірити актуальний стан</button></>}</>}
  </Notice>;
}

function ResourceState({ loading, error, reload }: { loading: boolean; error: string | null; reload: () => void }) {
  return loading ? <Loading>Завантажуємо дані магазину…</Loading> : error ? <Notice kind="error">{error}<p><button className="inline-button" onClick={reload}>Спробувати ще раз</button></p></Notice> : null;
}

function StorePage({ title, description, children, status, admin = false }: { title: string; description: string; children: ReactNode; status?: StoreStatus; admin?: boolean }) {
  return <main className="store-page">
    <Link className="back-link" to={admin ? "/admin/stores" : "/profile"}><ArrowLeft size={16} aria-hidden="true" />{admin ? "До списку магазинів" : "До профілю"}</Link>
    <div className="eyebrow"><span />{admin ? "АДМІНІСТРУВАННЯ" : "ПРОСТІР ПРОДАВЦЯ"}</div>
    <div className="page-heading"><div><h1>{title}</h1><p>{description}</p></div>{status && <StatusBadge status={status} />}</div>
    <nav className="store-toolbar" aria-label={admin ? "Розділи адміністратора" : "Замовлення магазину"}><Link className="button button-secondary" to={admin ? "/admin/orders/shipped-attention" : "/seller/orders"}>{admin ? "Відправлення, що потребують уваги" : "Виконати оплачені замовлення"}</Link><Link className="button button-secondary" to={admin ? "/admin/reviews" : "/seller/reviews"}>Відгуки й відповіді</Link></nav>
    {children}
  </main>;
}

function StatusBadge({ status }: { status: StoreStatus }) { return <span className={`store-status store-status-${status.toLowerCase()}`}>{statusLabels[status]}</span>; }

function RestrictedNotice({ user }: { user: User }) {
  return <Notice kind="warning"><strong>Обліковий запис має обмежений доступ.</strong><p>{user.blockedReason || "Обліковий запис заблоковано."}</p><p>Ви можете переглянути стан магазину та історію рішень і виконати власні вже оплачені замовлення. Створення, редагування й подання заявки зараз недоступні.</p></Notice>;
}

function History({ items }: { items: StoreHistory[] }) {
  const ordered = [...items].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  return <section className="panel store-history"><div className="panel-heading"><Clock3 size={20} aria-hidden="true" /><h2>Історія заявки</h2></div>
    {ordered.length ? <ol className="history-list">{ordered.map(item => <li key={item.id}><span className="history-dot" aria-hidden="true" /><div><div className="history-transition">{item.fromStatus ? `${statusLabels[item.fromStatus]} → ${statusLabels[item.toStatus]}` : "Створено чернетку"}</div><p className="history-meta">{item.actorType === "ADMIN" ? "Адміністратор" : "Власник магазину"} · <time dateTime={item.createdAt}>{formatDate(item.createdAt)}</time></p>{item.reason && <p className="history-reason">{item.reason}</p>}</div></li>)}</ol> : <p className="empty-note">Історія ще порожня.</p>}
  </section>;
}

function StoreSummary({ store, heading = "Дані магазину" }: { store: StoreDto; heading?: string }) {
  return <section className="panel"><div className="panel-heading"><Store size={20} aria-hidden="true" /><h2>{heading}</h2></div>
    <dl className="profile-details store-details"><div><dt>Назва</dt><dd>{store.name}</dd></div><div><dt>Адреса магазину</dt><dd className="store-address">/store/{store.slug}</dd></div><div><dt>Короткий опис</dt><dd>{store.shortDescription}</dd></div>{store.description && <div><dt>Про магазин</dt><dd className="preserve-lines">{store.description}</dd></div>}</dl>
    <p className="panel-footnote">Версія заявки: {store.version} · Оновлено <time dateTime={store.updatedAt}>{formatDate(store.updatedAt)}</time></p>
  </section>;
}

function OwnerDetails({ owner }: { owner: StoreOwner }) {
  return <section className="panel"><div className="panel-heading"><UserRound size={20} aria-hidden="true" /><h2>Контактні дані власника</h2></div><dl className="profile-details"><div><dt>Ім’я та прізвище</dt><dd>{owner.firstName} {owner.lastName}</dd></div><div><dt>Email</dt><dd>{owner.email}</dd></div><div><dt>Телефон</dt><dd>{owner.phone || "Не вказано в профілі"}</dd></div><div><dt>Обліковий запис</dt><dd>{owner.status === "ACTIVE" ? "Активний" : "Заблокований"}</dd></div></dl></section>;
}

function Application({ store, history, user, reload }: { store: StoreDto; history: StoreHistory[]; user: User; reload: () => void }) {
  const descriptions: Record<StoreStatus, string> = {
    DRAFT: "Чернетка збережена. Ви можете доповнити її та подати на розгляд.",
    PENDING_REVIEW: "Заявку отримано. Адміністратор перевірить дані магазину, а рішення з’явиться тут.",
    REJECTED: "Перегляньте зауваження адміністратора, виправте дані та подайте заявку повторно.",
    ACTIVE: "Магазин активний. Поточні дані та історія рішень доступні нижче.",
    BLOCKED: "Діяльність магазину призупинено. Причина та попередні рішення збережені нижче.",
  };
  return <StorePage title="Ваша заявка" description={descriptions[store.status]} status={store.status}>
    {user.status === "BLOCKED" && <RestrictedNotice user={user} />}
    {store.moderationReason && <Notice kind={store.status === "BLOCKED" || store.status === "REJECTED" ? "warning" : "info"}><strong>Рішення адміністратора</strong><p className="preserve-lines">{store.moderationReason}</p></Notice>}
    <div className="store-toolbar">{user.status === "ACTIVE" && (store.status === "DRAFT" || store.status === "REJECTED") && <Link className="button button-primary" to={storeRoute(store)}>{store.status === "REJECTED" ? "Виправити заявку" : "Продовжити чернетку"}<ArrowRight size={17} aria-hidden="true" /></Link>}<Link className="button button-primary" to="/seller/dashboard">До кабінету магазину <ArrowRight size={17} aria-hidden="true" /></Link><button className="button button-secondary" onClick={reload}><RefreshCw size={16} aria-hidden="true" />Оновити стан</button></div>
    {(store.status === "ACTIVE" || store.status === "BLOCKED") && <div className="store-toolbar"><Link className="button button-secondary" to="/seller/products">Переглянути товари та залишки</Link>{store.status === "ACTIVE" && user.status === "ACTIVE" && <Link className="button button-secondary" to="/seller/store/settings">Налаштування магазину</Link>}</div>}
    <div className="store-grid"><StoreSummary store={store} /><History items={history} /></div>
  </StorePage>;
}

function TextArea({ id, label, value, onChange, maxLength, hint, error, disabled, required }: { id: string; label: string; value: string; onChange: (value: string) => void; maxLength: number; hint?: string; error?: string; disabled?: boolean; required?: boolean }) {
  const descriptions = [hint ? `${id}-hint` : null, error ? `${id}-error` : null].filter(Boolean).join(" ") || undefined;
  return <div className="field"><label htmlFor={id}>{label}</label><textarea id={id} value={value} onChange={event => onChange(event.target.value)} maxLength={maxLength} disabled={disabled} required={required} aria-invalid={!!error || undefined} aria-describedby={descriptions} rows={id === "store-description" ? 6 : 3} />{hint && <small id={`${id}-hint`} className="field-hint">{hint}</small>}{error && <small id={`${id}-error`} className="field-error">{error}</small>}</div>;
}

function StoreForm({ store, user, history, reload }: { store: StoreDto | null; user: User; history: StoreHistory[]; reload: () => void }) {
  const navigate = useNavigate(); const action = useStoreAction(); const attempt = useRef(createStoreAttempt());
  const [step, setStep] = useState(1); const [saved, setSaved] = useState(store); const [savedMessage, setSavedMessage] = useState(false);
  const [categoryLabel, setCategoryLabel] = useState("Не обрано");
  const [values, setValues] = useState<StoreInput>({ name: store?.name || "", slug: store?.slug || "", shortDescription: store?.shortDescription || "", description: store?.description || null, primaryCategoryId: store?.primaryCategoryId || null });
  const formRef = useRef<HTMLFormElement>(null);
  useEffect(() => { if (action.failure) formRef.current?.querySelector<HTMLElement>("[aria-invalid=true]")?.focus(); }, [action.failure]);
  const setField = (field: keyof StoreInput, value: string) => { setValues(current => ({ ...current, [field]: value })); setSavedMessage(false); };
  const save = (nextStep: boolean) => { void action.run(async () => {
    const input = validateStore(values);
    const response = saved ? await updateStore(input, saved.version) : await createStore(input);
    setSaved(response.store); setValues(input); setSavedMessage(true); attempt.current.clear();
    if (nextStep) setStep(2);
  }); };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!saved) return;
    void action.run(async () => {
      await attempt.current.run("/seller/store/submit", { expectedVersion: saved.version });
      navigate("/seller/application", { replace: true });
    });
  };
  const locked = action.pending || action.conflict || user.status !== "ACTIVE";
  return <StorePage title={store?.status === "REJECTED" ? "Оновіть заявку" : "Створіть свій магазин"} description="Розкажіть про магазин, перевірте дані та надішліть заявку адміністратору." status={saved?.status}>
    {store?.moderationReason && <Notice kind="warning"><strong>Що потрібно виправити</strong><p className="preserve-lines">{store.moderationReason}</p></Notice>}
    <ol className="store-steps" aria-label="Етапи заявки"><li aria-current={step === 1 ? "step" : undefined} className={step === 1 ? "current" : "complete"}><span>{step === 2 ? <Check size={17} aria-hidden="true" /> : "1"}</span>Про магазин</li><li aria-current={step === 2 ? "step" : undefined} className={step === 2 ? "current" : ""}><span>2</span>Перевірка й контакти</li></ol>
    <div className="store-grid store-form-grid"><section className="panel store-form-panel">
      <div className="panel-heading"><Store size={21} aria-hidden="true" /><h2>{step === 1 ? "Основна інформація" : "Усе готово до подання?"}</h2></div>
      <form className="store-form" ref={formRef} noValidate onSubmit={step === 1 ? event => { event.preventDefault(); save(true); } : submit} aria-busy={action.pending}>
        <Failure action={action} reload={reload} />
        {savedMessage && !action.failure && <Notice kind="success">{saved?.status === "REJECTED" ? "Зміни збережено. Подайте виправлену заявку на повторний розгляд." : "Чернетку збережено. Вона залишиться у вашому профілі."}</Notice>}
        {step === 1 ? <><Field id="store-name" label="Назва магазину" autoComplete="organization" value={values.name} onChange={event => setField("name", event.target.value)} maxLength={100} required disabled={locked} error={action.fields.name} hint="Назва, за якою покупці впізнаватимуть вас. До 100 символів." /><Field id="store-slug" label="Адреса магазину" autoComplete="off" spellCheck={false} value={values.slug} onChange={event => setField("slug", event.target.value)} maxLength={80} required disabled={locked} error={action.fields.slug || (action.failure instanceof ApiError && action.failure.code === "SLUG_ALREADY_EXISTS" ? "Ця адреса вже зайнята. Оберіть іншу." : undefined)} hint="3–80 латинських літер, цифр або дефісів між словами. Наприклад: maisternia-rechei." />
          <TextArea id="store-short-description" label="Короткий опис" value={values.shortDescription} onChange={value => setField("shortDescription", value)} maxLength={240} required disabled={locked} error={action.fields.shortDescription} hint={`${values.shortDescription.length} / 240 символів. Що пропонує ваш магазин?`} />
          <TextArea id="store-description" label="Про магазин (необов’язково)" value={values.description || ""} onChange={value => setField("description", value)} maxLength={10000} disabled={locked} error={action.fields.description} hint="Розкажіть про підхід, асортимент або історію магазину. До 10 000 символів." />
          <PublicCategorySelector value={values.primaryCategoryId} onChange={value => { setValues(current => ({ ...current, primaryCategoryId: value })); setSavedMessage(false); }} onLabelChange={setCategoryLabel} disabled={locked} error={action.fields.primaryCategoryId || (action.failure instanceof ApiError && action.failure.code === "CATEGORY_UNAVAILABLE" ? "Оберіть доступну категорію або залиште поле порожнім." : undefined)} />
          <div className="form-actions"><button className="button button-primary" type="submit" disabled={locked}>{action.pending ? "Зберігаємо…" : "Зберегти й перевірити"}<ArrowRight size={17} aria-hidden="true" /></button><button className="button button-secondary" type="button" disabled={locked} onClick={() => save(false)}>{saved?.status === "REJECTED" ? "Зберегти зміни" : "Зберегти чернетку"}</button></div>
        </> : saved && <><dl className="profile-details review-details"><div><dt>Назва</dt><dd>{saved.name}</dd></div><div><dt>Адреса</dt><dd>/stores/{saved.slug}</dd></div><div><dt>Короткий опис</dt><dd>{saved.shortDescription}</dd></div>{saved.description && <div><dt>Про магазин</dt><dd className="preserve-lines">{saved.description}</dd></div>}<div><dt>Основний напрям</dt><dd>{categoryLabel}</dd></div></dl><div className="review-contact"><h3>Контакти з вашого профілю</h3><dl className="profile-details"><div><dt>Власник</dt><dd>{user.firstName} {user.lastName}</dd></div><div><dt>Email</dt><dd>{user.email}</dd></div><div><dt>Телефон</dt><dd>{user.phone || "Не вказано в профілі"}</dd></div></dl><p className="form-note">Ці дані доступні адміністратору для розгляду заявки.</p></div><p className="form-note">Після подання дані не можна буде змінити до рішення адміністратора.</p>
          <div className="form-actions"><button className="button button-primary" type="submit" disabled={locked}>{action.pending ? "Надсилаємо…" : action.uncertain ? "Повторити подання" : "Подати на розгляд"}<ArrowRight size={17} aria-hidden="true" /></button><button className="button button-secondary" type="button" disabled={locked} onClick={() => { setStep(1); action.clear(); }}>Повернутися до даних</button></div>
        </>}
      </form>
    </section><aside className="store-sidebar"><section className="panel store-help"><ShieldCheck size={28} aria-hidden="true" /><h2>Починаємо з довіри</h2><p>Адміністратор перевірить інформацію про магазин. Статус і причину рішення ви завжди знайдете у своїй заявці.</p><ul><li>Чернетку можна зберегти й доповнити пізніше.</li><li>Один профіль — один магазин.</li><li>Після схвалення відкриється кабінет магазину.</li></ul><Link className="text-link" to="/profile">Переглянути профіль</Link></section>{history.length > 0 && <History items={history} />}</aside></div>
  </StorePage>;
}

export function SellerPage() {
  const auth = useAuth(); const location = useLocation(); const id = auth.user?.id || "";
  const loader = useCallback(async () => { const [data] = await Promise.all([getSellerStore(), loadProfile()]); return data; }, [id]);
  const resource = useResource(loader, `${id}:${location.pathname}`);
  const user = auth.user;
  if (!user) return null;
  if (!resource.data) return <StorePage title="Ваш магазин" description="Заявка, стан розгляду та кабінет магазину."><ResourceState {...resource} reload={() => { void resource.reload(); }} /></StorePage>;
  const { store, history } = resource.data; const path = location.pathname.replace(/\/$/, ""); const reload = () => { void resource.reload(); };
  if (user.status === "BLOCKED") {
    if (path !== "/seller/application") return <Navigate to="/seller/application" replace />;
    return store ? <Application store={store} history={history} user={user} reload={reload} /> : <StorePage title="Ваш магазин" description="Інформація про доступ до створення магазину."><RestrictedNotice user={user} /><section className="panel"><h2>Магазин ще не створено</h2><p className="empty-note">Створення заявки стане доступним після відновлення активного облікового запису.</p></section></StorePage>;
  }
  const target = storeRoute(store);
  if (path === "/seller/onboarding" && (!store || store.status === "DRAFT") || path === "/seller/application/edit" && store?.status === "REJECTED") return <StoreForm key={`${store?.id || "new"}:${store?.version || 0}`} store={store} history={history} user={user} reload={reload} />;
  if (path === "/seller/application" && store) return <Application store={store} history={history} user={user} reload={reload} />;
  if (path === "/seller/dashboard") return <Navigate to="/seller/application" replace />;
  return <Navigate to={target} replace />;
}

export function AdminStoreGuard({ children }: { children: ReactNode }) {
  const { user } = useAuth();
  if (!user || user.role !== "ADMIN" || user.status !== "ACTIVE") return <StorePage title="Доступ обмежено" description="Адміністративні розділи доступні активному адміністратору."><Notice kind="warning">{user?.status === "BLOCKED" ? "Адміністративні дії недоступні для заблокованого облікового запису." : "У вашого облікового запису немає адміністративного доступу."}</Notice><Link className="button button-secondary" to="/profile">До профілю</Link></StorePage>;
  return children;
}

export function AdminStoresPage() {
  const [params, setParams] = useSearchParams();
  const rawStatus = params.get("status") ?? "PENDING_REVIEW";
  const status = rawStatus === "" || Object.hasOwn(statusLabels, rawStatus) ? rawStatus : "PENDING_REVIEW";
  const search = (params.get("search") || "").slice(0, 100); const parsedPage = Number(params.get("page") || "1"); const page = Number.isSafeInteger(parsedPage) && parsedPage > 0 && parsedPage <= 214748365 ? parsedPage : 1;
  const [searchInput, setSearchInput] = useState(search); const [statusInput, setStatusInput] = useState(status);
  useEffect(() => { setSearchInput(search); setStatusInput(status); }, [search, status]);
  const loader = useCallback(async () => { const [data] = await Promise.all([getStores({ page, status, search }), loadProfile()]); return data; }, [page, status, search]);
  const resource = useResource(loader, `${page}:${status}:${search}`);
  const changePage = (next: number) => setParams({ page: String(next), status, ...(search ? { search } : {}) });
  return <StorePage title="Магазини та заявки" description="Перевіряйте нові заявки й переглядайте стан магазинів." admin>
    <form className="store-filters panel" onSubmit={event => { event.preventDefault(); setParams({ page: "1", status: statusInput, ...(searchInput.trim() ? { search: searchInput.trim() } : {}) }); }}><div className="field"><label htmlFor="store-filter-status">Статус</label><select id="store-filter-status" value={statusInput} onChange={event => setStatusInput(event.target.value)}><option value="">Усі статуси</option>{Object.entries(statusLabels).map(([value, label]) => <option value={value} key={value}>{label}</option>)}</select></div><Field id="store-search" label="Пошук магазину" type="search" placeholder="Назва або адреса магазину" value={searchInput} onChange={event => setSearchInput(event.target.value)} maxLength={100} /><button className="button button-primary" type="submit">Застосувати</button></form>
    <ResourceState {...resource} reload={() => { void resource.reload(); }} />
    {resource.data && <><div className="store-list-heading"><p role="status">Знайдено магазинів: <strong>{resource.data.pagination.totalItems}</strong></p><button className="button button-secondary button-small" onClick={() => { void resource.reload(); }}><RefreshCw size={15} aria-hidden="true" />Оновити</button></div>
      {resource.data.items.length ? <div className="store-table-wrap"><table className="store-table"><caption className="visually-hidden">Магазини відповідно до вибраних фільтрів</caption><thead><tr><th scope="col">Магазин</th><th scope="col">Власник</th><th scope="col">Статус</th><th scope="col">Оновлено</th><th scope="col"><span className="visually-hidden">Дія</span></th></tr></thead><tbody>{resource.data.items.map(store => <tr key={store.id}><td><strong>{store.name}</strong><span className="table-secondary">/{store.slug}</span></td><td>{store.owner.firstName} {store.owner.lastName}<span className="table-secondary">{store.owner.email}</span>{store.owner.status === "BLOCKED" && <span className="table-owner-blocked">Обліковий запис заблоковано</span>}</td><td><StatusBadge status={store.status} /></td><td><time dateTime={store.updatedAt}>{formatDate(store.updatedAt)}</time></td><td><Link className="text-link" to={`/admin/stores/${store.id}`} aria-label={`Переглянути магазин ${store.name}`}>Переглянути<ArrowRight size={16} aria-hidden="true" /></Link></td></tr>)}</tbody></table></div> : <section className="panel store-empty"><ClipboardList size={34} aria-hidden="true" /><h2>Немає магазинів за цими умовами</h2><p>Змініть статус або пошуковий запит. Нові заявки з’являться тут після подання.</p></section>}
      <nav className="store-pagination" aria-label="Сторінки списку магазинів"><button className="button button-secondary" disabled={page <= 1} onClick={() => changePage(page - 1)}><ArrowLeft size={16} aria-hidden="true" />Попередня</button><span>Сторінка {resource.data.pagination.page} з {Math.max(1, resource.data.pagination.totalPages)}</span><button className="button button-secondary" disabled={page >= resource.data.pagination.totalPages} onClick={() => changePage(page + 1)}>Наступна<ArrowRight size={16} aria-hidden="true" /></button></nav>
    </>}
  </StorePage>;
}

const actionLabels: Record<ModerationAction, string> = { approve: "Схвалити магазин", reject: "Повернути на доопрацювання", block: "Заблокувати магазин", unblock: "Розблокувати магазин" };
const availableActions = (status: StoreStatus): ModerationAction[] => status === "PENDING_REVIEW" ? ["approve", "reject"] : status === "ACTIVE" ? ["block"] : status === "BLOCKED" ? ["unblock"] : [];

function ModerationForm({ store, owner, reload }: { store: StoreDto; owner: StoreOwner; reload: () => Promise<unknown> }) {
  const action = useStoreAction(); const attempt = useRef(createStoreAttempt());
  const [selected, setSelected] = useState<ModerationAction | null>(null); const [reason, setReason] = useState("");
  const options = availableActions(store.status); const locked = action.pending || action.conflict;
  const submit = (event: FormEvent) => {
    event.preventDefault(); if (!selected) return;
    void action.run(async () => {
      const normalizedReason = reason.trim();
      if (!normalizedReason || normalizedReason.length > 2000) throw new ApiError(400, "VALIDATION_ERROR", "Додайте причину рішення.", [{ field: "reason", message: "Вкажіть від 1 до 2000 символів." }]);
      await attempt.current.run(`/admin/stores/${encodeURIComponent(store.id)}/${selected}`, { reason: normalizedReason, expectedVersion: store.version });
      await reload();
    });
  };
  return <section className="panel moderation-panel"><div className="panel-heading"><ShieldCheck size={20} aria-hidden="true" /><h2>Рішення адміністратора</h2></div>
    {owner.status === "BLOCKED" && <Notice kind="warning">Обліковий запис власника заблоковано. Схвалити заявку неможливо. Розблокування магазину не відновлює доступ власника.</Notice>}
    {!options.length ? <p className="empty-note">{store.status === "DRAFT" ? "Власник ще не подав цю чернетку на розгляд." : "Очікуємо на виправлену заявку від власника."}</p> : <>
      <div className="moderation-options" aria-label="Оберіть рішення">{options.map(option => <button key={option} className={`button ${selected === option ? "button-primary" : "button-secondary"}`} type="button" aria-pressed={selected === option} disabled={locked || option === "approve" && owner.status === "BLOCKED"} onClick={() => { setSelected(option); action.clear(); }}>{actionLabels[option]}</button>)}</div>
      {selected && <form className="store-form" noValidate onSubmit={submit} aria-busy={action.pending}><Failure action={action} reload={() => { void reload(); }} /><TextArea id="moderation-reason" label={selected === "approve" || selected === "unblock" ? "Причина рішення" : "Пояснення для власника"} value={reason} onChange={setReason} maxLength={2000} hint="Обов’язково. Причина буде збережена в історії та доступна власнику магазину." required error={action.fields.reason} disabled={locked} /><p className="form-note">{selected === "reject" ? "Власник зможе змінити заявку та подати її повторно." : selected === "block" ? "Магазин втратить доступ до нової діяльності. Його історія залишиться доступною." : selected === "unblock" ? "Магазин повернеться до активного стану. Статус облікового запису власника не зміниться." : "Заявку буде схвалено, а магазин отримає активний статус."}</p><div className="form-actions"><button type="submit" className={`button ${selected === "block" || selected === "reject" ? "button-danger" : "button-primary"}`} disabled={locked}>{action.pending ? "Зберігаємо рішення…" : action.uncertain ? "Повторити рішення" : `Підтвердити: ${actionLabels[selected].toLowerCase()}`}</button><button type="button" className="button button-secondary" disabled={action.pending} onClick={() => { void reload(); }}>Оновити дані</button></div></form>}
    </>}
  </section>;
}

export function AdminStoreDetailPage() {
  const { storeId = "" } = useParams();
  const loader = useCallback(async () => { const [data] = await Promise.all([getStoreDetail(storeId), loadProfile()]); return data; }, [storeId]);
  const resource = useResource(loader, storeId);
  const data = resource.data;
  return <StorePage title={data?.store.name || "Заявка магазину"} description="Дані магазину, контакти власника та історія рішень." status={data?.store.status} admin>
    <ResourceState {...resource} reload={() => { void resource.reload(); }} />
    {data && <>{data.store.moderationReason && <Notice kind={data.store.status === "REJECTED" || data.store.status === "BLOCKED" ? "warning" : "info"}><strong>Останнє рішення</strong><p className="preserve-lines">{data.store.moderationReason}</p></Notice>}<div className="store-grid"><div className="store-stack"><StoreSummary store={data.store} /><OwnerDetails owner={data.owner} /></div><div className="store-stack"><ModerationForm key={`${data.store.id}:${data.store.version}`} store={data.store} owner={data.owner} reload={resource.reload} /><History items={data.history} /></div></div></>}
  </StorePage>;
}

