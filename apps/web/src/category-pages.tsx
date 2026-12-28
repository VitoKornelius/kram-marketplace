import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Link, useParams } from "react-router-dom";
import { ArrowLeft, ArrowRight, FolderTree, ListFilter, Plus, RefreshCw } from "lucide-react";
import { ApiError, errorMessage, loadProfile } from "./auth";
import { Field, Loading, Notice } from "./components";
import {
  categorySlug, createCategoryAttempt, flattenCategories, getAdminCategoryTree, getCategorySchema, getPublicCategoryTree, requiredText, sortNumber,
  type AdminAttribute, type AdminCategory, type AdminCategoryNode, type AdminOption, type AttributeType, type CategoryMutation,
} from "./category-client";

const attributeTypes: Record<AttributeType, string> = { TEXT: "Текст", NUMBER: "Число", BOOLEAN: "Так / ні", SELECT: "Один варіант", MULTISELECT: "Кілька варіантів" };
type StateMode = "activate" | "deactivate" | "delete";
type EditMode = "create" | "edit" | StateMode;
const stateLabels: Record<StateMode, string> = { activate: "Активувати", deactivate: "Деактивувати", delete: "Видалити" };

function useCategoryResource<T>(load: () => Promise<T>, scope: string) {
  const sequence = useRef(0);
  const [result, setResult] = useState<{ scope: string; data: T | null; loading: boolean; error: string | null }>({ scope, data: null, loading: true, error: null });
  const reload = useCallback(async () => {
    const current = ++sequence.current;
    setResult({ scope, data: null, loading: true, error: null });
    try {
      const data = await load();
      if (sequence.current === current) setResult({ scope, data, loading: false, error: null });
      return sequence.current === current ? data : undefined;
    } catch (error) {
      if (sequence.current === current) setResult({ scope, data: null, loading: false, error: errorMessage(error) });
      return undefined;
    }
  }, [load, scope]);
  useEffect(() => { void reload(); return () => { sequence.current += 1; }; }, [reload]);
  return { ...(scope === result.scope ? result : { data: null, loading: true, error: null }), reload };
}

function useCategoryAction(onComplete: () => Promise<void>) {
  const busy = useRef(false); const attempt = useRef(createCategoryAttempt());
  const [pending, setPending] = useState(false); const [failure, setFailure] = useState<unknown>(null);
  const error = failure instanceof ApiError ? failure : null;
  const conflict = !!error && ["VERSION_CONFLICT", "STATUS_CONFLICT"].includes(error.code);
  const uncertain = !!error && (error.status === 0 || error.status >= 500 || error.code === "IDEMPOTENCY_IN_PROGRESS" || error.code === "UNRESOLVED_OPERATION");
  const fields = error ? Object.fromEntries(error.details.map(detail => [detail.field, detail.message])) : {};
  const execute = async (request?: () => CategoryMutation) => {
    if (busy.current || conflict) return;
    busy.current = true; setPending(true); setFailure(null);
    try {
      // Retry the retained request itself; do not rebuild it from form state.
      if (uncertain || !request) await attempt.current.retry();
      else await attempt.current.run(request());
      await onComplete();
    }
    catch (caught) {
      setFailure(caught);
      if (caught instanceof ApiError && caught.code === "ACCOUNT_BLOCKED") await loadProfile().catch(() => undefined);
    } finally { busy.current = false; setPending(false); }
  };
  return { pending, failure, conflict, uncertain, fields, execute, retry: () => execute(), clearFailure: () => { if (!uncertain && !conflict && !busy.current) setFailure(null); }, reset: () => { setFailure(null); attempt.current.clear(); } };
}
type CategoryAction = ReturnType<typeof useCategoryAction>;

function ActionFailure({ action, reload }: { action: CategoryAction; reload: () => void }) {
  if (!action.failure) return null;
  return <Notice kind={action.uncertain ? "warning" : "error"}><strong>{action.conflict ? "Дані змінилися. Потрібне оновлення." : action.uncertain ? "Результат запиту ще не підтверджено." : "Не вдалося виконати дію."}</strong><p>{errorMessage(action.failure)}</p>{action.uncertain && <p>Попередній запит міг уже виконатися. Поля й інші дії тимчасово заблоковано. Повторіть початковий запит або оновіть дані, щоб перевірити поточний стан.</p>}{(action.conflict || action.uncertain) && <button type="button" className="inline-button" disabled={action.pending} onClick={reload}>Оновити дані</button>}</Notice>;
}

