import type { PublicCollection } from "@marketplace/shared";
import { usePublicView } from "../analytics-events";
import { StoreMedia } from "../storefront/media";
import { RatingLabel } from "../reviews/common";
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { ArrowRight, ChevronLeft, ChevronRight, ImageOff, Search, SlidersHorizontal, X } from "lucide-react";
import { ApiError, errorMessage } from "../auth";
import { flattenCategories, type PublicCategoryNode } from "../category-client";
import { Loading, Notice } from "../components";
import { AddToCart } from "../cart";
import { FavoriteButton } from "../favorites/button";
import { ComparisonButton } from "../comparison";
import { formatMoney, moneyInput } from "../products/money";
import { getCatalog, getScopedCatalog, getCatalogSchema, getCatalogTree } from "./client";
import { catalogHref, categoryHref, clearCatalogFilters, filterableAttributes, normalizeDecimal, parseCatalogState, parseStoreCatalogState, scopedCategoryHref, priceInputToMinor, serializeCatalogState, validateSchemaFilters } from "./state";
import type { AttributeFilter, CatalogCard, CatalogQuery, CatalogResult, CatalogSchema, CatalogScope, CatalogRouteScope } from "./types";
import "./catalog.css";
import "./enhancements.css";
import "./category-navigation.css";
import { CategoryNavigation } from "./category-navigation";

