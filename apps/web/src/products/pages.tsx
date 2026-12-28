import { clearCreatedProductDraft, productDraftKey } from "./draft";
import { ProductQuality } from "./quality";
import "./improvements.css";
import { SellerProductTable } from "./seller-product-table";
import { ChatStartButton } from "../chat";
import { usePublicView } from "../analytics-events";
import { ComparisonButton } from "../comparison";
import { ProductReviews } from "../reviews/public";
import { RatingLabel } from "../reviews/common";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { errorMessage, useAuth } from "../auth";
import { Field, Notice } from "../components";
import { AddToCart } from "../cart";
import { ReportButton } from "../reports/button";
import { FavoriteButton } from "../favorites/button";
import { getSellerStore } from "../store-client";
import { forgetStagedUpload, getProduct, getProductOperation, getProducts, getPublicProduct, getStagedUpload, retainUpload } from "./client";
import { RelatedProducts } from "./related";
import { Description } from "./description";
import { ProductForm } from "./form";
import { ProductGallery } from "./gallery";
import { ProductInventory, StockInventory } from "./inventory";
import { ProductVariants } from "./variants";
import { PublicVariantSelection, VariantRange } from "./variant-selection";
import { formatMoney } from "./money";
import { dateLabel, OperationNotice, PaginationControls, PrivateImage, ProductPage, ProductResourceState, ProductStatusBadge, statusLabels, useProductAction, useProductResource, type ProductAction } from "./shared";
import type { ProductDetail, Upload } from "./types";
import "./products.css";

const visibilityLabels: Record<string, string> = {
  PRODUCT_DRAFT: "Це чернетка. Заповніть дані, додайте фотографії та опублікуйте готовий товар.",
  PRODUCT_ARCHIVED: "Товар в архіві. Публікацію можна відновити, якщо дані готові до показу.",
  PRODUCT_BLOCKED: "Публікацію заблокував адміністратор. Причину рішення наведено нижче.",
  OWNER_BLOCKED: "Обліковий запис власника магазину заблоковано.",
  STORE_NOT_ACTIVE: "Магазин зараз не активний. Стан магазину можна переглянути у заявці.",
  CATEGORY_UNAVAILABLE: "Категорія товару або одна з її батьківських категорій недоступна.",
  CATEGORY_NOT_LEAF: "Категорія має підкатегорії. Для публікації оберіть кінцеву категорію.",
};

function Price({ price, sale }: { price: string; sale: string | null }) { return <div className="product-price">{sale !== null ? <><strong>{formatMoney(sale)}</strong><del>{formatMoney(price)}</del></> : <strong>{formatMoney(price)}</strong>}</div>; }
function History({ detail }: { detail: ProductDetail }) {
  return <section className="panel product-section"><h2>Історія станів</h2>{detail.history.length ? <ol className="product-history">{detail.history.map(item => <li key={item.id}><div><ProductStatusBadge status={item.toStatus} /><time dateTime={item.createdAt}>{dateLabel(item.createdAt)}</time></div><p>{item.actorType === "ADMIN" ? "Адміністратор" : "Власник магазину"}{item.fromStatus && ` · ${statusLabels[item.fromStatus]} → ${statusLabels[item.toStatus]}`}</p>{item.reason && <p className="preserve-lines">{item.reason}</p>}</li>)}</ol> : <p>Записів ще немає.</p>}</section>;
}
function PrivateContent({ detail }: { detail: ProductDetail }) {
  return <section className="panel product-section"><h2>Дані товару</h2><dl className="product-facts"><div><dt>Магазин</dt><dd>{detail.store.name}</dd></div><div><dt>Категорія</dt><dd>{detail.category.breadcrumbs.map(item => item.name).join(" / ") || detail.category.name}</dd></div><div><dt>Артикул</dt><dd>{detail.product.hasVariants ? "Окремий для кожного варіанта" : detail.product.sku || "Не вказано"}</dd></div><div><dt>Адреса</dt><dd>{detail.product.slug}</dd></div><div><dt>Ціна</dt><dd>{detail.product.hasVariants ? <VariantRange summary={detail.variantSummary} /> : <Price price={detail.product.priceMinor} sale={detail.product.salePriceMinor} />}</dd></div><div><dt>Залишок</dt><dd>{detail.product.hasVariants ? `${detail.variantSummary.activeVariantCount} активних варіантів` : `${detail.product.stockQuantity} шт.`}</dd></div></dl><h3>Опис</h3>{detail.product.description ? <Description html={detail.product.description} /> : <p className="form-note">Опис ще не додано.</p>}{!!detail.attributes.length && <><h3>Характеристики</h3><dl className="product-facts">{detail.attributes.map(item => <div key={item.attributeId}><dt>{item.name}{!item.isAvailable && " · недоступна"}</dt><dd>{item.selectedOptions.length ? item.selectedOptions.map(option => `${option.label}${!option.isAvailable ? " (недоступне)" : ""}`).join(", ") : typeof item.value === "boolean" ? item.value ? "Так" : "Ні" : Array.isArray(item.value) ? item.value.join(", ") : item.value}{item.unit && item.type !== "SELECT" && item.type !== "MULTISELECT" && ` ${item.unit}`}</dd></div>)}</dl></>}</section>;
}