function ResourceNotice({ loading, error, reload }: { loading: boolean; error: string | null; reload: () => void }) {
  return loading ? <Loading>Завантажуємо категорії…</Loading> : error ? <Notice kind="error">{error}<p><button className="inline-button" onClick={reload}>Спробувати ще раз</button></p></Notice> : null;
}

function CategoryPage({ title, description, children, detail = false }: { title: string; description: string; children: ReactNode; detail?: boolean }) {
  return <main className="store-page category-page"><Link className="back-link" to={detail ? "/admin/categories" : "/profile"}><ArrowLeft size={16} aria-hidden="true" />{detail ? "До дерева категорій" : "До профілю"}</Link><div className="eyebrow"><span />КАТАЛОГ · АДМІНІСТРУВАННЯ</div><div className="page-heading"><div><h1>{title}</h1><p>{description}</p></div></div>{children}</main>;
}

function ActiveBadge({ active }: { active: boolean }) { return <span className={`store-status ${active ? "store-status-active" : "category-status-inactive"}`}>{active ? "Активна" : "Неактивна"}</span>; }

function ReasonField({ value, onChange, error, disabled }: { value: string; onChange: (value: string) => void; error?: string; disabled: boolean }) {
  return <div className="field"><label htmlFor="category-action-reason">Причина зміни</label><textarea id="category-action-reason" value={value} onChange={event => onChange(event.target.value)} maxLength={2000} rows={3} disabled={disabled} required aria-invalid={!!error || undefined} aria-describedby={`category-action-reason-hint${error ? " category-action-reason-error" : ""}`} /><small id="category-action-reason-hint" className="field-hint">Обов’язково. Коротко поясніть зміну для журналу адміністративних рішень.</small>{error && <small className="field-error" id="category-action-reason-error">{error}</small>}</div>;
}

function EditorPanel({ title, children, onClose, locked }: { title: string; children: ReactNode; onClose: () => void; locked: boolean }) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { heading.current?.focus({ preventScroll: true }); heading.current?.scrollIntoView({ behavior: "instant", block: "nearest" }); }, [title]);
  return <section className="panel category-editor"><div className="category-editor-heading"><h2 tabIndex={-1} ref={heading}>{title}</h2><button type="button" className="inline-button" onClick={onClose} disabled={locked}>Скасувати</button></div>{children}</section>;
}

function EditorButtons({ action, label, blocked = false, danger = false }: { action: CategoryAction; label: string; blocked?: boolean; danger?: boolean }) {
  return <div className="form-actions"><button className={`button ${danger ? "button-danger" : "button-primary"}`} type="submit" disabled={action.pending || action.conflict || blocked}>{action.pending ? "Зберігаємо…" : action.uncertain ? "Повторити дію" : label}</button></div>;
}

function EditorLink({ to, className, locked, children }: { to: string; className: string; locked: boolean; children: ReactNode }) {
  return <Link to={to} className={className} aria-disabled={locked || undefined} tabIndex={locked ? -1 : undefined} onClick={event => { if (locked) event.preventDefault(); }}>{children}</Link>;
}

type TreeEditor = { mode: EditMode; category: AdminCategoryNode | null; parentId: string | null };

function CategoryTree({ nodes, choose, locked }: { nodes: AdminCategoryNode[]; choose: (editor: TreeEditor) => void; locked: boolean }) {
  return <ul className="category-tree">{nodes.map(node => <li key={node.id}><div className="category-tree-row"><div className="category-tree-main"><FolderTree size={20} aria-hidden="true" /><div><EditorLink locked={locked} className="category-name" to={`/admin/categories/${node.id}`}>{node.name}</EditorLink><span className="table-secondary">/{node.path}</span></div><ActiveBadge active={node.status === "ACTIVE"} /></div><p className="category-tree-meta">{node.isLeaf ? "Кінцева категорія" : `Підкатегорій: ${node.usage.children}`} · Характеристик: {node.usage.attributes} · Порядок: {node.sortOrder}</p><details className="category-tree-actions"><summary>Керування категорією</summary><div className="category-action-links"><EditorLink locked={locked} className="text-link" to={`/admin/categories/${node.id}`}>Характеристики <ArrowRight size={14} aria-hidden="true" /></EditorLink><button className="inline-button" disabled={locked} onClick={() => choose({ mode: "edit", category: node, parentId: node.parentId })}>Редагувати / перемістити</button><button className="inline-button" disabled={locked || node.status !== "ACTIVE" || node.usage.products > 0 || node.usage.attributes > 0} onClick={() => choose({ mode: "create", category: null, parentId: node.id })}>Додати підкатегорію</button><button className="inline-button" disabled={locked} onClick={() => choose({ mode: node.status === "ACTIVE" ? "deactivate" : "activate", category: node, parentId: node.parentId })}>{node.status === "ACTIVE" ? "Деактивувати" : "Активувати"}</button><button className="inline-button danger-link" disabled={locked} onClick={() => choose({ mode: "delete", category: node, parentId: node.parentId })}>Видалити</button></div></details></div>{node.children.length > 0 && <CategoryTree nodes={node.children} choose={choose} locked={locked} />}</li>)}</ul>;
}