function FilterForm({ query, schema, onApply, onClear, prefix }: { query: CatalogQuery; schema: CatalogSchema | null; onApply: (query: CatalogQuery) => void; onClear: () => void; prefix: string }) {
  const [error, setError] = useState<string | null>(null); const facets = schema ? filterableAttributes(schema) : [];
  const apply = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault(); const data = new FormData(event.currentTarget);
    try {
      const attributes: AttributeFilter[] = [];
      for (const facet of facets) {
        if (facet.type === "TEXT") {
          const value = String(data.get(`text[${facet.id}]`) || "").trim();
          if (value) attributes.push({ attributeId: facet.id, kind: "text", value });
        } else if (facet.type === "SELECT" || facet.type === "MULTISELECT") {
          const optionIds = data.getAll(`attr[${facet.id}]`).map(String);
          if (optionIds.length) attributes.push({ attributeId: facet.id, kind: "options", optionIds });
        } else if (facet.type === "NUMBER") {
          const min = String(data.get(`min[${facet.id}]`) || "").trim(); const max = String(data.get(`max[${facet.id}]`) || "").trim();
          if (min || max) attributes.push({ attributeId: facet.id, kind: "number", min: min ? normalizeDecimal(min.replace(",", ".")) : null, max: max ? normalizeDecimal(max.replace(",", ".")) : null });
        } else if (facet.type === "BOOLEAN") {
          const value = data.get(`bool[${facet.id}]`);
          if (value === "true" || value === "false") attributes.push({ attributeId: facet.id, kind: "boolean", value: value === "true" });
        }
      }
      const next = parseCatalogState(serializeCatalogState({ ...query, page: 1, attributes,
        priceFromMinor: priceInputToMinor(String(data.get("priceFrom") || "")), priceToMinor: priceInputToMinor(String(data.get("priceTo") || "")),
        productRatingMin: data.get("productRatingMin") ? Number(data.get("productRatingMin")) : null,
        storeRatingMin: data.get("storeRatingMin") ? Number(data.get("storeRatingMin")) : null,
        inStock: data.has("inStock"), sale: data.has("sale") }));
      validateSchemaFilters(next, schema); setError(null); onApply(next);
    } catch (failure) { setError(failure instanceof Error ? failure.message : "Перевірте обрані фільтри."); }
  };
  return <form className="catalog-filter-form" onSubmit={apply}>
    <fieldset><legend>Ціна, грн</legend><div className="catalog-range"><label htmlFor={`${prefix}-from`}>Від<input id={`${prefix}-from`} name="priceFrom" inputMode="decimal" placeholder="0" defaultValue={query.priceFromMinor === null ? "" : moneyInput(query.priceFromMinor)} /></label><span aria-hidden="true">—</span><label htmlFor={`${prefix}-to`}>До<input id={`${prefix}-to`} name="priceTo" inputMode="decimal" placeholder="Без межі" defaultValue={query.priceToMinor === null ? "" : moneyInput(query.priceToMinor)} /></label></div></fieldset>
    <fieldset><legend>Пропозиції</legend><label className="catalog-check"><input type="checkbox" name="inStock" defaultChecked={query.inStock} />Лише в наявності</label><label className="catalog-check"><input type="checkbox" name="sale" defaultChecked={query.sale} />Зі знижкою</label></fieldset>
    <fieldset><legend>Оцінки покупців</legend>{([['productRatingMin', 'Рейтинг товару'], ['storeRatingMin', 'Рейтинг магазину']] as const).map(([key, label]) => <label key={key} htmlFor={`${prefix}-${key}`}>{label}<select id={`${prefix}-${key}`} name={key} defaultValue={query[key] ?? ""}><option value="">Будь-який рейтинг</option>{[1, 2, 3, 4, 5].map(value => <option key={value} value={value}>{value} ★ і вище</option>)}</select></label>)}</fieldset>
    {!!facets.length && <h3 className="catalog-characteristics-title">Характеристики · {schema?.category.name}</h3>}
    {facets.map(facet => {
      const selected = query.attributes.find(filter => filter.attributeId === facet.id); const label = `${facet.name}${facet.unit ? `, ${facet.unit}` : ""}`;
      return <fieldset className="catalog-attribute-field" key={facet.id}><legend>{label}</legend>
        {facet.type === "TEXT" && <><label className="catalog-sr-only" htmlFor={`${prefix}-text-${facet.id}`}>{label}</label><input className="catalog-text-filter" id={`${prefix}-text-${facet.id}`} name={`text[${facet.id}]`} maxLength={200} placeholder="Введіть значення…" defaultValue={selected?.kind === "text" ? selected.value : ""} /><small className="catalog-text-hint">Пошук за частиною значення, без урахування регістру.</small></>}
        {(facet.type === "SELECT" || facet.type === "MULTISELECT") && <div className="catalog-option-list">{facet.options.map(option => <label className="catalog-check" key={option.id}><input name={`attr[${facet.id}]`} type="checkbox" value={option.id} defaultChecked={selected?.kind === "options" && selected.optionIds.includes(option.id)} />{option.label}</label>)}{facet.options.length === 0 && <p className="catalog-hint">Немає доступних значень.</p>}</div>}
        {facet.type === "NUMBER" && <div className="catalog-range"><label htmlFor={`${prefix}-min-${facet.id}`}>Від<input id={`${prefix}-min-${facet.id}`} name={`min[${facet.id}]`} inputMode="decimal" defaultValue={selected?.kind === "number" ? selected.min ?? "" : ""} /></label><span aria-hidden="true">—</span><label htmlFor={`${prefix}-max-${facet.id}`}>До<input id={`${prefix}-max-${facet.id}`} name={`max[${facet.id}]`} inputMode="decimal" defaultValue={selected?.kind === "number" ? selected.max ?? "" : ""} /></label></div>}
        {facet.type === "BOOLEAN" && <><label className="catalog-sr-only" htmlFor={`${prefix}-bool-${facet.id}`}>{label}</label><select id={`${prefix}-bool-${facet.id}`} name={`bool[${facet.id}]`} defaultValue={selected?.kind === "boolean" ? String(selected.value) : ""}><option value="">Будь-яке значення</option><option value="true">Так</option><option value="false">Ні</option></select></>}
      </fieldset>;
    })}
    {!schema && <p className="catalog-hint">Оберіть кінцеву категорію, щоб побачити фільтри її характеристик.</p>}
    {schema && !facets.length && <p className="catalog-hint">У цій категорії поки немає додаткових фільтрів.</p>}
    {!!facets.some(facet => facet.type === "SELECT" || facet.type === "MULTISELECT") && <p className="catalog-hint">Кілька значень однієї характеристики — будь-яке з них. Різні характеристики застосовуються разом.</p>}
    {error && <Notice kind="error">{error}</Notice>}
    <div className="catalog-filter-actions"><button className="button button-primary" type="submit">Застосувати</button><button className="inline-button" type="button" onClick={onClear}>Скинути фільтри</button></div>
  </form>;
}