function ProductTabs({ inventory = false }: { inventory?: boolean }) {
  return <nav className="product-view-tabs" aria-label="Розділи товарів"><Link to="/seller/products" aria-current={!inventory ? "page" : undefined}>Товари</Link><Link to="/seller/products?view=inventory" aria-current={inventory ? "page" : undefined}>Залишки магазину</Link></nav>;
}
export function ProductsPage({ admin = false }: { admin?: boolean }) {
  const [params] = useSearchParams();
  return !admin && params.get("view") === "inventory" ? <ProductPage title="Залишки магазину" description="Окремі облікові позиції, артикули та кількість у наявності."><ProductTabs inventory /><StockInventory /></ProductPage> : <ProductCatalogPage admin={admin} />;
}
function ProductCatalogPage({ admin = false }: { admin?: boolean }) {
  const { user } = useAuth(); const navigate = useNavigate(); const [params, setParams] = useSearchParams();
  const page = Math.max(1, Number(params.get("page")) || 1); const status = params.get("status") || ""; const search = params.get("search") || ""; const storeId = params.get("storeId") || "";
  const [searchInput, setSearchInput] = useState(search); const [storeInput, setStoreInput] = useState(storeId);
  const query = new URLSearchParams({ page: String(page), pageSize: "20", ...(search ? { search } : {}), ...(status ? { status } : {}), ...(admin && storeId ? { storeId } : {}) }).toString();
  const loader = useCallback(() => getProducts(query, admin), [query, admin, user?.id]); const resource = useProductResource(loader);
  const storeLoader = useCallback(() => admin ? Promise.resolve(null) : getSellerStore(), [admin, user?.id]); const store = useProductResource(storeLoader);
  const canCreate = !admin && user?.status === "ACTIVE" && store.data?.store?.status === "ACTIVE";
  const changeQuery = (next: Record<string, string>) => { setParams({ ...(search ? { search } : {}), ...(status ? { status } : {}), ...(storeId && admin ? { storeId } : {}), ...next }); };
  const create = () => { const operation = getProductOperation(`${user!.id}:create`); if (operation.snapshot().phase === "confirmed") operation.reconcile(); navigate("/seller/products/new"); };
  return <ProductPage title={admin ? "Модерація товарів" : "Товари магазину"} description={admin ? "Перевіряйте реальні дані товару та історію рішень." : "Чернетки, публікація, фотографії та залишки ваших товарів."} back={admin ? "/admin/stores" : "/seller"} backLabel={admin ? "До модерації магазинів" : "До магазину"}>
    {!admin && <ProductTabs />}
    {!admin && <div className="product-actions"><button className="button button-primary" disabled={!canCreate || store.pending || !!store.error} onClick={create}>Додати товар</button>{!canCreate && !store.pending && <p className="form-note">Створення та зміни доступні активному власнику схваленого магазину. Наявні товари залишаються доступними для перегляду.</p>}</div>}
    <form className="product-filters panel" onSubmit={event => { event.preventDefault(); changeQuery({ search: searchInput.trim(), ...(admin ? { storeId: storeInput.trim() } : {}), page: "1" }); }}><Field id="product-search" label="Пошук товарів" value={searchInput} onChange={event => setSearchInput(event.target.value)} placeholder="Назва або артикул" /><div className="field"><label htmlFor="product-status-filter">Стан</label><select id="product-status-filter" value={status} onChange={event => changeQuery({ status: event.target.value, page: "1" })}><option value="">Усі стани</option>{Object.entries(statusLabels).map(([value, label]) => <option value={value} key={value}>{label}</option>)}</select></div>{admin && <Field id="product-store-filter" label="ID магазину" value={storeInput} onChange={event => setStoreInput(event.target.value)} placeholder="Усі магазини" />}<button className="button button-secondary">Знайти</button></form>
    <ProductResourceState pending={resource.pending} error={resource.error || store.error} reload={() => { void resource.reload().catch(() => undefined); if (!admin) void store.reload().catch(() => undefined); }} />
    {resource.data && <>{!admin && resource.data.items.length > 0 ? <SellerProductTable items={resource.data.items} writable={canCreate} pending={resource.pending || !!resource.error || !!store.error} reload={resource.reload} /> : <div className="product-list" aria-busy={resource.pending}>{resource.data.items.length ? resource.data.items.map(product => <Link className="product-list-card panel" to={`/${admin ? "admin" : "seller"}/products/${product.id}`} key={product.id}>{product.primaryImage ? <PrivateImage path={product.primaryImage.previewPath} alt={product.primaryImage.altText || product.name} /> : <div className="product-image-placeholder">Без фото</div>}<div><ProductStatusBadge status={product.publicationStatus} /><h2>{product.name}</h2><p>{product.categoryName}{product.hasVariants ? ` · ${product.variantSummary.activeVariantCount} активних варіантів` : ` · ${product.sku || "Без артикула"}`}</p>{product.hasVariants ? <VariantRange summary={product.variantSummary} /> : <Price price={product.priceMinor} sale={product.salePriceMinor} />}<small>{product.hasVariants ? (product.availability === "IN_STOCK" ? "Є варіанти в наявності" : "Немає в наявності") : `${product.stockQuantity} шт.`} · {product.publiclyVisible ? "Видимий покупцям" : "Прихований від покупців"}</small></div><span className="product-list-arrow" aria-hidden="true">↗</span></Link>) : <div className="panel product-empty"><h2>{search || status || storeId ? "Товарів за цими умовами немає" : "Товарів ще немає"}</h2><p>{admin ? "Тут з’являться товари магазинів." : "Додайте першу чернетку, заповніть дані та завантажте фотографії."}</p></div>}</div>}<PaginationControls pagination={resource.data.pagination} onChange={next => changeQuery({ page: String(next) })} disabled={resource.pending} /></>}
  </ProductPage>;
}