function CategoryEditor({ editor, nodes, action, close, reload }: { editor: TreeEditor; nodes: AdminCategoryNode[]; action: CategoryAction; close: () => void; reload: () => void }) {
  const category = editor.category; const editing = editor.mode === "edit"; const creating = editor.mode === "create"; const fieldsVisible = editing || creating;
  const [name, setName] = useState(category?.name || ""); const [slug, setSlug] = useState(category?.slug || ""); const [parentId, setParentId] = useState(editor.parentId || "");
  const [sortOrder, setSortOrder] = useState(String(category?.sortOrder ?? 0)); const [reason, setReason] = useState("");
  const formRef = useRef<HTMLFormElement>(null);
  useEffect(() => { if (action.failure) formRef.current?.querySelector<HTMLElement>("[aria-invalid=true]")?.focus(); }, [action.failure]);
  const locked = action.pending || action.conflict || action.uncertain; const flat = flattenCategories(nodes);
  const inUse = !!category && Object.values(category.usage).some(count => count > 0);
  const title = creating ? "Нова категорія" : editing ? "Редагування категорії" : `${stateLabels[editor.mode as StateMode]} категорію`;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    void action.execute(() => {
      const common = { reason: requiredText(reason, "reason", 2000, "Причина"), ...(category ? { expectedVersion: category.version } : {}) };
      const path = category ? `/admin/categories/${category.id}` : "/admin/categories";
      if (fieldsVisible) return { path, method: creating ? "POST" : "PATCH", body: { ...common, name: requiredText(name, "name", 120, "Назва"), slug: categorySlug(slug), parentId: parentId || null, sortOrder: sortNumber(sortOrder, "sortOrder") } };
      return { path: `${path}${editor.mode === "delete" ? "" : `/${editor.mode}`}`, method: editor.mode === "delete" ? "DELETE" : "POST", body: common };
    });
  };
  return <EditorPanel title={title} onClose={close} locked={locked}><form ref={formRef} className="store-form" noValidate onSubmit={submit} aria-busy={action.pending}><ActionFailure action={action} reload={reload} />
    {category && !fieldsVisible && <p className="category-target"><strong>{category.name}</strong><span>/{category.path}</span></p>}
    {fieldsVisible ? <><Field id="category-name" label="Назва категорії" value={name} onChange={event => setName(event.target.value)} maxLength={120} required disabled={locked} error={action.fields.name} /><Field id="category-slug" label="Частина адреси" value={slug} onChange={event => setSlug(event.target.value)} maxLength={80} required autoComplete="off" spellCheck={false} disabled={locked} error={action.fields.slug} hint="Латинські літери, цифри та одиночні дефіси. Адреса унікальна серед сусідніх категорій." />
      <div className="field"><label htmlFor="category-parent">Батьківська категорія</label><select id="category-parent" value={parentId} onChange={event => setParentId(event.target.value)} disabled={locked} aria-invalid={!!action.fields.parentId || undefined} aria-describedby={`category-parent-hint${action.fields.parentId ? " category-parent-error" : ""}`}><option value="">Без батьківської — верхній рівень</option>{flat.map(({ node, label }) => { const ownBranch = !!category && (node.id === category.id || node.path.startsWith(`${category.path}/`)); const parentUnavailable = node.usage.attributes > 0 || node.usage.products > 0 || node.status !== "ACTIVE" && (creating || category?.status === "ACTIVE"); return <option key={node.id} value={node.id} disabled={ownBranch || parentUnavailable && node.id !== editor.parentId}>{label}{node.status === "INACTIVE" ? " (неактивна)" : ""}{node.usage.attributes || node.usage.products ? " (має схему або товари)" : ""}</option>; })}</select><small id="category-parent-hint" className="field-hint">Категорії з товарами або характеристиками не можуть мати підкатегорій. Максимум 16 рівнів.</small>{action.fields.parentId && <small id="category-parent-error" className="field-error">{action.fields.parentId}</small>}</div>
      <Field id="category-sort-order" label="Порядок відображення" type="number" min={0} max={2147483647} step={1} value={sortOrder} onChange={event => setSortOrder(event.target.value)} disabled={locked} error={action.fields.sortOrder} hint="Менші числа відображаються першими." />{editing && <Notice>Зміна адреси або батьківської категорії оновить адреси всіх її підкатегорій. Старі адреси не перенаправлятимуться.</Notice>}
    </> : editor.mode === "deactivate" ? <Notice kind="warning">Категорія та всі її підкатегорії стануть неактивними й зникнуть із доступного переліку. Дані наявних товарів збережуться.</Notice> : editor.mode === "activate" ? <Notice>Активується тільки ця категорія. Її батьківські категорії мають бути активними; підкатегорії залишаться у своєму поточному стані.</Notice> : <Notice kind="warning">{inUse ? "Категорію ще використовують підкатегорії, характеристики, товари, магазини або списки порівнянь. Видалення недоступне. За потреби деактивуйте категорію." : "Категорію буде видалено остаточно. Ця дія доступна тільки для категорій без підкатегорій і пов’язаних даних."}</Notice>}
    <ReasonField value={reason} onChange={setReason} error={action.fields.reason} disabled={locked} /><EditorButtons action={action} label={creating ? "Створити категорію" : editing ? "Зберегти зміни" : `${stateLabels[editor.mode as StateMode]} категорію`} blocked={editor.mode === "delete" && inUse} danger={editor.mode === "delete" || editor.mode === "deactivate"} />
  </form></EditorPanel>;
}