function FilterDialog({ open, onClose, children }: { open: boolean; onClose: () => void; children: ReactNode }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = dialog.current; if (!element) return;
    if (open && !element.open) element.showModal();
    if (!open && element.open) element.close();
    if (!open) return;
    const previous = document.body.style.overflow; document.body.style.overflow = "hidden";
    return () => { document.body.style.overflow = previous; };
  }, [open]);
  return <dialog ref={dialog} className="catalog-filter-dialog" aria-labelledby="catalog-dialog-title" onCancel={onClose} onClose={onClose} onClick={event => { if (event.target === event.currentTarget) onClose(); }}><div className="catalog-filter-dialog-body"><div className="catalog-filter-heading"><h2 id="catalog-dialog-title">Фільтри</h2><button type="button" className="catalog-icon-button" onClick={onClose} aria-label="Закрити фільтри" autoFocus><X size={22} aria-hidden="true" /></button></div>{children}</div></dialog>;
}

export function ProductCatalogCard({ item }: { item: CatalogCard }) {
  const [failedImage, setFailedImage] = useState(false); const price = item.price; const unavailable = item.availability === "OUT_OF_STOCK";
  const cheapestUnavailable = item.hasVariants && !unavailable && price.minMinor !== null && price.representativeStockQuantity === 0;
  const destination = `/products/${encodeURIComponent(item.id)}`;
  const discounted = price.discountPercent !== null && price.minMinor !== null && price.representativeRegularMinor !== null && BigInt(price.minMinor) < BigInt(price.representativeRegularMinor);
  return <article className={`catalog-card${unavailable ? " catalog-card-unavailable" : ""}`}>
    <Link className="catalog-card-image" to={destination} aria-label={`Переглянути ${item.name}`}>
      {item.image && !failedImage ? <img src={item.image.url} alt={item.image.altText || item.name} loading="lazy" decoding="async" onError={() => setFailedImage(true)} /> : <span className="catalog-image-missing"><ImageOff size={30} aria-hidden="true" /><span>Фото недоступне</span></span>}
      {discounted && <span className="catalog-sale-badge">{price.discountPercent === 0 ? "Знижка <1%" : `−${price.discountPercent}%`}</span>}
    </Link>
    <div className="catalog-card-body"><p className="catalog-card-store"><Link to={`/store/${encodeURIComponent(item.store.slug)}`}>{item.store.name}</Link></p><h2><Link to={destination}>{item.name}</Link></h2><p className="catalog-card-category">{item.category.name}</p>
      <p className="catalog-card-reviews"><RatingLabel rating={item.rating} count={item.reviewCount} /></p><p className="catalog-card-reviews"><Link to={`/store/${encodeURIComponent(item.store.slug)}/reviews`}><RatingLabel rating={item.store.rating} count={item.store.reviewCount} label="Магазин" /></Link></p>
      <div className="catalog-card-offer">{discounted && <del className="catalog-card-regular" aria-label="Звичайна ціна показаного варіанта">{formatMoney(price.representativeRegularMinor!)}</del>}<p className="catalog-card-price">{price.minMinor === null ? "Ціна недоступна" : <>{price.isFrom ? "Від " : ""}{formatMoney(price.minMinor)}</>}</p>
        <p className={`catalog-card-stock ${unavailable ? "unavailable" : "available"}`}>{unavailable ? "Немає в наявності" : item.hasVariants ? "Є варіанти в наявності" : "В наявності"}</p>
        {cheapestUnavailable && <p className="catalog-price-caution">Найдешевший варіант відсутній. Оберіть доступний варіант і перевірте його ціну.</p>}
        {item.hasVariants && !cheapestUnavailable && <p className="catalog-card-variant-note">Ціна й наявність — для варіантів, що відповідають фільтрам.</p>}
      </div>
      <Link className={`button ${unavailable ? "button-secondary" : "button-primary"} catalog-card-action`} to={destination}>{unavailable ? "Деталі товару" : item.hasVariants ? "Обрати варіант" : "Переглянути товар"}<ArrowRight size={15} aria-hidden="true" /></Link>
      {!item.hasVariants && !unavailable && <AddToCart productId={item.id} variantId={null} available compact />}
      <FavoriteButton productId={item.id} compact />
      <ComparisonButton productId={item.id} categoryId={item.category.id} hasVariants={item.hasVariants} compact />
    </div>
  </article>;
}

