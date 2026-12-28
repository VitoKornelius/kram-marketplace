import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { Loading, Notice } from "../components";
import { getCatalog } from "../catalog/client";
import { parseCatalogState } from "../catalog/state";
import type { CatalogCard } from "../catalog/types";
import { formatMoney } from "./money";
import "../discovery/discovery.css";

export function relatedItems(items: CatalogCard[], productId: string, categoryId: string) {
  return [...new Map(items.filter(item => item.id !== productId && item.category.id === categoryId).map(item => [item.id, item])).values()].slice(0, 4);
}

export function RelatedProducts({ productId, categoryId, categoryPath }: { productId: string; categoryId: string; categoryPath: string }) {
  const [items, setItems] = useState<CatalogCard[] | null>(null); const [failed, setFailed] = useState(false); const [retry, setRetry] = useState(0);
  useEffect(() => {
    const controller = new AbortController(); setItems(null); setFailed(false);
    const query = parseCatalogState(new URLSearchParams({ categoryId, sort: "newest" }).toString());
    void getCatalog(query, controller.signal).then(result => { if (!controller.signal.aborted) setItems(relatedItems(result.items, productId, categoryId)); }).catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [productId, categoryId, retry]);
  return <section className="panel product-section"><h2>Схожі товари</h2><p>Інші товари цієї категорії.</p>{failed ? <Notice><p>Не вдалося завантажити схожі товари.</p><button type="button" className="button button-secondary" onClick={() => setRetry(value => value + 1)}>Спробувати ще раз</button></Notice> : items === null ? <Loading>Завантажуємо товари категорії…</Loading> : items.length ? <div className="product-related-grid">{items.map(item => <article className="product-related-card" key={item.id}><Link to={`/products/${encodeURIComponent(item.id)}`}>{item.image && <img src={item.image.url} alt={item.image.altText || item.name} loading="lazy" />}<h3>{item.name}</h3></Link><p>{item.store.name}</p><strong>{item.price.minMinor === null ? "Ціну уточнюємо" : `${item.price.isFrom ? "від " : ""}${formatMoney(item.price.minMinor)}`}</strong><p>{item.availability === "IN_STOCK" ? "Є в наявності" : "Немає в наявності"}</p></article>)}</div> : <p className="form-note">Інших доступних товарів цієї категорії поки немає.</p>}<p><Link className="text-link" to={`/catalog/${categoryPath.split("/").map(encodeURIComponent).join("/")}`}>Усі товари категорії</Link></p></section>;
}