export function AdminCategoriesPage() {
  const loader = useCallback(async () => { const [data] = await Promise.all([getAdminCategoryTree(), loadProfile()]); return data; }, []);
  const resource = useCategoryResource(loader, "admin-category-tree"); const [editor, setEditor] = useState<TreeEditor | null>(null);
  const action = useCategoryAction(async () => { setEditor(null); await resource.reload(); });
  const reload = () => { if (!action.pending) void resource.reload().then(data => { if (data) { setEditor(null); action.reset(); } }); };
  const locked = action.pending || action.conflict || action.uncertain;
  const choose = (next: TreeEditor) => { if (!locked) { action.clearFailure(); setEditor(next); } };
  return <CategoryPage title="Категорії каталогу" description="Структура каталогу та характеристики товарів. Кожна кінцева категорія має власну схему."><div className="store-toolbar"><button className="button button-primary" disabled={!resource.data || locked} onClick={() => choose({ mode: "create", category: null, parentId: null })}><Plus size={17} aria-hidden="true" />Додати категорію</button><button className="button button-secondary" disabled={action.pending || resource.loading} onClick={reload}><RefreshCw size={16} aria-hidden="true" />Оновити дані</button></div><ResourceNotice {...resource} reload={reload} />
    {!resource.data && resource.error && (action.uncertain || action.pending) && <><ActionFailure action={action} reload={reload} /><button className="button button-primary" disabled={action.pending} onClick={() => { void action.retry(); }}>{action.pending ? "Повторюємо…" : "Повторити початковий запит"}</button></>}
    {resource.data && <div className={`category-layout${editor ? " has-editor" : ""}`}><section className="panel category-tree-panel"><div className="panel-heading"><FolderTree size={21} aria-hidden="true" /><h2>Дерево категорій</h2></div>{resource.data.items.length ? <CategoryTree nodes={resource.data.items} choose={choose} locked={locked} /> : <div className="store-empty"><FolderTree size={36} aria-hidden="true" /><h2>Категорій поки немає</h2><p>Почніть із категорії верхнього рівня. Потім додайте підкатегорії та характеристики.</p></div>}</section>{editor && <CategoryEditor key={`${editor.mode}:${editor.category?.id || "new"}:${editor.parentId || "root"}`} editor={editor} nodes={resource.data.items} action={action} reload={reload} close={() => { if (!locked) { action.clearFailure(); setEditor(null); } }} />}</div>}
  </CategoryPage>;
}

type SchemaEditor = { kind: "attribute"; mode: EditMode; attribute: AdminAttribute | null } | { kind: "option"; mode: EditMode; attribute: AdminAttribute; option: AdminOption | null };