function FilterChips({ query, schema, onChange }: { query: CatalogQuery; schema: CatalogSchema | null; onChange: (query: CatalogQuery) => void }) {
  const chips: { key: string; label: string; next: CatalogQuery }[] = [];
  const add = (key: string, label: string, patch: Partial<CatalogQuery>) => chips.push({ key, label, next: { ...query, ...patch, page: 1 } });
  if (query.priceFromMinor !== null) add("priceFrom", `Від ${formatMoney(query.priceFromMinor)}`, { priceFromMinor: null });
  if (query.priceToMinor !== null) add("priceTo", `До ${formatMoney(query.priceToMinor)}`, { priceToMinor: null });
  if (query.productRatingMin !== null) add("productRating", `Товар: від ${query.productRatingMin} ★`, { productRatingMin: null });
  if (query.storeRatingMin !== null) add("storeRating", `Магазин: від ${query.storeRatingMin} ★`, { storeRatingMin: null });
  if (query.inStock) add("inStock", "В наявності", { inStock: false }); if (query.sale) add("sale", "Зі знижкою", { sale: false });
  for (const filter of query.attributes) {
    const facet = schema?.attributes.find(attribute => attribute.id === filter.attributeId); const title = facet?.name || "Характеристика";
    const remove = query.attributes.filter(attribute => attribute.attributeId !== filter.attributeId);
    if (filter.kind === "options") for (const optionId of filter.optionIds) {
      const remaining = filter.optionIds.filter(id => id !== optionId);
      add(optionId, `${title}: ${facet?.options.find(option => option.id === optionId)?.label || "Обране значення"}`, { attributes: remaining.length ? [...remove, { ...filter, optionIds: remaining }] : remove });
    } else if (filter.kind === "text") add(filter.attributeId, `${title}: ${filter.value}`, { attributes: remove });
    else if (filter.kind === "boolean") add(filter.attributeId, `${title}: ${filter.value ? "так" : "ні"}`, { attributes: remove });
    else {
      if (filter.min !== null) add(`min-${filter.attributeId}`, `${title}: від ${filter.min}${facet?.unit ? ` ${facet.unit}` : ""}`, { attributes: filter.max !== null ? [...remove, { ...filter, min: null }] : remove });
      if (filter.max !== null) add(`max-${filter.attributeId}`, `${title}: до ${filter.max}${facet?.unit ? ` ${facet.unit}` : ""}`, { attributes: filter.min !== null ? [...remove, { ...filter, max: null }] : remove });
    }
  }
  if (!chips.length) return null;
  return <div className="catalog-chips" aria-label="Застосовані фільтри">{chips.map(chip => <button type="button" key={chip.key} onClick={() => onChange(chip.next)} aria-label={`Прибрати фільтр: ${chip.label}`}><span>{chip.label}</span><X size={13} aria-hidden="true" /></button>)}<button className="catalog-chips-clear" type="button" onClick={() => onChange(clearCatalogFilters(query))}>Скинути всі</button></div>;
}