export function NewProductPage() {
  const { user } = useAuth(); const navigate = useNavigate(); const [params] = useSearchParams(); const copyId = params.get("copy"); const action = useProductAction(`${user!.id}:create`);
  const templateLoader = useCallback(() => copyId ? getProduct(copyId) : Promise.resolve(null), [copyId, user!.id]); const template = useProductResource(templateLoader);
  const loader = useCallback(() => getSellerStore(), [user!.id]); const resource = useProductResource(loader);
  useEffect(() => { if (action.state.phase === "confirmed" && action.state.kind === "create") { const detail = action.state.result as ProductDetail; clearCreatedProductDraft(user!.id, detail.store.id, detail.product.slug); navigate(`/seller/products/${detail.product.id}?setup=photos#product-photos`, { replace: true }); } }, [action.state, navigate]);
  const reload = () => { void resource.reload().then(() => { if (action.state.phase !== "confirmed") action.operation.reconcile(); }).catch(() => undefined); };
  const writable = user?.status === "ACTIVE" && resource.data?.store?.status === "ACTIVE";
  return <ProductPage title="Новий товар" description="Збережіть чернетку, додайте фотографії та опублікуйте готовий товар." back="/seller/products" backLabel="До товарів"><OperationNotice action={action} reload={reload} /><ProductResourceState pending={resource.pending} error={resource.error} reload={reload} />{copyId && <ProductResourceState pending={template.pending} error={template.error} reload={() => void template.reload().catch(() => undefined)} />}{resource.data && (!copyId || template.data) && (writable ? <ProductForm key={`${user!.id}:${resource.data.store!.id}:${copyId || "new"}`} draftKey={productDraftKey(user!.id, resource.data.store!.id, copyId)} template={template.data || undefined} disabled={action.locked || resource.pending || !!resource.error} onSave={body => action.run({ path: "/seller/products", method: "POST", body, label: "Створення чернетки товару", kind: "create" })} /> : <Notice kind="warning">Створення товару доступне активному власнику схваленого магазину.</Notice>)}</ProductPage>;
}