function AttributeCard({ attribute, category, choose, locked }: { attribute: AdminAttribute; category: AdminCategory; choose: (editor: SchemaEditor) => void; locked: boolean }) {
  const selectable = attribute.type === "SELECT" || attribute.type === "MULTISELECT";
  const flagLabels = [attribute.required ? "Обов’язкова" : "Необов’язкова", attribute.filterable ? "Фільтр" : null, attribute.comparable ? "Порівняння" : null, attribute.variantable ? "Варіанти товару" : null].filter(Boolean);
  return <article className="panel attribute-card"><div className="attribute-heading"><div><h2>{attribute.name}</h2><p className="table-secondary">{attribute.slug} · {attributeTypes[attribute.type]}{attribute.unit ? ` · ${attribute.unit}` : ""}</p></div><ActiveBadge active={attribute.status === "ACTIVE"} /></div><div className="attribute-flags">{flagLabels.map(label => <span key={label}>{label}</span>)}<span>Порядок: {attribute.displayOrder}</span></div>{attribute.firstUsedAt && <p className="form-note">Характеристика вже використовувалась у товарах. Її тип зафіксований; видалення недоступне.</p>}
    <div className="category-action-links"><button className="inline-button" disabled={locked} onClick={() => choose({ kind: "attribute", mode: "edit", attribute })}>Редагувати характеристику</button><button className="inline-button" disabled={locked || attribute.status !== "ACTIVE" && category.status !== "ACTIVE"} onClick={() => choose({ kind: "attribute", mode: attribute.status === "ACTIVE" ? "deactivate" : "activate", attribute })}>{attribute.status === "ACTIVE" ? "Деактивувати" : "Активувати"}</button><button className="inline-button danger-link" disabled={locked} onClick={() => choose({ kind: "attribute", mode: "delete", attribute })}>Видалити</button></div>
    {(selectable || attribute.options.length > 0) && <section className="attribute-options" aria-label={`Варіанти характеристики ${attribute.name}`}><div className="attribute-options-heading"><h3>Варіанти значень</h3><button className="button button-small button-secondary" disabled={locked || !selectable || category.status !== "ACTIVE" || !category.isLeaf || attribute.status !== "ACTIVE"} onClick={() => choose({ kind: "option", mode: "create", attribute, option: null })}><Plus size={15} aria-hidden="true" />Додати варіант</button></div>{attribute.options.length ? <ul className="attribute-option-list">{attribute.options.map(option => <li key={option.id}><div><strong>{option.label}</strong><span className="table-secondary">Значення: {option.value} · Порядок: {option.sortOrder}</span><span className={`option-status ${option.isActive ? "" : "option-inactive"}`}>{option.isActive ? "Активний" : "Неактивний"}</span></div><div className="category-action-links"><button className="inline-button" disabled={locked} onClick={() => choose({ kind: "option", mode: "edit", attribute, option })}>Редагувати</button><button className="inline-button" disabled={locked || !option.isActive && (attribute.status !== "ACTIVE" || category.status !== "ACTIVE")} onClick={() => choose({ kind: "option", mode: option.isActive ? "deactivate" : "activate", attribute, option })}>{option.isActive ? "Деактивувати" : "Активувати"}</button><button className="inline-button danger-link" disabled={locked} onClick={() => choose({ kind: "option", mode: "delete", attribute, option })}>Видалити</button></div></li>)}</ul> : <p className="empty-note">Варіантів ще немає. Додайте значення, які зможе обирати продавець.</p>}</section>}
  </article>;
}