function Pagination({ query, result, pathname }: { query: CatalogQuery; result: CatalogResult; pathname: string }) {
  const { page, totalPages } = result.pagination; if (!totalPages) return null;
  const pages = [...new Set([1, page - 1, page, page + 1, totalPages])].filter(number => number >= 1 && number <= totalPages).sort((a, b) => a - b);
  return <nav className="catalog-pagination" aria-label="Сторінки каталогу">
    {page > 1 && <Link className="catalog-page-arrow" to={catalogHref(pathname, { ...query, page: Math.min(page - 1, totalPages) })} aria-label="Попередня сторінка"><ChevronLeft size={18} aria-hidden="true" /></Link>}
    {pages.map((number, index) => <span key={number}>{index > 0 && number - pages[index - 1]! > 1 && <span className="catalog-page-ellipsis" aria-hidden="true">…</span>}<Link to={catalogHref(pathname, { ...query, page: number })} aria-label={`Сторінка ${number}`} aria-current={number === page ? "page" : undefined}>{number}</Link></span>)}
    {page < totalPages && <Link className="catalog-page-arrow" to={catalogHref(pathname, { ...query, page: page + 1 })} aria-label="Наступна сторінка"><ChevronRight size={18} aria-hidden="true" /></Link>}
  </nav>;
}

type LoadedCatalog = { key: string; query: CatalogQuery; result: CatalogResult; schema: CatalogSchema | null; tree: PublicCategoryNode[]; collection: PublicCollection | null };