export function ProductDetailPage({ admin = false }: { admin?: boolean }) {
  const { productId = "" } = useParams(); const { user } = useAuth();
  return <PrivateProduct key={`${user!.id}:${productId}:${admin}`} id={productId} admin={admin} />;
}
function PrivateProduct({ id, admin }: { id: string; admin: boolean }) {
  const { user } = useAuth(); const [setupParams] = useSearchParams(); const scope = `${user!.id}:${id}`; const action = useProductAction(scope);
  const loader = useCallback(() => getProduct(id, admin), [id, admin]); const resource = useProductResource(loader);
  const [editing, setEditing] = useState(false); const [editingVariants, setEditingVariants] = useState(false); const [revision, setRevision] = useState(0); const [reason, setReason] = useState(""); const [success, setSuccess] = useState(false); const [reasonError, setReasonError] = useState<string | null>(null);
  useEffect(() => {
    if (action.state.phase !== "confirmed") return;
    let active = true;
    if (action.state.kind === "upload") retainUpload(scope, (action.state.result as { upload: Upload }).upload);
    void resource.reload().then(data => {
      if (!active) return;
      const staged = getStagedUpload(scope);
      if (staged && data.images.some(image => image.previewPath === staged.previewPath)) forgetStagedUpload(scope);
      action.operation.reconcile(); setEditing(false); setEditingVariants(false); setRevision(value => value + 1); setReason(""); setSuccess(true);
    }).catch(() => undefined);
    return () => { active = false; };
  }, [action.state, action.operation, resource.reload, scope]);
  const reload = () => { void resource.reload().then(data => { const staged = getStagedUpload(scope); if (staged && data.images.some(image => image.previewPath === staged.previewPath)) forgetStagedUpload(scope); action.operation.reconcile(); setEditing(false); setEditingVariants(false); setRevision(value => value + 1); }).catch(() => undefined); };
  if (!resource.data) return <ProductPage title="Товар" back={`/${admin ? "admin" : "seller"}/products`} backLabel="До товарів"><ProductResourceState pending={resource.pending} error={resource.error} reload={reload} /></ProductPage>;
  const detail = resource.data; const { product } = detail;
  const writable = user?.status === "ACTIVE" && detail.store.status === "ACTIVE" && detail.store.ownerStatus === "ACTIVE";
  const disabled = action.locked || resource.pending || !!resource.error;
  const statusAction = (kind: "publish" | "restore" | "archive") => { setSuccess(false); action.run({ path: `/seller/products/${id}/${kind}`, method: "POST", body: { expectedVersion: product.version }, label: kind === "publish" ? "Публікація товару" : kind === "restore" ? "Відновлення товару" : "Архівування товару" }); };
  const moderate = (event: FormEvent) => { event.preventDefault(); setReasonError(null); if (reason.trim().length < 3 || reason.trim().length > 1000) { setReasonError("Причина має містити від 3 до 1000 символів."); return; } action.run({ path: `/admin/products/${id}/${product.publicationStatus === "ACTIVE" ? "block" : "unblock"}`, method: "POST", body: { expectedVersion: product.version, reason: reason.trim() }, label: product.publicationStatus === "ACTIVE" ? "Блокування товару" : "Розблокування товару" }); };
  return <ProductPage title={product.name} back={`/${admin ? "admin" : "seller"}/products`} backLabel="До товарів"><div className="product-heading-state"><ProductStatusBadge status={product.publicationStatus} /><span>Оновлено {dateLabel(product.updatedAt)}</span>{product.publiclyVisible && <Link className="text-link" to={`/products/${id}`}>Публічна сторінка ↗</Link>}</div>
    <OperationNotice action={action} reload={reload} reloadError={resource.error} />{!!resource.error && action.state.phase === "idle" && <Notice kind="error"><p>Показано попередньо отримані дані. {errorMessage(resource.error)}</p><button className="button button-secondary" onClick={reload}>Оновити дані</button></Notice>}{resource.pending && <p role="status">Оновлюємо дані товару…</p>}{success && action.state.phase === "idle" && !resource.pending && !resource.error && <Notice kind="success">Зміни підтверджено. Відображено актуальні дані товару.</Notice>}
    {!product.publiclyVisible && <Notice kind="info"><p>Товар зараз не відображається покупцям.</p>{product.visibilityReason && <p>{visibilityLabels[product.visibilityReason] || "Перевірте стан товару, магазину та категорії перед публікацією."}</p>}</Notice>}{product.blockedReason && <Notice kind="warning"><strong>Причина блокування</strong><p className="preserve-lines">{product.blockedReason}</p></Notice>}
    {!admin && !writable && <Notice kind="warning">Перегляд товару та історії доступний. Для змін потрібен активний обліковий запис і схвалений активний магазин.</Notice>}
    {admin && detail.owner && <section className="panel product-section"><h2>Магазин і власник</h2><dl className="product-facts"><div><dt>Магазин</dt><dd><Link className="text-link" to={`/admin/stores/${detail.store.id}`}>{detail.store.name}</Link> · {detail.store.status === "ACTIVE" ? "активний" : "не активний"}</dd></div><div><dt>Власник</dt><dd>{detail.owner.status === "ACTIVE" ? "Активний обліковий запис" : "Обліковий запис заблоковано"}</dd></div></dl></section>}
    {!admin && <><ProductQuality detail={detail} />{setupParams.get("setup") === "photos" && <Notice kind="info"><strong>Крок 5. Фото й публікація</strong><p>Чернетку збережено. Додайте фотографії, перевірте рекомендації та натисніть «Опублікувати».</p><a className="text-link" href="#product-photos">Перейти до фотографій ↓</a></Notice>}</>}
    {!admin && <div className="product-actions product-main-actions"><Link className="button button-secondary" to={`/seller/products/new?copy=${id}`} onClick={() => { const op = getProductOperation(`${user!.id}:create`); if (op.snapshot().phase === "confirmed") op.reconcile(); }}>Створити копію</Link><button className="button button-secondary" disabled={!writable || disabled || editingVariants} onClick={() => { setEditing(value => !value); setSuccess(false); }}>{editing ? "Скасувати редагування" : "Редагувати дані"}</button>{product.publicationStatus === "DRAFT" && <button className="button button-primary" disabled={!writable || disabled || editing || editingVariants} onClick={() => statusAction("publish")}>Опублікувати</button>}{product.publicationStatus === "ARCHIVED" && <button className="button button-primary" disabled={!writable || disabled || editing || editingVariants} onClick={() => statusAction("restore")}>Відновити публікацію</button>}{["DRAFT", "ACTIVE"].includes(product.publicationStatus) && <button className="button button-secondary" disabled={!writable || disabled || editing || editingVariants} onClick={() => statusAction("archive")}>До архіву</button>}</div>}
    <div id="product-information">{editing && !admin ? <ProductForm key={`${product.version}:${revision}`} detail={detail} disabled={!writable || disabled} onSave={body => action.run({ path: `/seller/products/${id}`, method: "PATCH", body, label: "Збереження даних товару" })} /> : <PrivateContent detail={detail} />}</div>
    {(!admin || product.hasVariants) && <ProductVariants key={`variants:${product.version}:${revision}`} detail={detail} action={action} writable={!admin && writable && !disabled && !editing} admin={admin} onEditing={setEditingVariants} />}
    {admin ? <><section className="panel product-section"><h2>Фотографії</h2><div className="product-gallery-read">{detail.images.map(image => <figure key={image.id}><PrivateImage path={image.previewPath} alt={image.altText || product.name} /><figcaption>{image.isPrimary ? "Основне фото" : "Фото"}{image.altText && ` · ${image.altText}`}</figcaption></figure>)}</div>{!detail.images.length && <p>Фотографій ще немає.</p>}</section>{["ACTIVE", "BLOCKED"].includes(product.publicationStatus) && <section className="panel product-section"><h2>{product.publicationStatus === "ACTIVE" ? "Блокування публікації" : "Розблокування публікації"}</h2><p>Комерційні дані змінює власник магазину. Рішення модератора зберігається в історії.</p><form onSubmit={moderate}><fieldset disabled={disabled} className="product-fieldset"><div className="field"><label htmlFor="product-moderation-reason">Причина рішення *</label><textarea id="product-moderation-reason" value={reason} onChange={event => setReason(event.target.value)} minLength={3} maxLength={1000} required rows={4} /></div>{reasonError && <Notice kind="error">{reasonError}</Notice>}<button className="button button-primary">{product.publicationStatus === "ACTIVE" ? "Заблокувати товар" : "Розблокувати товар"}</button></fieldset></form></section>}</> : <><div id="product-photos"><ProductGallery key={`gallery:${product.version}:${revision}`} detail={detail} action={action} scope={scope} writable={writable && !disabled && !editing && !editingVariants} /></div><div id="product-stock"><ProductInventory key={`inventory:${product.version}`} detail={detail} action={action} writable={writable && !disabled && !editing && !editingVariants} /></div></>}
    <History detail={detail} />
  </ProductPage>;
}

