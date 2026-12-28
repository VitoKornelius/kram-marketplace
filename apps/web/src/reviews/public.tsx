import { useEffect, useState } from "react";
import { usePublicView } from "../analytics-events";
import { Link, useLocation, useNavigate, useParams } from "react-router-dom";
import type { ProductReviewPage, StoreReviewPage } from "@marketplace/shared";
import { ApiError, errorMessage } from "../auth";
import { Loading, Notice } from "../components";
import { PublicReviewCard, ReviewSummary, ReviewsPagination } from "./common";
import { useReviews } from "./hooks";

async function publicReviews<T>(path: string, signal: AbortSignal): Promise<T> {
  const controller = new AbortController(); const abort = () => controller.abort(); signal.addEventListener("abort", abort, { once: true });
  if (signal.aborted) controller.abort(); const timer = window.setTimeout(abort, 20000);
  try {
    const response = await fetch(`/api/v1${path}`, { credentials: "omit", cache: "no-store", signal: controller.signal });
    const payload = await response.json().catch(() => undefined);
    if (!response.ok) throw new ApiError(response.status, payload?.error?.code ?? "REQUEST_FAILED", payload?.error?.message ?? "Відгуки тимчасово недоступні.");
    if (!payload?.data) throw new ApiError(502, "INVALID_RESPONSE", "Сервіс повернув неповні дані відгуків.");
    return payload.data as T;
  } catch (error) { if (error instanceof ApiError || signal.aborted) throw error; throw new ApiError(0, "NETWORK_ERROR", "Не вдалося завантажити відгуки. Перевірте з’єднання і повторіть."); }
  finally { window.clearTimeout(timer); signal.removeEventListener("abort", abort); }
}
function usePublicReviews<T>(path: string) {
  const [reload, setReload] = useState(0); const [loaded, setLoaded] = useState<{ key: string; data: T | null; error: unknown } | null>(null);
  const state = useReviews(); const key = `${path}:${reload}`;
  useEffect(() => { if (state.phase === "confirmed") setReload(value => value + 1); }, [state.phase, state.result]);
  useEffect(() => {
    const controller = new AbortController(); void publicReviews<T>(path, controller.signal).then(data => { if (!controller.signal.aborted) setLoaded({ key, data, error: null }); }).catch(error => { if (!controller.signal.aborted) setLoaded({ key, data: null, error }); });
    return () => controller.abort();
  }, [key, path]);
  return { data: loaded?.key === key ? loaded.data : null, error: loaded?.key === key ? loaded.error : null, refresh: () => setReload(value => value + 1) };
}
function PublicFailure({ error, retry }: { error: unknown; retry: () => void }) {
  return <><Notice kind="warning">{error instanceof ApiError && error.status === 404 ? "Товар або магазин недоступний." : errorMessage(error)}</Notice><button className="button button-secondary" type="button" onClick={retry}>Повторити завантаження</button></>;
}
export function ProductReviews({ productId }: { productId: string }) { return <ProductReviewsPanel key={productId} productId={productId} />; }
function ProductReviewsPanel({ productId }: { productId: string }) {
  const [page, setPage] = useState(1); const resource = usePublicReviews<ProductReviewPage>(`/products/${encodeURIComponent(productId)}/reviews?page=${page}&pageSize=20`);
  return <section id="product-reviews" className="panel product-section reviews-public"><h2>Відгуки про товар</h2>{resource.error ? <PublicFailure error={resource.error} retry={resource.refresh} /> : !resource.data ? <Loading>Завантажуємо відгуки…</Loading> : <><ReviewSummary summary={resource.data.summary} /><div className="review-list">{resource.data.items.length ? resource.data.items.map(review => <PublicReviewCard key={review.id} review={review} />) : <p>{resource.data.pagination.totalItems ? "На цій сторінці відгуків немає." : "Відгуків ще немає. Поділіться враженнями після покупки."}</p>}</div><ReviewsPagination pagination={resource.data.pagination} onChange={setPage} /></>}<p className="review-muted">Залишити відгук можна у своєму <Link to="/orders">завершеному замовленні</Link>.</p></section>;
}
export function StoreReviewsPage({ slug: suppliedSlug }: { slug?: string }) {
  const params = useParams(); const slug = suppliedSlug ?? params.slug ?? ""; const location = useLocation();
  const query = new URLSearchParams(location.search); const rawPage = query.get("page") ?? "1";
  const valid = [...query.keys()].every(key => key === "page") && query.getAll("page").length <= 1 && /^[1-9]\d{0,5}$/.test(rawPage) && Number(rawPage) <= 100000;
  return valid ? <StoreReviewList slug={slug} page={Number(rawPage)} /> : <main className="reviews-page"><Notice kind="error">Некоректний номер сторінки відгуків.</Notice><Link to={`/store/${encodeURIComponent(slug)}/reviews`}>Перша сторінка</Link></main>;
}
function StoreReviewList({ slug, page }: { slug: string; page: number }) {
  const navigate = useNavigate(); const resource = usePublicReviews<StoreReviewPage>(`/stores/${encodeURIComponent(slug)}/reviews?page=${page}&pageSize=20`);
  usePublicView(resource.data && !resource.error ? { eventType: "STORE_VIEW", storeId: resource.data.store.id } : null);
  return <main className="reviews-page reviews-public"><Link to={`/store/${encodeURIComponent(slug)}`}>← До магазину</Link><p className="kicker">ПІДТВЕРДЖЕНІ ЗАМОВЛЕННЯ</p><h1>Відгуки про {resource.data?.store.name ?? "магазин"}</h1>{resource.error ? <PublicFailure error={resource.error} retry={resource.refresh} /> : !resource.data ? <Loading>Завантажуємо відгуки магазину…</Loading> : <><ReviewSummary summary={resource.data.summary} /><div className="review-list">{resource.data.items.length ? resource.data.items.map(review => <PublicReviewCard key={review.id} review={review} />) : <div className="panel"><h2>{resource.data.pagination.totalItems ? "На цій сторінці відгуків немає" : "Відгуків ще немає"}</h2><p>{resource.data.pagination.totalItems ? "Поверніться на попередню сторінку." : "Покупці зможуть поділитися враженнями після замовлення. Рейтинг ще не сформовано."}</p></div>}</div><ReviewsPagination pagination={resource.data.pagination} onChange={next => navigate(`/store/${encodeURIComponent(slug)}/reviews${next === 1 ? "" : `?page=${next}`}`)} /></>}</main>;
}