function SchemaEditorForm({ editor, category, action, close, reload }: { editor: SchemaEditor; category: AdminCategory; action: CategoryAction; close: () => void; reload: () => void }) {
  const attribute = editor.attribute; const option = editor.kind === "option" ? editor.option : null;
  const creating = editor.mode === "create"; const editing = editor.mode === "edit"; const fieldsVisible = creating || editing; const isAttribute = editor.kind === "attribute";
  const [name, setName] = useState(isAttribute ? attribute?.name || "" : option?.label || ""); const [slug, setSlug] = useState(attribute?.slug || ""); const [value, setValue] = useState(option?.value || "");
  const [type, setType] = useState<AttributeType>(attribute?.type || "TEXT"); const [required, setRequired] = useState(attribute?.required || false); const [filterable, setFilterable] = useState(attribute?.filterable || false);
  const [comparable, setComparable] = useState(attribute?.comparable || false); const [variantable, setVariantable] = useState(attribute?.variantable || false); const [unit, setUnit] = useState(attribute?.unit || "");
  const [order, setOrder] = useState(String(isAttribute ? attribute?.displayOrder ?? 0 : option?.sortOrder ?? 0)); const [reason, setReason] = useState("");
  const formRef = useRef<HTMLFormElement>(null);
  useEffect(() => { if (action.failure) formRef.current?.querySelector<HTMLElement>("[aria-invalid=true]")?.focus(); }, [action.failure]);
  const locked = action.pending || action.conflict || action.uncertain; const selectable = type === "SELECT" || type === "MULTISELECT";
  const typeLocked = !!attribute?.firstUsedAt; const hasOptions = !!attribute?.options.length;
  const attributeInUse = !!attribute && (!!attribute.firstUsedAt || attribute.options.length > 0 || attribute.usage.productValues > 0 || attribute.usage.productOptions > 0);
  const optionInUse = !!option && (option.usage.productSelections > 0 || option.usage.productOptionValues > 0);
  const deleteBlocked = editor.mode === "delete" && (isAttribute ? attributeInUse : optionInUse);
  const noun = isAttribute ? "характеристику" : "варіант";
  const title = creating ? isAttribute ? "Нова характеристика" : "Новий варіант значення" : editing ? isAttribute ? "Редагування характеристики" : "Редагування варіанта" : `${stateLabels[editor.mode as StateMode]} ${noun}`;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    void action.execute(() => {
      const common = { expectedVersion: category.version, reason: requiredText(reason, "reason", 2000, "Причина") };
      const attributePath = `/admin/categories/${category.id}/attributes${attribute ? `/${attribute.id}` : ""}`;
      const path = isAttribute ? attributePath : `${attributePath}/options${option ? `/${option.id}` : ""}`;
      if (!fieldsVisible) return { path: `${path}${editor.mode === "delete" ? "" : `/${editor.mode}`}`, method: editor.mode === "delete" ? "DELETE" : "POST", body: common };
      if (!isAttribute) return { path, method: creating ? "POST" : "PATCH", body: { ...common, label: requiredText(name, "label", 120, "Назва варіанта"), ...(creating ? { value: requiredText(value, "value", 120, "Значення") } : {}), sortOrder: sortNumber(order, "sortOrder") } };
      const normalizedUnit = unit.trim();
      if (normalizedUnit.length > 40) throw new ApiError(400, "VALIDATION_ERROR", "Перевірте одиницю виміру.", [{ field: "unit", message: "До 40 символів." }]);
      return { path, method: creating ? "POST" : "PATCH", body: { ...common, name: requiredText(name, "name", 120, "Назва"), ...(creating ? { slug: categorySlug(slug) } : {}), type, required, filterable, comparable, variantable: selectable ? variantable : false, unit: normalizedUnit || null, displayOrder: sortNumber(order, "displayOrder") } };
    });
  };
  return <EditorPanel title={title} onClose={close} locked={locked}><form ref={formRef} className="store-form" noValidate onSubmit={submit} aria-busy={action.pending}><ActionFailure action={action} reload={reload} />
    {!fieldsVisible && <p className="category-target"><strong>{isAttribute ? attribute?.name : option?.label}</strong>{!isAttribute && <span>Характеристика: {attribute?.name}</span>}</p>}
    {fieldsVisible ? <><Field id="schema-name" label={isAttribute ? "Назва характеристики" : "Назва варіанта"} value={name} onChange={event => setName(event.target.value)} maxLength={120} required disabled={locked} error={action.fields[isAttribute ? "name" : "label"]} />
      {isAttribute ? <><Field id="attribute-slug" label="Позначення характеристики" value={slug} onChange={event => setSlug(event.target.value)} maxLength={80} required autoComplete="off" spellCheck={false} disabled={locked || editing} error={action.fields.slug} hint={editing ? "Позначення не змінюється після створення." : "Латинські літери, цифри та дефіси. Наприклад: material."} /><div className="field"><label htmlFor="attribute-type">Тип значення</label><select id="attribute-type" value={type} disabled={locked || typeLocked} onChange={event => { const next = event.target.value as AttributeType; setType(next); if (next !== "SELECT" && next !== "MULTISELECT") setVariantable(false); }} aria-describedby="attribute-type-hint">{Object.entries(attributeTypes).map(([key, label]) => <option key={key} value={key} disabled={hasOptions && key !== "SELECT" && key !== "MULTISELECT"}>{label}</option>)}</select><small id="attribute-type-hint" className="field-hint">{typeLocked ? "Тип зафіксовано після першого використання в товарах." : hasOptions ? "Поки є варіанти значень, доступні тільки типи вибору." : "Тип можна змінювати до першого використання в товарах."}</small>{action.fields.type && <small className="field-error">{action.fields.type}</small>}</div>
        <fieldset className="attribute-checkboxes" disabled={locked}><legend>Використання характеристики</legend><label><input type="checkbox" checked={required} onChange={event => setRequired(event.target.checked)} />Обов’язкова для товару</label><label><input type="checkbox" checked={filterable} onChange={event => setFilterable(event.target.checked)} />Доступна у фільтрах</label><label><input type="checkbox" checked={comparable} onChange={event => setComparable(event.target.checked)} />Доступна в порівнянні</label><label><input type="checkbox" checked={variantable} disabled={!selectable || !!attribute?.usage.productOptions} onChange={event => setVariantable(event.target.checked)} />Визначає варіанти товару</label><p className="field-hint">Текстові характеристики можна шукати за частиною значення. Варіанти товару доступні тільки для типів вибору.{!!attribute?.usage.productOptions && " Ознаку варіантів не можна вимкнути, поки її використовують товари."}</p></fieldset>
        <Field id="attribute-unit" label="Одиниця виміру (необов’язково)" value={unit} onChange={event => setUnit(event.target.value)} maxLength={40} disabled={locked} error={action.fields.unit} hint="Наприклад: см або кг. Зміна підпису не перераховує збережені числові значення." />
      </> : <Field id="option-value" label="Значення варіанта" value={value} onChange={event => setValue(event.target.value)} maxLength={120} required disabled={locked || editing} error={action.fields.value} hint={editing ? "Значення не змінюється після створення. Назву для відображення можна редагувати." : "Стабільне значення, наприклад: cotton. Регістр літер зберігається."} />}
      <Field id="schema-order" label="Порядок відображення" type="number" min={0} max={2147483647} step={1} value={order} onChange={event => setOrder(event.target.value)} disabled={locked} error={action.fields[isAttribute ? "displayOrder" : "sortOrder"]} hint="Менші числа відображаються першими." />{isAttribute && required && category.usage.products > 0 && <Notice kind="warning">Якщо в категорії є активні товари, додавання або ввімкнення обов’язкової характеристики потребуватиме окремого оновлення їхніх даних.</Notice>}
    </> : editor.mode === "delete" ? <Notice kind="warning">{deleteBlocked ? isAttribute ? "Видалення недоступне: характеристика вже використовувалась, має варіанти або пов’язана з товарами. Можна деактивувати її зі збереженням даних." : "Варіант використовується у товарах. Замість видалення його можна деактивувати." : "Запис буде видалено остаточно. Цю дію не можна скасувати."}</Notice> : editor.mode === "deactivate" ? <Notice kind="warning">{isAttribute ? "Характеристика зникне з доступної схеми категорії. Наявні значення та зв’язки товарів збережуться." : "Варіант стане недоступним для нового вибору. Наявні значення товарів збережуться."}</Notice> : <Notice>{isAttribute ? "Характеристика стане доступною в активній категорії. Неактивні варіанти значень залишаться неактивними." : "Варіант стане доступним для вибору. Категорія та характеристика мають бути активними."}</Notice>}
    <ReasonField value={reason} onChange={setReason} error={action.fields.reason} disabled={locked} /><EditorButtons action={action} label={creating ? `Створити ${noun}` : editing ? "Зберегти зміни" : `${stateLabels[editor.mode as StateMode]} ${noun}`} blocked={deleteBlocked} danger={editor.mode === "delete" || editor.mode === "deactivate"} />
  </form></EditorPanel>;
}