export function PublicProductPage() {
  const { productId = "" } = useParams(); return <PublicProduct key={productId} id={productId} />;
}
function PublicProduct({ id }: { id: string }) {
  const loader = useCallback(() => getPublicProduct(id), [id]); const resource = useProductResource(loader); const [selected, setSelected] = useState<string | null>(null);
  usePublicView(resource.data?.product.id === id && !resource.pending && !resource.error ? { eventType: "PRODUCT_VIEW", productId: id } : null);
  if (!resource.data) return <ProductPage title={resource.error ? "Товар недоступний" : "Товар"} back="/" backLabel="На головну"><ProductResourceState pending={resource.pending} error={resource.error} reload={() => { void resource.reload().catch(() => undefined); }} /></ProductPage>;
  const { product, images, store, category, attributes } = resource.data; const image = images.find(item => item.id === selected) || images.find(item => item.isPrimary) || images[0];
  const ownerId = "ownerId" in store && typeof store.ownerId === "string" ? store.ownerId : undefined;
  return <ProductPage title={product.name} back="/" backLabel="На головну"><nav aria-label="Категорія товару" className="product-breadcrumbs">{category.breadcrumbs.map(item => item.name).join(" / ")}</nav><div className="product-public-grid"><section aria-label="Фотографії товару" className="product-public-gallery">{image && <img className="product-public-main-image" src={image.url} alt={image.altText || product.name} />}<div className="product-public-thumbnails">{images.map((item, index) => <button key={item.id} aria-label={`Показати фото ${index + 1}`} aria-pressed={item.id === image?.id} onClick={() => setSelected(item.id)}><img src={item.url} alt={item.altText || `Фото ${index + 1}`} /></button>)}</div></section><section className="panel product-public-summary"><Link className="kicker text-link" to={`/store/${encodeURIComponent(store.slug)}`}>{store.name}</Link><h2>{product.name}</h2><p><a href="#product-reviews"><RatingLabel rating={product.rating} count={product.reviewCount} /></a></p><p><Link to={`/store/${encodeURIComponent(store.slug)}/reviews`}><RatingLabel rating={store.rating} count={store.reviewCount} label="Магазин" /></Link></p>{product.hasVariants ? <PublicVariantSelection detail={resource.data} /> : <><Price price={product.priceMinor} sale={product.salePriceMinor} />{product.discountPercent !== null && <span className="product-discount">−{product.discountPercent}%</span>}<p className={product.availability === "IN_STOCK" ? "product-in-stock" : "product-out-of-stock"}>{product.availability === "IN_STOCK" ? "Є в наявності" : "Немає в наявності"}</p><AddToCart key={product.id} productId={product.id} variantId={null} available={product.availability === "IN_STOCK"} availableQuantity={product.stockQuantity} /></>}<dl className="product-facts">{!product.hasVariants && <div><dt>Артикул</dt><dd>{product.sku || "Не вказано"}</dd></div>}<div><dt>Магазин</dt><dd><Link className="text-link" to={`/store/${encodeURIComponent(store.slug)}`}>{store.name}</Link></dd></div><div><dt>Категорія</dt><dd>{category.name}</dd></div></dl><ChatStartButton storeId={store.id} productId={product.id} /><FavoriteButton productId={product.id} />{!product.hasVariants && <ComparisonButton productId={product.id} categoryId={category.id} hasVariants={false} selectedVariantId={null} />}<ReportButton targetType="PRODUCT" targetId={product.id} {...(ownerId ? { authorId: ownerId } : {})} /></section></div><section className="panel product-section"><h2>Про товар</h2><Description html={product.description} /></section>{!!attributes.length && <section className="panel product-section"><h2>Характеристики</h2><dl className="product-facts">{attributes.map(attribute => <div key={attribute.attributeId}><dt>{attribute.name}</dt><dd>{attribute.displayValue}{attribute.unit && attribute.type !== "SELECT" && attribute.type !== "MULTISELECT" && ` ${attribute.unit}`}</dd></div>)}</dl></section>}<section className="panel product-section"><h2>Оплата й доставка</h2><p><strong>Оплата.</strong> Реальні гроші не списуються, дані банківської картки не потрібні. Ціна та наявність повторно перевіряються перед підтвердженням.</p><p>Доставку оформлюють окремо для кожного магазину. Перевізника, відділення або адресу для кур’єра ви вкажете під час оформлення. Вартість доставки не входить у суму товарів; одержувач сплачує її перевізнику окремо.</p><p>Після відправлення номер відстеження з’явиться у вашому замовленні. Підтверджуйте отримання лише після фактичного отримання товару.</p></section><ProductReviews productId={product.id} /><RelatedProducts productId={product.id} categoryId={category.id} categoryPath={category.path} /></ProductPage>;
}

