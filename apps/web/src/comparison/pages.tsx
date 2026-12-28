import { useEffect, useId, useState } from "react";
import { Link, useLocation } from "react-router-dom";
import { Columns3, ImageOff } from "lucide-react";
import type { ComparisonDetail, ComparisonItem } from "@marketplace/shared";
import { errorMessage, useAuth } from "../auth";
import { Loading, Notice } from "../components";
import { FavoriteButton } from "../favorites";
import { AddToCart } from "../cart";
import { formatMoney } from "../products/money";
import { comparisonStore, useComparison } from "./hooks";
import { comparisonHref, comparisonLoginHref, differentAttributes, parseComparisonCategory } from "./state";
import "./comparison.css";

function ProductColumn({ item, categoryId, disabled }: { item: ComparisonItem; categoryId: string; disabled: boolean }) {
  const product = item.product; const selectId = useId(); const [failedImage, setFailedImage] = useState(false);
  useEffect(() => { setFailedImage(false); }, [product?.image?.url]);
  const remove = <button type="button" className="inline-button comparison-remove" disabled={disabled}
    aria-label={product ? `Видалити ${product.name} з порівняння` : "Видалити недоступний товар з порівняння"}
    onClick={() => { void comparisonStore.run({ kind: "remove", categoryId, productId: item.productId }); }}>Видалити з порівняння</button>;
  if (!product) return <div className="comparison-product comparison-hidden"><ImageOff size={34} aria-hidden="true" /><h2>Товар зараз недоступний</h2>
    <p>Збережене місце залишається у списку. Якщо товар стане доступним, його дані з’являться після оновлення.</p>{remove}</div>;
  const purchasable = !disabled && item.state === "PUBLIC" && product.availability === "IN_STOCK" && (product.stockQuantity ?? 0) > 0 && (!product.hasVariants || !!product.selectedVariant);
  return <div className="comparison-product">
    <Link to={`/products/${product.id}`} className="comparison-photo">{product.image && !failedImage
      ? <img src={product.image.url} alt={product.image.altText || product.name} loading="lazy" onError={() => setFailedImage(true)} />
      : <ImageOff size={32} aria-label="Фото недоступне" />}</Link>
    <h2><Link to={`/products/${product.id}`}>{product.name}</Link></h2>
    <p><Link className="text-link" to={`/store/${encodeURIComponent(product.store.slug)}`}>{product.store.name}</Link></p>
    <p className="comparison-rating">Товар: {product.rating === null ? "немає оцінок" : `${product.rating.toFixed(1)} / 5`} ({product.reviewCount})</p>
    <p className="comparison-rating"><Link to={`/store/${encodeURIComponent(product.store.slug)}/reviews`}>Магазин: {product.store.rating === null ? "немає оцінок" : `${product.store.rating.toFixed(1)} / 5`} ({product.store.reviewCount})</Link></p>
    {product.hasVariants && <div className="comparison-variant"><label htmlFor={selectId}>Варіант для порівняння</label>
      <select id={selectId} value={product.selectedVariant?.id ?? ""} disabled={disabled || !product.variants.length} onChange={event => {
        if (event.target.value) void comparisonStore.run({ kind: "replace", categoryId, productId: item.productId, selectedVariantId: event.target.value, expectedSelectedVariantId: item.selectedVariantId });
      }}>
        {!product.selectedVariant && <option value="" disabled>Оберіть доступний варіант</option>}
        {product.variants.map(variant => <option value={variant.id} key={variant.id}>{variant.label}{variant.availability === "OUT_OF_STOCK" ? " — немає в наявності" : ""}</option>)}
      </select>
      {product.selectedVariant && <dl className="comparison-options">{product.selectedVariant.options.map((option, index) => <div key={`${option.name}-${index}`}><dt>{option.name}</dt><dd>{option.value}</dd></div>)}</dl>}
    </div>}
    {item.state === "VARIANT_UNAVAILABLE" && <p className="comparison-warning" role="status">Збережений варіант недоступний. Оберіть інший варіант явно.</p>}
    <div className="comparison-price">{product.effectivePriceMinor === null ? <span>Ціна недоступна</span> : <>
      {product.regularPriceMinor !== null && BigInt(product.regularPriceMinor) > BigInt(product.effectivePriceMinor) && <del>{formatMoney(product.regularPriceMinor)}</del>}
      <strong>{formatMoney(product.effectivePriceMinor)}</strong>{product.discountPercent !== null && product.discountPercent > 0 && <span>−{product.discountPercent}%</span>}
    </>}</div>
    <p>Артикул: {product.sku ?? "недоступний"}</p>
    <p>{product.availability === "IN_STOCK" ? `У наявності: ${product.stockQuantity} шт.` : product.availability === "OUT_OF_STOCK" ? "Немає в наявності" : "Пропозиція недоступна"}</p>
    <div className="comparison-product-actions"><FavoriteButton productId={product.id} disabled={disabled} />
      <AddToCart productId={product.id} variantId={product.hasVariants ? item.selectedVariantId : null} available={purchasable} availableQuantity={product.stockQuantity} compact />{remove}</div>
  </div>;
}