export function AdminCategoryDetailPage() {
  const { categoryId = "" } = useParams();
  return <CategoryDetailContent key={categoryId} categoryId={categoryId} />;
}

function CategoryDetailContent({ categoryId }: { categoryId: string }) {
  const loader = useCallback(async () => { const [data] = await Promise.all([getCategorySchema(categoryId), loadProfile()]); return data; }, [categoryId]);
  const resource = useCategoryResource(loader, categoryId); const [editor, setEditor] = useState<SchemaEditor | null>(null);
  const action = useCategoryAction(async () => { setEditor(null); await resource.reload(); });
  const reload = () => { if (!action.pending) void resource.reload().then(data => { if (data) { setEditor(null); action.reset(); } }); };
  const data = resource.data; const category = data?.category; const locked = action.pending || action.conflict || action.uncertain;
  const choose = (next: SchemaEditor) => { if (!locked) { action.clearFailure(); setEditor(next); } };
  return <CategoryPage title={category?.name || "Характеристики категорії"} description="Налаштуйте поля й дозволені значення для товарів цієї категорії." detail><ResourceNotice {...resource} reload={reload} />
    {!data && resource.error && (action.uncertain || action.pending) && <><ActionFailure action={action} reload={reload} /><button className="button button-primary" disabled={action.pending} onClick={() => { void action.retry(); }}>{action.pending ? "Повторюємо…" : "Повторити початковий запит"}</button></>}
    {data && category && <><section className="panel category-summary"><div><p className="category-path">/{category.path}</p><div className="attribute-flags"><ActiveBadge active={category.status === "ACTIVE"} /><span>{category.isLeaf ? "Кінцева категорія" : "Має підкатегорії"}</span><span>Характеристик: {data.attributes.length}</span></div></div><EditorLink locked={locked} className="text-link" to="/admin/categories">Редагувати структуру <ArrowRight size={16} aria-hidden="true" /></EditorLink></section>
      {!category.isLeaf && <Notice>Характеристики створюються тільки в кінцевих категоріях без жодної підкатегорії, включно з неактивними. Вони не успадковуються з батьківських категорій.</Notice>}{category.status === "INACTIVE" && <Notice kind="warning">Категорія неактивна. Можна переглядати та редагувати наявні дані. Нові характеристики й варіанти та їх активація стануть доступними після активації категорії.</Notice>}
      <div className="store-toolbar"><button className="button button-primary" disabled={locked || !category.isLeaf || category.status !== "ACTIVE"} onClick={() => choose({ kind: "attribute", mode: "create", attribute: null })}><Plus size={17} aria-hidden="true" />Додати характеристику</button><button className="button button-secondary" disabled={action.pending} onClick={reload}><RefreshCw size={16} aria-hidden="true" />Оновити дані</button></div>
      <div className={`category-layout${editor ? " has-editor" : ""}`}><div className="store-stack">{data.attributes.length ? data.attributes.map(attribute => <AttributeCard key={attribute.id} attribute={attribute} category={category} choose={choose} locked={locked} />) : <section className="panel store-empty"><ListFilter size={34} aria-hidden="true" /><h2>Характеристик ще немає</h2><p>{category.isLeaf ? "Додайте потрібні для товарів поля: текст, число, так / ні або вибір із варіантів." : "Відкрийте кінцеву підкатегорію, щоб налаштувати її характеристики."}</p></section>}</div>{editor && <SchemaEditorForm key={`${editor.kind}:${editor.mode}:${editor.attribute?.id || "new"}:${editor.kind === "option" ? editor.option?.id || "new" : ""}`} editor={editor} category={category} action={action} reload={reload} close={() => { if (!locked) { action.clearFailure(); setEditor(null); } }} />}</div>
    </>}
  </CategoryPage>;
}

