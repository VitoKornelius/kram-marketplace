import { useCallback, useState } from "react";
import { Link, useLocation } from "react-router-dom";
import { Store } from "lucide-react";
import type { PublicStoreCardDTO, PublicStoreDirectoryDTO } from "@marketplace/shared";
import { Loading, Notice } from "../components";
import { errorMessage } from "../auth";
import { publicRequest } from "../products/client";
import { useProductResource } from "../products/shared";
import { RatingLabel } from "../reviews/common";
import { directoryHref, directoryQuery } from "./state";
import "./discovery.css";

export function StoreDirectoryPage() {
  const location = useLocation();
  let query;
  try { query = directoryQuery(location.search); }
  catch (error) { return <main className="discovery-page"><h1>Магазини</h1><Notice kind="error">{error instanceof Error ? error.message : "Некоректна адреса."}</Notice><Link to="/stores" className="button button-secondary">Відкрити каталог магазинів</Link></main>; }
  return <Directory key={`${query.page}:${query.pageSize}`} {...query} />;
}

function Directory({ page, pageSize }: { page: number; pageSize: number }) {
  const resource = useProductResource(useCallback(() => publicRequest<PublicStoreDirectoryDTO>(`/stores?${new URLSearchParams({ page: String(page), pageSize: String(pageSize) })}`), [page, pageSize]));
  const data = resource.error ? null : resource.data;
  return <main className="discovery-page"><header className="discovery-heading"><span className="kicker">НЕЗАЛЕЖНІ ПРОДАВЦІ</span><h1>Магазини</h1><p>Знайомтеся з магазинами, переглядайте асортимент і відгуки покупців.</p><Link className="text-link" to="/catalog">До каталогу товарів</Link></header>
    {!!resource.error && <Notice kind="error"><p>{errorMessage(resource.error)}</p><button type="button" className="button button-secondary" onClick={() => { void resource.reload().catch(() => undefined); }}>Спробувати ще раз</button></Notice>}
    {resource.pending && <Loading>Завантажуємо магазини…</Loading>}
    {data && <><p role="status">Магазинів: {data.total.toLocaleString("uk-UA")} · Сторінка {data.page} з {Math.max(1, Math.ceil(data.total / data.pageSize))}</p>
      {data.items.length ? <div className="store-directory-grid">{data.items.map(store => <StoreDirectoryCard key={store.id} store={store} />)}</div> : <section className="panel"><h2>{data.total ? "На цій сторінці немає магазинів" : "Магазини готуються до відкриття"}</h2><p>{data.total ? "Поверніться до першої сторінки каталогу магазинів." : "Магазини з’являться тут після схвалення адміністратором."}</p>{data.total > 0 && <Link className="text-link" to={directoryHref(1, data.pageSize)}>На першу сторінку</Link>}</section>}
      <nav className="discovery-pagination" aria-label="Сторінки магазинів">{data.page > 1 && <Link className="button button-secondary" to={directoryHref(data.page - 1, data.pageSize)}>Попередня</Link>}{data.page * data.pageSize < data.total && <Link className="button button-secondary" to={directoryHref(data.page + 1, data.pageSize)}>Наступна</Link>}</nav></>}
  </main>;
}

export function StoreDirectoryCard({ store }: { store: PublicStoreCardDTO }) {
  const [imageFailed, setImageFailed] = useState(false);
  return <article className="panel store-directory-card"><div className="store-directory-logo">{store.logo && !imageFailed ? <img src={store.logo.url} alt={store.logo.altText || store.name} loading="lazy" onError={() => setImageFailed(true)} /> : <Store size={32} aria-hidden="true" />}</div><h2><Link to={store.href}>{store.name}</Link></h2><p>{store.shortDescription}</p><RatingLabel rating={store.rating} count={store.reviewCount} /><dl><div><dt>Товарів</dt><dd>{store.productCount.toLocaleString("uk-UA")}</dd></div><div><dt>Завершених замовлень</dt><dd>{store.completedOrderCount.toLocaleString("uk-UA")}</dd></div></dl>{store.primaryCategory && <p className="form-note">Категорія: <Link className="text-link" to={store.primaryCategory.href}>{store.primaryCategory.name}</Link></p>}<Link className="button button-secondary" to={store.href}>Відкрити магазин</Link></article>;
}