function ComparisonTable({ detail, onlyDifferences, disabled }: { detail: ComparisonDetail; onlyDifferences: boolean; disabled: boolean }) {
  const differences = new Set(differentAttributes(detail.attributes, detail.items).map(a => a.id));
  const attributes = onlyDifferences ? differentAttributes(detail.attributes, detail.items) : detail.attributes;
  const visibleCount = detail.items.filter(item => item.product !== null).length;
  return <>
    {onlyDifferences && visibleCount < 2 && <Notice kind="warning">Для пошуку відмінностей потрібні щонайменше два доступні товари. Недоступні товари не враховуються.</Notice>}
    {onlyDifferences && visibleCount >= 2 && !attributes.length && <p role="status">Порівнювані характеристики доступних товарів однакові.</p>}
    <div className="comparison-scroll" role="region" tabIndex={0} aria-label="Таблиця порівняння товарів. Прокручуйте горизонтально та вертикально. Назви й фото залишаються зверху.">
      <table className="comparison-table"><caption>До чотирьох товарів однієї категорії; ціни та наявність актуальні на час оновлення.</caption>
        <thead><tr className="comparison-pinned"><th scope="col">Характеристики<span className="comparison-unit">Відмінності виділено кольором</span></th>{detail.items.map(item => <th scope="col" key={item.productId}>{item.product ? <Link to={`/products/${item.product.id}`}>{item.product.image && <img src={item.product.image.url} alt="" />}<span>{item.product.name}</span></Link> : "Товар недоступний"}</th>)}</tr><tr><th scope="col" className="comparison-row-label">Товар і пропозиція</th>{detail.items.map(item => <th scope="col" key={item.productId}><ProductColumn item={item} categoryId={detail.categoryId} disabled={disabled} /></th>)}</tr></thead>
        <tbody>{attributes.map(attribute => <tr key={attribute.id} className={differences.has(attribute.id) ? "comparison-difference" : undefined}><th scope="row">{attribute.name}{attribute.unit && <span className="comparison-unit">, {attribute.unit}</span>}</th>
          {detail.items.map(item => <td key={item.productId}>{item.product === null ? <span aria-label="Товар недоступний">—</span> : attribute.values[item.productId]?.displayValue ?? <span aria-label="Значення не вказано">—</span>}</td>)}
        </tr>)}</tbody>
      </table>
    </div>
    {!onlyDifferences && !detail.attributes.length && <p role="status">Для цієї категорії немає доступних характеристик для порівняння.</p>}
  </>;
}