export function PublicCategorySelector({ value, onChange, disabled, error, onLabelChange }: { value: string | null; onChange: (id: string | null) => void; disabled?: boolean; error?: string; onLabelChange?: (label: string) => void }) {
  const loader = useCallback(getPublicCategoryTree, []); const resource = useCategoryResource(loader, "public-category-tree");
  const flat = resource.data ? flattenCategories(resource.data.items) : []; const selected = flat.find(item => item.node.id === value);
  const unavailable = !!value && !!resource.data && !selected; const missingSelection = !!value && !selected;
  const label = !value ? "Не обрано" : selected?.label || (resource.data ? "Раніше обрана категорія (зараз недоступна)" : "Обрана категорія — назва недоступна");
  useEffect(() => { onLabelChange?.(label); }, [label, onLabelChange]);
  return <div className="field public-category-field"><label htmlFor="store-category">Основний напрям (необов’язково)</label><select id="store-category" value={value || ""} onChange={event => onChange(event.target.value || null)} disabled={disabled || resource.loading} aria-invalid={!!error || undefined} aria-describedby={`store-category-hint${error ? " store-category-error" : ""}${unavailable ? " store-category-unavailable" : ""}`}><option value="">Не обрано</option>{missingSelection && <option value={value!}>{label}</option>}{flat.map(({ node, label: optionLabel }) => <option key={node.id} value={node.id}>{optionLabel}</option>)}</select><small className="field-hint" id="store-category-hint">Можна обрати будь-яку доступну категорію, зокрема загальний напрям, або залишити поле порожнім.</small>{resource.loading && <p className="field-hint" role="status">Завантажуємо категорії…</p>}{resource.data && !flat.length && <p className="field-hint">Доступних категорій поки немає. Заявку можна подати без основного напряму.</p>}{unavailable && <p className="field-error" id="store-category-unavailable">Раніше обрана категорія зараз недоступна. Ми зберегли ваш вибір. Перед збереженням оберіть іншу категорію або «Не обрано».</p>}{error && <small id="store-category-error" className="field-error">{error}</small>}{resource.error && <Notice kind="warning">{resource.error} Поточний вибір збережено.<p><button className="inline-button" type="button" disabled={disabled} onClick={() => { void resource.reload(); }}>Завантажити категорії знову</button></p></Notice>}</div>;
}
