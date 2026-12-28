import { useCallback, useState } from "react";
import { Link } from "react-router-dom";
import { ArrowRight, ImageOff } from "lucide-react";
import { getPublicProduct, publicRequest } from "./products/client";
import { useProductResource } from "./products/shared";
import { formatMoney } from "./products/money";
import type { PublicProductDetail } from "./products/types";
import type { CatalogResult } from "./catalog/types";

async function loadComparison(): Promise<PublicProductDetail[] | null> {
  let catalog: CatalogResult;
  try { catalog = await publicRequest<CatalogResult>("/stores/zelena-polychka/products?sort=newest&page=1"); }
  catch { catalog = await publicRequest<CatalogResult>("/products?sort=newest&page=1"); }
  const candidates = catalog.items.filter(item => !item.hasVariants && item.image);
  const first = candidates.find(item => candidates.some(other => other.id !== item.id && other.category.id === item.category.id));
  if (!first) return null;
  const second = candidates.find(item => item.id !== first.id && item.category.id === first.category.id)!;
  const pair = await Promise.all([getPublicProduct(first.id), getPublicProduct(second.id)]);
  return pair.every(item => !item.product.hasVariants && item.category.id === pair[0]!.category.id) ? pair : null;
}
function ComparisonPhoto({ detail }: { detail: PublicProductDetail }) {
  const [failed, setFailed] = useState(false); const photo = detail.images.find(image => image.isPrimary) || detail.images[0];
  return <Link to={`/products/${detail.product.id}`} className="hm-live-photo" aria-label={`Переглянути ${detail.product.name}`}>{photo && !failed ? <img src={photo.url} alt={photo.altText || detail.product.name} loading="lazy" onError={() => setFailed(true)} /> : <ImageOff size={32} aria-label="Фото недоступне" />}</Link>;
}
export function HomeComparison() {
  const resource = useProductResource(useCallback(loadComparison, [])); const [onlyDifferences, setOnlyDifferences] = useState(false);
  const pair = resource.error ? null : resource.data;
  const attributes = pair ? [...new Map(pair.flatMap(item => item.attributes).map(attribute => [attribute.attributeId, attribute])).values()].slice(0, 6) : [];
  const rows = pair ? [
    { id: "price", name: "Ціна", values: pair.map(item => formatMoney(item.product.effectivePriceMinor)) },
    ...attributes.map(attribute => ({ id: attribute.attributeId, name: attribute.name, values: pair.map(item => {
      const value = item.attributes.find(candidate => candidate.attributeId === attribute.attributeId);
      return value ? `${value.displayValue}${value.unit && !["SELECT", "MULTISELECT"].includes(value.type) ? ` ${value.unit}` : ""}` : "—";
    }) })),
    { id: "availability", name: "Наявність", values: pair.map(item => item.product.availability === "IN_STOCK" ? "Є в наявності" : "Немає в наявності") },
  ].map(row => ({ ...row, different: new Set(row.values.map(value => value.trim().replace(/\s+/g, " "))).size > 1 })) : [];
  const visible = onlyDifferences ? rows.filter(row => row.different) : rows;
  return <section className="hm-live-comparison" aria-labelledby="hm-live-title"><div className="hm-live-heading"><div><p className="hm-eyebrow">СПРОБУЙТЕ ПРОСТО ТУТ</p><h3 id="hm-live-title">Побачте різницю за кілька секунд</h3><p>Два товари однієї категорії, актуальні ціни та характеристики. Оберіть, що важливо саме вам.</p></div>{pair && <button type="button" className="button button-secondary" aria-pressed={onlyDifferences} aria-controls="hm-live-table" onClick={() => setOnlyDifferences(value => !value)}>{onlyDifferences ? "Показати всі характеристики" : "Показати лише відмінності"}</button>}</div>
    {resource.pending && <p role="status">Завантажуємо товари для порівняння…</p>}
    {!!resource.error && <div role="status"><p>Не вдалося завантажити приклад порівняння.</p><button className="button button-secondary" onClick={() => void resource.reload().catch(() => undefined)}>Оновити приклад</button></div>}
    {!resource.pending && !resource.error && !pair && <p>Для прикладу поки немає двох доступних товарів однієї категорії. Перегляньте асортимент у каталозі.</p>}
    {pair && <><p className="hm-live-mobile-hint">Гортайте таблицю вбік, щоб побачити обидва товари ↔</p><div className="hm-live-scroll" role="region" tabIndex={0} aria-label="Приклад порівняння двох товарів"><table id="hm-live-table"><caption>{pair[0]!.category.name} · Ціни та наявність на час завантаження</caption><thead><tr><th scope="col">Що порівнюємо</th>{pair.map(detail => <th scope="col" key={detail.product.id}><ComparisonPhoto key={detail.product.id} detail={detail} /><Link className="hm-live-name" to={`/products/${detail.product.id}`}>{detail.product.name}</Link><Link className="hm-live-store" to={`/store/${detail.store.slug}`}>{detail.store.name}</Link></th>)}</tr></thead><tbody>{visible.map(row => <tr key={row.id} className={row.different ? "hm-live-difference" : undefined} data-different={row.different}><th scope="row">{row.name}{row.different && <span className="hm-live-marker">Відрізняється</span>}</th>{row.values.map((value, index) => <td key={pair[index]!.product.id}>{value}</td>)}</tr>)}</tbody></table></div><p className="hm-live-summary" role="status">{onlyDifferences ? `Показано відмінностей: ${visible.length}.` : `Відмінностей: ${rows.filter(row => row.different).length} із ${rows.length} параметрів.`}{onlyDifferences && visible.length === 0 && " За цими параметрами товари однакові."}</p></>}
    <Link className="hm-text-link" to="/catalog">Знайти товари для власного порівняння <ArrowRight size={17} aria-hidden="true" /></Link>
  </section>;
}