export function ComparisonPage() {
  const auth = useAuth(); const state = useComparison(); const location = useLocation(); const [onlyDifferences, setOnlyDifferences] = useState(false);
  let categoryId: string | null = null; let queryError: string | null = null;
  try { categoryId = parseComparisonCategory(location.search); } catch (error) { queryError = error instanceof Error ? error.message : "Перевірте адресу."; }
  useEffect(() => { comparisonStore.setPage(categoryId, !queryError); return () => comparisonStore.setPage(null, false); }, [categoryId, queryError]);
  const blocked = auth.user?.status === "BLOCKED" || state.denied;
  const detail = (!categoryId || categoryId === state.categoryId) ? state.detail : null;
  const disabled = state.pending || state.status !== "ready";
  return <main className="catalog-page comparison-page"><div className="catalog-heading"><div><span className="kicker">ВАШ ВИБІР</span><h1>Порівняння товарів</h1><p>До 4 товарів у кожній категорії, з різних магазинів.</p></div>
    {auth.status === "authenticated" && !blocked && <p role="status">Усього товарів: <strong>{state.count ?? "уточнюємо…"}</strong></p>}</div>
    {blocked ? <Notice kind="warning">Порівняння недоступне для цього облікового запису.</Notice>
      : auth.status === "anonymous" ? <Notice kind="warning">Увійдіть, щоб переглядати власні списки. <Link className="text-link" to={comparisonLoginHref(location)}>Увійти</Link></Notice>
      : auth.status === "unavailable" ? <Notice kind="error">Не вдалося перевірити сесію. <Link className="text-link" to={comparisonLoginHref(location)}>Увійти знову</Link></Notice>
      : queryError ? <Notice kind="error">{queryError} <Link to="/compare" className="text-link">Відкрити порівняння</Link></Notice>
      : <>
        <div className="comparison-toolbar"><div className="comparison-modes" role="group" aria-label="Режим порівняння характеристик">
          <button type="button" className="button button-secondary" aria-pressed={!onlyDifferences} onClick={() => setOnlyDifferences(false)}>Усі характеристики</button>
          <button type="button" className="button button-secondary" aria-pressed={onlyDifferences} onClick={() => setOnlyDifferences(true)}>Тільки відмінності</button>
        </div>
          <button type="button" className="button button-secondary" disabled={state.pending || state.status === "loading"} onClick={() => { void comparisonStore.refresh(true); }}>Оновити</button>
          {detail && detail.items.length > 0 && <button type="button" className="inline-button" disabled={disabled} onClick={() => { void comparisonStore.run({ kind: "clear", categoryId: detail.categoryId }); }}>Очистити цю категорію</button>}
        </div>
        {!!state.operationError && <Notice kind="error"><p>{errorMessage(state.operationError)}</p><p>Перевірте оновлений стан перед новою дією. Зміни не повторюються автоматично.</p></Notice>}
        {state.index && state.index.lists.length > 0 && <nav className="comparison-tabs" aria-label="Категорії порівняння">{state.index.lists.map((list, index) => <Link to={comparisonHref(list.categoryId)} key={list.categoryId} aria-current={list.categoryId === state.categoryId ? "page" : undefined}>{list.category?.name ?? `Недоступна категорія ${index + 1}`} <span>({list.count})</span></Link>)}</nav>}
        {state.status === "error" ? <Notice kind="error"><p>{errorMessage(state.error)}</p><button className="button button-secondary" type="button" onClick={() => { void comparisonStore.refresh(true); }}>Спробувати ще раз</button></Notice>
          : state.status === "idle" || state.status === "loading" && !detail ? <Loading>Завантажуємо порівняння…</Loading>
          : <>
            {(state.pending || state.status === "loading") && <p role="status">Оновлюємо актуальні товари…</p>}
            {detail?.unavailable && <Notice kind="warning">Ця категорія зараз недоступна. Збережені товари можна видалити або очистити категорію.</Notice>}
            {detail && detail.items.length > 0 ? <ComparisonTable detail={detail} onlyDifferences={onlyDifferences} disabled={disabled} />
              : <section className="catalog-empty"><Columns3 size={34} aria-hidden="true" /><h2>У цій категорії немає товарів для порівняння</h2><p>Додайте товари з каталогу. Для товару з варіантами спочатку оберіть потрібний варіант на його сторінці.</p><Link className="button button-primary" to="/catalog">Переглянути каталог</Link></section>}
          </>}
      </>}
  </main>;
}
