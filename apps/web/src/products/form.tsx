import { automaticSlug, automaticSku, readProductDraft, writeProductDraft, type ProductDraft } from "./draft";
import { lazy, Suspense, useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { errorMessage } from "../auth";
import { Field, Notice } from "../components";
import { flattenCategories, type PublicCategoryNode } from "../category-client";
import { getProductSchema, publicRequest } from "./client";
import { moneyInput, parseMoney } from "./money";
import { useProductResource } from "./shared";
import type { AttributeInput, ProductDetail, PublicSchema } from "./types";

const DescriptionEditor = lazy(() => import("./description-editor").then(module => ({ default: module.DescriptionEditor })));

type Values = Record<string, string | boolean | string[]>;
function attributeValues(schema: PublicSchema, values: Values, complete: boolean): AttributeInput[] {
  return schema.attributes.flatMap(attribute => {
    const raw = values[attribute.id]; const value = typeof raw === "string" ? raw.trim() : raw;
    const empty = value === undefined || value === "" || Array.isArray(value) && value.length === 0;
    if (empty) { if (complete && attribute.required) throw new Error(`Заповніть характеристику «${attribute.name}».`); return []; }
    if (attribute.type === "NUMBER" && (typeof value !== "string" || !/^-?\d{1,20}(?:\.\d{1,10})?$/.test(value))) throw new Error(`«${attribute.name}»: вкажіть десяткове число без експоненти (до 10 цифр після крапки).`);
    if (attribute.type === "TEXT" && (typeof value !== "string" || value.length > 5000)) throw new Error(`«${attribute.name}»: максимум 5000 символів.`);
    if (attribute.type === "SELECT" && !attribute.options.some(option => option.id === value) || attribute.type === "MULTISELECT" && (!Array.isArray(value) || value.some(id => !attribute.options.some(option => option.id === id)))) throw new Error(`«${attribute.name}»: замініть недоступні значення.`);
    return [{ attributeId: attribute.id, value } as AttributeInput];
  });
}
function AttributeFields({ schema, values, setValue, detail, disabled, complete }: { schema: PublicSchema; values: Values; setValue: (id: string, value: Values[string]) => void; detail?: ProductDetail; disabled: boolean; complete: boolean }) {
  if (!schema.attributes.length) return <p className="form-note">Ця категорія не має активних характеристик.</p>;
  return <div className="product-attributes-form">{schema.attributes.map(attribute => {
    const id = `attribute-${attribute.id}`; const value = values[attribute.id];
    const previous = detail?.attributes.find(item => item.attributeId === attribute.id);
    const unavailable = previous?.selectedOptions.filter(option => !attribute.options.some(active => active.id === option.id)) || [];
    const label = `${attribute.name}${attribute.unit ? ` (${attribute.unit})` : ""}${attribute.required ? " *" : ""}`;
    if (attribute.type === "MULTISELECT") return <fieldset key={id} className="product-multiselect" disabled={disabled}><legend>{label}</legend>{[...attribute.options, ...unavailable].map(option => <label key={option.id}><input type="checkbox" checked={Array.isArray(value) && value.includes(option.id)} onChange={event => { const current = Array.isArray(value) ? value : []; setValue(attribute.id, event.target.checked ? [...current, option.id] : current.filter(item => item !== option.id)); }} disabled={disabled || unavailable.some(item => item.id === option.id) && !(Array.isArray(value) && value.includes(option.id))} />{option.label}{unavailable.some(item => item.id === option.id) && " — недоступне, зніміть вибір"}</label>)}</fieldset>;
    if (attribute.type === "BOOLEAN" || attribute.type === "SELECT") return <div className="field" key={id}><label htmlFor={id}>{label}</label><select id={id} value={value === undefined ? "" : String(value)} disabled={disabled} required={complete && attribute.required} onChange={event => setValue(attribute.id, attribute.type === "BOOLEAN" && event.target.value ? event.target.value === "true" : event.target.value)}><option value="">Не вказано</option>{attribute.type === "BOOLEAN" ? <><option value="true">Так</option><option value="false">Ні</option></> : <>{attribute.options.map(option => <option key={option.id} value={option.id}>{option.label}</option>)}{unavailable.map(option => <option disabled key={option.id} value={option.id}>{option.label} — недоступне</option>)}</>}</select></div>;
    return <Field key={id} id={id} label={label} value={typeof value === "string" ? value : ""} disabled={disabled} required={complete && attribute.required} maxLength={attribute.type === "TEXT" ? 5000 : 32} inputMode={attribute.type === "NUMBER" ? "decimal" : "text"} hint={attribute.type === "NUMBER" ? "Десятковий роздільник — крапка." : undefined} onChange={event => setValue(attribute.id, event.target.value)} />;
  })}</div>;
}

export function ProductForm({ detail, template, draftKey, disabled, onSave }: { detail?: ProductDetail; template?: ProductDetail; draftKey?: string; disabled: boolean; onSave: (body: Record<string, unknown>) => void }) {
  const product = detail?.product; const initial = product || template?.product;
  const [stored] = useState(() => readProductDraft(detail ? undefined : draftKey));
  const saved = stored.draft;
  const [restored, setRestored] = useState(!!saved);
  const [copySuffix, setCopySuffix] = useState(() => saved?.seed || crypto.randomUUID().replace(/-/g, "").slice(0, 12));
  const [manualSlug, setManualSlug] = useState(saved?.manualSlug ?? !!product);
  const [manualSku, setManualSku] = useState(saved?.manualSku ?? !!product);
  const storageRevision = useRef(stored.revision);
  const [storageState, setStorageState] = useState<"saved" | "conflict" | "unavailable" | "empty">(stored.unavailable ? "unavailable" : saved ? "saved" : "empty");
  const [savedAt, setSavedAt] = useState(saved?.updatedAt ?? 0);
  const [resetConfirm, setResetConfirm] = useState(false);
  const [step, setStep] = useState(saved?.step ?? 0); const formRef = useRef<HTMLFormElement>(null);
  const steps = ["Назва й категорія", "Характеристики", "Ціна й залишок", "Перевірка", "Фото й публікація"];
  const next = () => {
    const fields = formRef.current?.querySelectorAll<HTMLInputElement | HTMLSelectElement>("section:not([hidden]) input, section:not([hidden]) select, section:not([hidden]) textarea");
    for (const field of fields || []) if (!field.checkValidity()) { field.reportValidity(); return; }
    setError(null); setStep(value => Math.min(3, value + 1));
  };
  const [mode, setMode] = useState<"SIMPLE" | "VARIANTS">(saved?.mode ?? (product?.hasVariants ? "VARIANTS" : "SIMPLE"));
  const [categoryId, setCategoryId] = useState(saved?.categoryId ?? initial?.categoryId ?? ""); const [proposedCategory, setProposedCategory] = useState<string | null>(null);
  const initialValues = (seed: string) => ({ name: product?.name || (template ? `${template.product.name.slice(0, 180)} — копія` : ""), slug: product?.slug || automaticSlug(template ? `${template.product.name} копія` : "", seed), sku: product?.sku || automaticSku(seed), price: initial ? moneyInput(initial.priceMinor) : "", sale: initial?.salePriceMinor ? moneyInput(initial.salePriceMinor) : "", stock: "0", description: initial?.description || "" });
  const [values, setValues] = useState(() => saved?.values || initialValues(copySuffix));
  const [attributes, setAttributes] = useState<Values>(() => saved?.attributes || Object.fromEntries((detail?.attributes || template?.attributes.filter(item => item.isAvailable) || []).map(item => [item.attributeId, item.value])));
  const [attributesDirty, setAttributesDirty] = useState(false); const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (product || !draftKey) return;
    const hasContent = !!(values.name || values.description.replace(/<[^>]*>/g, " ").replace(/&nbsp;/g, " ").trim() || values.price || categoryId || Object.keys(attributes).length || values.stock !== "0" || manualSlug || manualSku);
    if (!hasContent) return;
    const draft: ProductDraft = { version: 1, revision: crypto.randomUUID(), updatedAt: Date.now(), seed: copySuffix, step, mode, categoryId, values, attributes, manualSlug, manualSku };
    const result = writeProductDraft(draftKey, draft, storageRevision.current);
    setStorageState(result);
    if (result === "saved") { storageRevision.current = draft.revision; setSavedAt(draft.updatedAt); }
  }, [draftKey, product, copySuffix, step, mode, categoryId, values, attributes, manualSlug, manualSku]);
  useEffect(() => {
    if (!draftKey || product) return;
    const changed = (event: StorageEvent) => { if (event.key === draftKey || event.key === null) setStorageState("conflict"); };
    window.addEventListener("storage", changed); return () => window.removeEventListener("storage", changed);
  }, [draftKey, product]);
  const resetDraft = () => {
    if (disabled) return;
    try { if (draftKey) localStorage.removeItem(draftKey); storageRevision.current = null; }
    catch { setStorageState("unavailable"); setResetConfirm(false); return; }
    const seed = crypto.randomUUID().replace(/-/g, "").slice(0, 12); setCopySuffix(seed); setValues(initialValues(seed)); setStep(0); setMode("SIMPLE"); setCategoryId(initial?.categoryId || "");
    setAttributes(Object.fromEntries((template?.attributes.filter(item => item.isAvailable) || []).map(item => [item.attributeId, item.value]))); setManualSlug(false); setManualSku(false); setAttributesDirty(false); setRestored(false); setError(null); setStorageState("empty"); setResetConfirm(false);
  };
  const treeLoader = useCallback(() => publicRequest<{ items: PublicCategoryNode[] }>("/categories/tree"), []);
  const tree = useProductResource(treeLoader); const leaves = tree.data ? flattenCategories(tree.data.items).filter(item => item.node.isLeaf) : [];
  const [schema, setSchema] = useState<PublicSchema | null>(null); const [schemaError, setSchemaError] = useState<unknown>(null); const [schemaPending, setSchemaPending] = useState(false); const [schemaReload, setSchemaReload] = useState(0);
  useEffect(() => {
    let active = true; setSchema(null); setSchemaError(null);
    if (!categoryId) { setSchemaPending(false); return; }
    setSchemaPending(true); getProductSchema(categoryId).then(data => { if (active) setSchema({ ...data, attributes: data.attributes.filter(attribute => !detail?.options.some(option => option.categoryAttributeId === attribute.id)) }); }).catch(failure => { if (active) setSchemaError(failure); }).finally(() => { if (active) setSchemaPending(false); });
    return () => { active = false; };
  }, [categoryId, schemaReload]);
  const set = (field: keyof typeof values, value: string) => {
    if (!product && field === "slug") setManualSlug(true);
    if (!product && field === "sku") setManualSku(true);
    setValues(current => ({ ...current, [field]: value, ...(!product && field === "name" && !manualSlug ? { slug: automaticSlug(value, copySuffix) } : {}) })); setError(null);
  };
  const changeCategory = (next: string) => { setCategoryId(next); setAttributes({}); setAttributesDirty(true); setProposedCategory(null); };
  const save = (event: FormEvent) => {
    event.preventDefault(); if (disabled) return; if (!product && step < 3) { next(); return; } setError(null);
    try {
      const priceMinor = parseMoney(values.price); const salePriceMinor = values.sale.trim() ? parseMoney(values.sale) : null;
      if (salePriceMinor !== null && BigInt(salePriceMinor) >= BigInt(priceMinor)) throw new Error("Акційна ціна має бути меншою за звичайну.");
      const name = values.name.trim(); const slug = values.slug.trim().toLowerCase(); const sku = values.sku.trim().toUpperCase();
      if (!name || name.length > 200) throw new Error("Назва: від 1 до 200 символів.");
      if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) || slug.length > 120) throw new Error("Адреса: до 120 латинських літер, цифр і одиночних дефісів між словами.");
      if (mode === "SIMPLE" && (!sku || sku.length > 100)) throw new Error("Артикул: від 1 до 100 символів.");
      if (values.description.length > 50000) throw new Error("Опис перевищує 50 000 символів форматованого тексту.");
      if (!categoryId) throw new Error("Оберіть кінцеву категорію товару.");
      const body: Record<string, unknown> = { name, slug, description: values.description, priceMinor, salePriceMinor, ...(mode === "SIMPLE" ? { sku } : {}) };
      if (!product || categoryId !== product.categoryId) body.categoryId = categoryId;
      if (!product || attributesDirty) {
        if (!schema) throw new Error("Спершу завантажте актуальні характеристики категорії.");
        body.attributes = attributeValues(schema, attributes, product?.publicationStatus === "ACTIVE");
      }
      if (!product) { body.mode = mode; if (mode === "SIMPLE") { if (!/^\d+$/.test(values.stock) || BigInt(values.stock) > 2147483647n) throw new Error("Початковий залишок: ціле число від 0 до 2147483647."); body.initialStockQuantity = Number(values.stock); } }
      else body.expectedVersion = product.version;
      onSave(body);
    } catch (failure) { setError(failure instanceof Error ? failure.message : "Перевірте дані товару."); }
  };
  const unavailableAttributes = detail?.attributes.filter(item => !item.isAvailable || schema && !schema.attributes.some(attribute => attribute.id === item.attributeId)) || [];
  return <form ref={formRef} noValidate={!product} onSubmit={save} className="product-form"><fieldset disabled={disabled} className="product-fieldset"><legend className="sr-only">Дані товару</legend>
    {!product && draftKey && <section className="product-autosave" aria-label="Збереження чернетки">{restored && <p><strong>Відновлено вашу незавершену чернетку.</strong></p>}<p role="status">{storageState === "unavailable" ? "Автозбереження недоступне у цьому браузері. Збережіть чернетку кнопкою в кінці форми перед закриттям вкладки." : storageState === "conflict" ? "Чернетку змінено в іншій вкладці. Автозбереження призупинено, щоб не перезаписати її." : storageState === "saved" ? `Збережено на цьому пристрої о ${new Date(savedAt).toLocaleTimeString("uk-UA", { hour: "2-digit", minute: "2-digit", second: "2-digit" })}` : "Почніть заповнювати — дані збережуться автоматично."}</p><small>Відновлення доступне у цьому браузері для вашого облікового запису протягом 30 днів. Фотографії додаються після збереження товару.</small>{storageState === "conflict" && <p>Поточні поля залишилися відкритими. Щоб завантажити збережену версію з іншої вкладки, оновіть сторінку.</p>}<div><button type="button" className="text-link" disabled={disabled} onClick={() => setResetConfirm(true)}>Почати заново</button>{resetConfirm && <div><p>Видалити збережені дані цієї форми та почати заново?</p><button type="button" className="button button-secondary" disabled={disabled} onClick={resetDraft}>Так, почати заново</button><button type="button" className="button button-secondary" onClick={() => setResetConfirm(false)}>Продовжити редагування</button></div>}</div></section>}
    {!product && <><ol className="product-wizard-steps" aria-label="Кроки додавання">{steps.map((label, index) => <li key={label} aria-current={step === index ? "step" : undefined}>{index + 1}. {label}</li>)}</ol>{template && <Notice kind="info">Новий товар на основі «{template.product.name}». Адреса й артикул нові, залишок — 0. Додайте власні фотографії.{template.product.hasVariants && " Опції та варіанти налаштуйте окремо після збереження."}</Notice>}</>}
    {error && <Notice kind="error">{error}</Notice>}
    {!product && <section hidden={step !== 0} className="panel product-section"><h2>Тип товару</h2><div className="product-mode-choices"><label><input type="radio" name="new-product-mode" checked={mode === "SIMPLE"} onChange={() => setMode("SIMPLE")} />Простий товар</label><label><input type="radio" name="new-product-mode" checked={mode === "VARIANTS"} onChange={() => setMode("VARIANTS")} />Товар із варіантами</label></div><p className="form-note">{mode === "SIMPLE" ? "Один артикул і один залишок для всього товару." : "Кожна реальна комбінація матиме власний артикул, ціну та залишок. Опції й варіанти додасте після збереження чернетки."}</p></section>}
    <section hidden={!product && step !== 0} className="panel product-section"><h2>Категорія</h2><div className="field"><label htmlFor="product-category">Кінцева категорія *</label><select id="product-category" value={categoryId} required disabled={disabled || tree.pending || !!proposedCategory || !!detail?.options.length || !!detail?.variants.length} onChange={event => { if (product && event.target.value !== categoryId) setProposedCategory(event.target.value); else changeCategory(event.target.value); }}><option value="">Оберіть категорію</option>{categoryId && !leaves.some(item => item.node.id === categoryId) && <option value={categoryId}>{detail?.category.name || categoryId} — недоступна</option>}{leaves.map(item => <option value={item.node.id} key={item.node.id}>{item.label}</option>)}</select><small className="field-hint">Оберіть найточнішу категорію без підкатегорій.</small></div>
      {!!tree.error && <Notice kind="error"><p>{errorMessage(tree.error)}</p><button type="button" className="button button-secondary" onClick={() => { void tree.reload().catch(() => undefined); }}>Повторити завантаження</button></Notice>}
      {!!detail?.options.length && <p className="form-note">Категорія зафіксована, доки товар має опції або варіанти. Їхні зв’язки та історія мають залишатися узгодженими.</p>}
      {proposedCategory !== null && <Notice kind="warning"><p>Зміна категорії замінить усі характеристики товару. Зміни набудуть чинності після збереження.</p><div className="product-actions"><button type="button" className="button button-primary" onClick={() => changeCategory(proposedCategory)}>Змінити категорію</button><button type="button" className="button button-secondary" onClick={() => setProposedCategory(null)}>Залишити поточну</button></div></Notice>}
    </section>
    <section hidden={!product && step !== 0} className="panel product-section"><h2>Основна інформація</h2><div className="product-form-grid"><Field id="product-name" label="Назва *" value={values.name} onChange={event => set("name", event.target.value)} required maxLength={200} /><Field id="product-slug" label="Адреса *" value={values.slug} onChange={event => set("slug", event.target.value)} required maxLength={120} hint={product ? "Латиниця, цифри, дефіси." : manualSlug ? "Ваша адреса. Зміна назви її не змінить." : "Створюється з назви автоматично. Можна змінити вручну."} />{mode === "SIMPLE" && <Field id="product-sku" label="Артикул (SKU) *" value={values.sku} onChange={event => set("sku", event.target.value)} required maxLength={100} hint={product ? "Зберігається великими літерами. Має бути унікальним." : manualSku ? "Ваш артикул. Зберігається великими літерами." : "Створено автоматично. Можна вказати власний артикул."} />}</div>{!product && (manualSlug || manualSku) && <div className="product-actions">{manualSlug && <button type="button" className="button button-secondary" onClick={() => { setManualSlug(false); setValues(current => ({ ...current, slug: automaticSlug(current.name, copySuffix) })); }}>Автоматична адреса</button>}{manualSku && <button type="button" className="button button-secondary" onClick={() => { setManualSku(false); setValues(current => ({ ...current, sku: automaticSku(copySuffix) })); }}>Автоматичний артикул</button>}</div>}<label className="product-description-label">Опис товару</label><Suspense fallback={<p role="status">Завантажуємо редактор опису…</p>}><DescriptionEditor value={values.description} onChange={value => set("description", value)} disabled={disabled} /></Suspense><p className="form-note">Чернетку можна зберегти без опису. Для публікації додайте змістовний опис і щонайменше одне фото.</p></section>
    <section hidden={!product && step !== 2} className="panel product-section"><h2>Ціна{!product && mode === "SIMPLE" && " та початковий залишок"}</h2><div className="product-form-grid"><Field id="product-price" label="Ціна, грн *" value={values.price} onChange={event => set("price", event.target.value)} inputMode="decimal" required hint="Наприклад: 1250,50. Нульова ціна дозволена." /><Field id="product-sale" label="Акційна ціна, грн" value={values.sale} onChange={event => set("sale", event.target.value)} inputMode="decimal" hint="Необов’язково. Має бути меншою за звичайну." />{!product && mode === "SIMPLE" && <Field id="product-stock" label="Початковий залишок, шт. *" value={values.stock} onChange={event => set("stock", event.target.value)} inputMode="numeric" required hint="Надалі залишок змінюється окремими коригуваннями." />}</div></section>
    <section hidden={!product && step !== 1} className="panel product-section"><h2>Характеристики</h2>{schemaPending ? <p role="status">Завантажуємо характеристики…</p> : schema ? <AttributeFields schema={schema} values={attributes} setValue={(id, value) => { setAttributes(current => ({ ...current, [id]: value })); setAttributesDirty(true); }} detail={categoryId === product?.categoryId ? detail : undefined} disabled={disabled} complete={product?.publicationStatus === "ACTIVE"} /> : <p className="form-note">{categoryId ? "Характеристики категорії зараз недоступні. Незмінені історичні значення збережуться." : "Спочатку оберіть категорію."}</p>}
      {!!schemaError && <Notice kind="warning"><p>{errorMessage(schemaError)}</p><button type="button" className="button button-secondary" onClick={() => setSchemaReload(value => value + 1)}>Оновити характеристики</button></Notice>}
      {!!unavailableAttributes.length && categoryId === product?.categoryId && <Notice kind="warning"><p>Недоступні характеристики збережено в історії. Вони не відображаються публічно:</p><ul>{unavailableAttributes.map(item => <li key={item.attributeId}>{item.name}: {item.selectedOptions.length ? item.selectedOptions.map(option => option.label).join(", ") : String(item.value)}</li>)}</ul></Notice>}
      {!!detail?.options.some(option => option.categoryAttributeId) && <p className="form-note">Характеристики, представлені опціями варіантів, заповнюються у реальних комбінаціях нижче.</p>}
      <p className="form-note">* Обов’язкові для публікації. Чернетка може містити незаповнені характеристики.</p></section>
    {!product && step === 3 && <section className="product-wizard-review"><h2>Перевірте дані перед збереженням</h2><dl><div><dt>Назва</dt><dd>{values.name}</dd></div><div><dt>Ціна</dt><dd>{values.price} грн</dd></div><div><dt>Категорія</dt><dd>{leaves.find(item => item.node.id === categoryId)?.label}</dd></div><div><dt>Залишок</dt><dd>{mode === "SIMPLE" ? `${values.stock} шт.` : "Окремо для кожного варіанта"}</dd></div></dl><p>Далі збережемо чернетку та перейдемо до фотографій. Покупці побачать товар лише після публікації.</p></section>}
    {!product && <div className="product-wizard-controls"><button type="button" className="button button-secondary" disabled={disabled || step === 0} onClick={() => { setError(null); setStep(value => value - 1); }}>Назад</button>{step < 3 && <button type="button" className="button button-primary" disabled={disabled || step === 0 && !categoryId || step === 1 && (schemaPending || !schema)} onClick={next}>Далі →</button>}</div>}
    <div className="product-save-bar" hidden={!product && step !== 3}><button className="button button-primary" type="submit" disabled={disabled || proposedCategory !== null || (!product || attributesDirty) && (!schema || schemaPending)}>{product ? "Зберегти зміни" : "Зберегти й додати фото"}</button></div>
  </fieldset></form>;
}
