import { useEffect, useId } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { ChevronLeft, ChevronRight, Heart, ImageOff } from "lucide-react";
import type { FavoriteSort } from "@marketplace/shared";
import { errorMessage, useAuth } from "../auth";
import { Loading, Notice } from "../components";
import { ProductCatalogCard } from "../catalog/pages";
import { FavoriteButton } from "./button";
import { favoritesStore, useFavorites } from "./hooks";
import { favoriteSorts, favoritesHref, parseFavoriteQuery, type FavoriteQuery } from "./state";
import "./favorites.css";

export function FavoritesPage() {
  const auth = useAuth(); const state = useFavorites(); const location = useLocation(); const navigate = useNavigate(); const id = useId();
  let query: FavoriteQuery | null = null; let queryError: string | null = null;
  try { query = parseFavoriteQuery(location.search); } catch (error) { queryError = error instanceof Error ? error.message : "Перевірте адресу сторінки."; }
  const page = query?.page; const sort = query?.sort;
  useEffect(() => {
    favoritesStore.setListQuery(page !== undefined && sort ? { page, sort } : null);
    return () => favoritesStore.setListQuery(null);
  }, [page, sort]);
  const sameQuery = state.list.query?.page === page && state.list.query?.sort === sort;
  const data = sameQuery ? state.list.data : null;
  const blocked = auth.user?.status === "BLOCKED" || state.denied;
  return <main className="catalog-page favorites-page">
    <div className="catalog-heading"><div><span className="kicker">ВАШІ ЗНАХІДКИ</span><h1>Обране</h1><p>Збережені товари з актуальними цінами та наявністю.</p></div>
      {!blocked && <div className="catalog-heading-count" role="status">Усього товарів: <strong>{state.count === null ? "уточнюємо…" : state.count.toLocaleString("uk-UA")}</strong></div>}
    </div>
    {blocked ? <Notice kind="warning">Обране недоступне для цього облікового запису.</Notice>
      : queryError ? <Notice kind="error"><p>{queryError}</p><Link className="text-link" to="/favorites">Відкрити обране</Link></Notice>
      : <>
        <div className="favorites-toolbar"><div><label htmlFor={id}>Сортування</label><select id={id} value={sort} onChange={event => navigate(favoritesHref({ page: 1, sort: event.target.value as FavoriteSort }))}>{favoriteSorts.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}</select></div>
          <button type="button" className="button button-secondary" disabled={state.list.status === "loading"} onClick={() => { void favoritesStore.refresh(true); }}>Оновити</button>
        </div>
        {sameQuery && state.list.status === "error" ? <Notice kind="error"><p>{errorMessage(state.list.error)}</p><button type="button" className="button button-secondary" onClick={() => { void favoritesStore.refresh(true); }}>Спробувати ще раз</button></Notice>
          : !data ? <Loading>Завантажуємо обране…</Loading>
          : <>
            {state.list.status === "loading" && <p className="favorite-refresh-status" role="status">Оновлюємо актуальні товари…</p>}
            {data.items.length ? <div className="catalog-grid favorites-grid">{data.items.map(item => item.state === "PUBLIC"
              ? <ProductCatalogCard key={item.productId} item={item.product} />
              : <article className="catalog-card favorite-unavailable" key={item.productId}><div className="favorite-unavailable-image"><ImageOff size={34} aria-hidden="true" /></div><div className="catalog-card-body"><h2>Товар зараз недоступний</h2><p>Він залишається в обраному. Якщо товар знову стане доступним, його буде показано тут.</p><FavoriteButton productId={item.productId} removeOnly /></div></article>)}</div>
              : <div className="catalog-empty"><Heart size={34} aria-hidden="true" /><h2>{data.count ? "На цій сторінці немає товарів" : "Ваше обране поки порожнє"}</h2><p>{data.count ? "Перейдіть на першу сторінку, щоб переглянути збережені товари." : "Натискайте сердечко на картках товарів, щоб повернутися до них пізніше."}</p><Link className="button button-primary" to={data.count ? favoritesHref({ page: 1, sort: sort! }) : "/catalog"}>{data.count ? "На першу сторінку" : "Переглянути каталог"}</Link></div>}
            {data.pagination.totalPages > 0 && <nav className="favorites-pagination" aria-label="Сторінки обраного">
              {page! > 1 && <Link className="button button-secondary" to={favoritesHref({ page: Math.min(page! - 1, data.pagination.totalPages), sort: sort! })}><ChevronLeft size={17} aria-hidden="true" />Попередня</Link>}
              <span>Сторінка {data.pagination.page} з {data.pagination.totalPages}</span>
              {page! < data.pagination.totalPages && <Link className="button button-secondary" to={favoritesHref({ page: page! + 1, sort: sort! })}>Наступна<ChevronRight size={17} aria-hidden="true" /></Link>}
            </nav>}
          </>}
      </>}
  </main>;
}