export function CatalogPage({ scope, routeScope, onContext }: { scope?: CatalogScope; routeScope?: CatalogRouteScope; onContext?: (context: CatalogResult["context"]) => void }) {
  const location = useLocation(); const navigate = useNavigate(); const [loaded, setLoaded] = useState<LoadedCatalog | null>(null);
  const [failure, setFailure] = useState<{ key: string; error: unknown } | null>(null); const [reload, setReload] = useState(0); const [filtersOpen, setFiltersOpen] = useState(false); const [filterRevision, setFilterRevision] = useState(0);
  const requestKey = `${location.pathname}${location.search}|${scope?.storeId || ""}|${scope?.collectionId || ""}|${routeScope?.storeSlug || ""}|${routeScope?.collectionSlug || ""}|${reload}`;
  useEffect(() => {
    const controller = new AbortController(); setFiltersOpen(false);
    const load = async () => {
      const { items: tree } = await getCatalogTree(controller.signal); let routeCategoryId: string | null = null;
      const categories = flattenCategories(tree);
      if (location.pathname.startsWith("/catalog/")) {
        const path = location.pathname.slice("/catalog/".length).split("/").map(part => decodeURIComponent(part)).join("/");
        if (path) {
          const category = categories.find(({ node }) => node.path === path)?.node;
          if (!category) throw new ApiError(404, "RESOURCE_NOT_FOUND", "Такої категорії немає або вона більше не доступна.");
          routeCategoryId = category.id;
        }
      }
      const query = routeScope ? parseStoreCatalogState(location.search) : parseCatalogState(location.search, routeCategoryId, scope?.storeId ? { storeId: scope.storeId, ...(scope.collectionId ? { collectionId: scope.collectionId } : {}) } : undefined);
      const category = query.categoryId ? categories.find(({ node }) => node.id === query.categoryId)?.node : null;
      if (query.categoryId && !category) throw new ApiError(404, "RESOURCE_NOT_FOUND", "Обрана категорія більше не доступна.");
      const schema = category?.isLeaf ? await getCatalogSchema(category.id, controller.signal) : null;
      validateSchemaFilters(query, schema);
      const scoped = routeScope ? await getScopedCatalog(routeScope, query, controller.signal) : null;
      const result = scoped?.catalog ?? await getCatalog(query, controller.signal);
      if (!controller.signal.aborted) onContext?.(result.context);
      if (!controller.signal.aborted) { setLoaded({ key: requestKey, result, query, schema, tree, collection: scoped?.collection ?? null }); setFailure(null); }
    };
    void load().catch(error => { if (!controller.signal.aborted) setFailure({ key: requestKey, error }); });
    return () => controller.abort();
  }, [location.pathname, location.search, scope?.storeId, scope?.collectionId, routeScope?.storeSlug, routeScope?.collectionSlug, requestKey, onContext]);
  useEffect(() => { document.title = `${location.pathname === "/search" ? "Пошук товарів" : "Каталог"} — Крам`; }, [location.pathname]);
  const current = loaded?.key === requestKey ? loaded : null; const error = failure?.key === requestKey ? failure.error : null;
  usePublicView(routeScope && current?.result.context.store && !error ? { eventType: "STORE_VIEW", storeId: current.result.context.store.id } : null);
  const update = (query: CatalogQuery) => { setFiltersOpen(false); setFilterRevision(value => value + 1); navigate(catalogHref(location.pathname, query)); };
  if (error) return <main className="catalog-page catalog-state"><span className="kicker">КАТАЛОГ</span><h1>Не вдалося відкрити товари</h1><Notice kind="error">{error instanceof Error && !(error instanceof ApiError) ? error.message : errorMessage(error)}</Notice><p>Параметри адреси збережено. Перевірте їх або повторіть запит.</p><div className="session-actions"><button className="button button-primary" onClick={() => setReload(value => value + 1)}>Спробувати ще раз</button><Link className="button button-secondary" to="/catalog">Відкрити загальний каталог</Link></div></main>;
  if (!current) return <main className="catalog-page catalog-state"><span className="kicker">КАТАЛОГ</span><h1>Знаходимо ваші речі</h1><Loading>Завантажуємо категорії та товари…</Loading></main>;
  const { query, result, schema, tree } = current; const context = result.context; const category = context.category;
  const title = context.collection?.name || category?.name || (query.q ? "Результати пошуку" : "Каталог товарів");
  const categories = flattenCategories(tree);
  const filterKey = `${serializeCatalogState(query)}|${filterRevision}`; const total = result.pagination.total;
  const categoryLink = (path: string | null) => routeScope ? scopedCategoryHref(location.pathname, path ? categories.find(({ node }) => node.path === path)?.node.id ?? null : null, query) : categoryHref(path, query);
  const reset = () => update(clearCatalogFilters(query));
  const counts = new Intl.NumberFormat("uk-UA");
  return <main className="catalog-page">
    <nav className="catalog-breadcrumbs" aria-label="Навігаційний шлях"><Link to="/">Головна</Link><ChevronRight size={13} aria-hidden="true" />{category ? <Link to={categoryLink(null)}>Каталог</Link> : <span aria-current="page">{query.q ? "Пошук" : "Каталог"}</span>}{context.breadcrumbs.map(crumb => <span key={crumb.id}><ChevronRight size={13} aria-hidden="true" />{crumb.id === category?.id ? <span aria-current="page">{crumb.name}</span> : <Link to={categoryLink(crumb.path)}>{crumb.name}</Link>}</span>)}</nav>
    <header className="catalog-heading"><div><span className="kicker">РЕЧІ ВІД НЕЗАЛЕЖНИХ МАГАЗИНІВ</span><h1>{title}</h1>{query.q ? <p>За запитом <strong>«{query.q}»</strong>{category ? ` у категорії «${category.name}»` : ""}</p> : <p>Обирайте за тим, що має значення для вас.</p>}{context.store && <p className="catalog-scope">Магазин: <strong>{context.store.name}</strong>{context.collection && <> · Добірка: <strong>{context.collection.name}</strong></>}</p>}</div><span className="catalog-heading-count">Товарів: <strong>{counts.format(total)}</strong></span></header>
    {current.collection && <div className="sf-public-collection-intro">{current.collection.image && <StoreMedia image={current.collection.image} />}<p className="sf-plain-text">{current.collection.description}</p>{current.collection.suggestedCategoryId && !query.categoryId && <button type="button" className="button button-secondary" onClick={() => update({ ...query, categoryId: current.collection!.suggestedCategoryId, attributes: [], page: 1 })}>Показати фільтри спільної категорії</button>}</div>}
    {query.q && <p className="catalog-search-note">Пошук збігу фрази в назві, характеристиках, категорії, описі та назві магазину.</p>}
    <CategoryNavigation tree={tree} context={context} selectedId={query.categoryId} href={categoryLink} allStoresHref={catalogHref("/catalog", { ...query, storeId: null, collectionId: null, categoryId: null, attributes: [], page: 1 })} />
    {!schema && <div className="catalog-filter-context"><strong>Хочете порівняти конкретні характеристики?</strong>Оберіть підкатегорію — з’являться її матеріали, розміри та інші параметри.<div>{categories.filter(({ node }) => node.isLeaf && (context.categoryNavigation ?? []).some(c => c.id === node.id && c.count > 0) && (!category || node.path.startsWith(category.path + "/"))).map(({ node }) => <Link key={node.id} to={categoryLink(node.path)}>{node.name}</Link>)}</div></div>}
    <div className="catalog-layout"><aside className="catalog-sidebar" aria-label="Фільтри товарів"><div className="catalog-filter-heading"><h2>Фільтри</h2><SlidersHorizontal size={18} aria-hidden="true" /></div><FilterForm key={`desktop-${filterKey}`} query={query} schema={schema} onApply={update} onClear={reset} prefix="catalog-desktop" /></aside>
      <section className="catalog-results" aria-label="Товари"><div className="catalog-toolbar"><button className="button button-secondary catalog-mobile-filter" type="button" onClick={() => setFiltersOpen(true)} aria-haspopup="dialog"><SlidersHorizontal size={17} aria-hidden="true" />Фільтри{query.attributes.length + Number(query.inStock) + Number(query.sale) + Number(query.priceFromMinor !== null) + Number(query.priceToMinor !== null) + Number(query.productRatingMin !== null) + Number(query.storeRatingMin !== null) > 0 && <span className="catalog-filter-dot" aria-label="Є активні фільтри" />}</button><span className="catalog-scope-label">{context.store ? "Товари цього магазину" : "Товари всіх магазинів"}</span><div className="catalog-sort"><label htmlFor="catalog-sort">Сортування</label><select id="catalog-sort" value={query.sort} onChange={event => update({ ...query, sort: event.target.value as CatalogQuery["sort"], page: 1 })}>{query.q && <option value="relevance">За релевантністю</option>}<option value="newest">Спочатку нові</option><option value="price_asc">Від дешевих до дорогих</option><option value="price_desc">Від дорогих до дешевих</option><option value="rating_desc">За рейтингом товару</option></select></div></div>
        <FilterChips query={query} schema={schema} onChange={update} />
        <p className="catalog-result-count" role="status">{total ? <>Знайдено: {counts.format(total)} · Сторінка {result.pagination.page} з {result.pagination.totalPages} · До 24 товарів на сторінці</> : "За цими умовами товарів не знайдено"}</p>
        {result.items.length ? <div className="catalog-grid">{result.items.map(item => <ProductCatalogCard key={item.id} item={item} />)}</div> : <div className="catalog-empty"><Search size={32} aria-hidden="true" /><h2>{total ? "На цій сторінці немає товарів" : "Поки без збігів"}</h2><p>{total ? "Перейдіть до першої сторінки, щоб переглянути знайдені товари." : "Змініть запит або приберіть частину фільтрів. Категорія та пошуковий запит залишаться після скидання фільтрів."}</p>{total ? <Link className="button button-primary" to={catalogHref(location.pathname, { ...query, page: 1 })}>На першу сторінку</Link> : <button type="button" className="button button-secondary" onClick={reset}>Скинути фільтри</button>}</div>}
        <Pagination query={query} result={result} pathname={location.pathname} />
      </section>
    </div>
    <FilterDialog open={filtersOpen} onClose={() => setFiltersOpen(false)}>{filtersOpen && <FilterForm key={`mobile-${filterKey}`} query={query} schema={schema} onApply={update} onClear={reset} prefix="catalog-mobile" />}</FilterDialog>
  </main>;
}



