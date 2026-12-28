import { useState } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import type { AdminReviewPage, AdminReviewReply, PrivateReview, ReviewStatus, ReviewTargetType } from "@marketplace/shared";
import { useAuth } from "../auth";
import { Loading, Notice } from "../components";
import { ReportButton } from "../reports/button";
import { usePrivateRead } from "../checkout/hooks";
import { ReviewDates, ReviewFailure, ReviewFeedback, ReviewScores, ReviewsPagination, reviewStatuses } from "./common";
import { DeleteReviewForm, ModerateReviewForm, ReplyForm, ReviewForm } from "./forms";
import { useReviewReconcile, useReviews } from "./hooks";
import { parseReviewFilters, reviewListPath, reviewLocked, type ReviewContext, type ReviewFilters } from "./state";

export function BuyerReviewsPage() { return <ReviewsPage context="BUYER" />; }
export function SellerReviewsPage() { return <ReviewsPage context="SELLER" />; }
export function AdminReviewsPage() { return <ReviewsPage context="ADMIN" />; }
function ReviewsPage({ context }: { context: ReviewContext }) {
  const auth = useAuth(); const location = useLocation();
  if (auth.status === "loading") return <Loading />;
  if (auth.status !== "authenticated" || !auth.user) return <main className="reviews-page"><Notice kind="warning">Увійдіть, щоб переглянути відгуки.</Notice><Link to="/login">Увійти</Link></main>;
  if (context === "ADMIN" && auth.user.role !== "ADMIN") return <main className="reviews-page"><Notice kind="error">Цей розділ доступний адміністраторам.</Notice></main>;
  let filters: ReviewFilters;
  try { filters = parseReviewFilters(location.search, context === "ADMIN", context === "SELLER"); } catch (error) { return <main className="reviews-page"><ReviewFailure error={error} /><Link to={location.pathname}>Скинути параметри списку</Link></main>; }
  return <ReviewList key={`${auth.user.id}:${auth.user.status}:${auth.user.role}:${context}`} context={context} filters={filters} />;
}
function ReviewList({ context, filters }: { context: ReviewContext; filters: ReviewFilters }) {
  const auth = useAuth(); const location = useLocation(); const navigate = useNavigate();
  const resource = usePrivateRead<AdminReviewPage>(reviewListPath(context, filters)); const state = useReviewReconcile(resource);
  const update = (patch: Partial<ReviewFilters>) => {
    const next = { ...filters, page: 1, ...patch }; const params = new URLSearchParams({ type: next.type });
    if (next.reviewId) params.set("reviewId", next.reviewId);
    else { if (next.status) params.set("status", next.status); if (context === "SELLER" && next.reply) params.set("reply", next.reply); if (next.page !== 1) params.set("page", String(next.page)); }
    navigate(`${location.pathname}?${params}`);
  };
  const ready = resource.status === "ready" && !reviewLocked(state);
  return <main className="reviews-page"><header className="reviews-heading"><Link to={context === "BUYER" ? "/profile" : context === "SELLER" ? "/seller" : "/admin/stores"}>← {context === "BUYER" ? "Мій кабінет" : context === "SELLER" ? "Мій магазин" : "Адміністрування"}</Link><p className="kicker">ВІДГУКИ ПОКУПЦІВ</p><h1>{context === "BUYER" ? "Мої відгуки" : context === "SELLER" ? "Відгуки про магазин і товари" : "Модерація відгуків і відповідей"}</h1><p>{context === "BUYER" ? "Відгуки доступні після підтвердженої покупки. Відкрийте замовлення, щоб оцінити товар або магазин." : context === "SELLER" ? "Відповідайте на опубліковані відгуки від імені активного магазину. Текст покупця змінює лише автор." : "Перегляньте зміст і поточний стан. Приховування та відновлення потребують обґрунтування."}</p>{context === "BUYER" && <Link className="button button-secondary" to="/orders">Мої замовлення</Link>}</header>
    {auth.user?.status === "BLOCKED" && <Notice kind="warning">Обліковий запис заблоковано. Історія відгуків доступна лише для перегляду.</Notice>}
    <div className="review-filters"><label>Тип<select value={filters.type} disabled={!!filters.reviewId} onChange={event => update({ type: event.target.value as ReviewTargetType, status: "" })}><option value="PRODUCT_REVIEW">Про товари</option><option value="STORE_REVIEW">Про магазин</option>{context === "ADMIN" && <option value="REVIEW_REPLY">Відповіді магазинів</option>}</select></label><label>Стан<select value={filters.status} disabled={!!filters.reviewId} onChange={event => update({ status: event.target.value as ReviewStatus | "" })}><option value="">Усі стани</option><option value="PUBLISHED">Опубліковані</option><option value="HIDDEN">Приховані</option>{filters.type !== "REVIEW_REPLY" && <option value="USER_DELETED">Видалені автором</option>}</select></label>{context === "SELLER" && <label>Відповідь магазину<select value={filters.reply ?? ""} disabled={!!filters.reviewId} onChange={event => update({ reply: event.target.value ? event.target.value as "PRESENT" | "ABSENT" : undefined })}><option value="">Усі відгуки</option><option value="ABSENT">Без відповіді</option><option value="PRESENT">З відповіддю</option></select></label>}<button type="button" className="button button-secondary" disabled={resource.status === "loading"} onClick={() => { void resource.refresh(true); }}>Оновити список</button></div>
    {filters.reviewId && <Notice><p>Перегляд вибраного відгуку. Інші фільтри не застосовуються.</p><Link className="text-link" to={`${location.pathname}?${new URLSearchParams({ type: filters.type })}`}>Показати всі відгуки цього типу</Link></Notice>}
    <ReviewFeedback refresh={() => resource.refresh(true)} />{!!resource.error && <ReviewFailure error={resource.error} />}{resource.status === "loading" && <Loading>Завантажуємо відгуки…</Loading>}
    {resource.data && <><div className="review-list">{resource.data.items.length ? resource.data.items.map(item => <PrivateReviewCard key={`${item.type}:${item.id}:${item.version}:${item.type !== "REVIEW_REPLY" ? item.reply?.version ?? "" : ""}`} item={item} context={context} ready={ready} highlighted={filters.reviewId === item.id} />) : <section className="panel"><h2>{filters.reviewId ? "Відгук за посиланням недоступний" : "Відгуків за цими умовами немає"}</h2><p>{filters.reviewId ? "Перевірте обліковий запис або поверніться до всіх відгуків цього типу." : filters.status ? "Спробуйте інший стан або тип відгуку." : context === "BUYER" ? "Після покупки відкрийте замовлення і поділіться враженнями." : "Тут з’являться відгуки покупців та відповіді магазину."}</p></section>}</div><ReviewsPagination pagination={resource.data.pagination} onChange={page => update({ page })} disabled={resource.status === "loading"} /></>}
  </main>;
}
function PrivateReviewCard({ item, context, ready, highlighted }: { item: PrivateReview | AdminReviewReply; context: ReviewContext; ready: boolean; highlighted: boolean }) {
  const [action, setAction] = useState<"edit" | "delete" | "reply" | "HIDE" | "RESTORE" | null>(null); const state = useReviews(); const allowed = ready && !reviewLocked(state);
  const reply = item.type === "REVIEW_REPLY"; const deleted = item.status === "USER_DELETED";
  // Capabilities can change when a store or parent review changes, without a
  // version change on this row. Recheck before rendering a retained form.
  const formAllowed = action === "edit" ? context === "BUYER" && !reply && !deleted && item.actions.includes("EDIT")
    : action === "delete" ? context === "BUYER" && !reply && !deleted && item.actions.includes("DELETE")
    : action === "reply" ? context === "SELLER" && !reply && item.status === "PUBLISHED" && (item.reply ? item.reply.actions.includes("EDIT") : item.actions.includes("REPLY"))
    : (action === "HIDE" || action === "RESTORE") && context === "ADMIN" && state.admin && !deleted && item.actions.includes(action) && (action !== "RESTORE" || !reply || item.parent.status === "PUBLISHED");
  return <article id={`review-${item.id}`} className={`review-card panel${highlighted ? " review-highlighted" : ""}`}><header><div><h2>{reply ? "Відповідь магазину" : item.product?.name ?? item.store.name}</h2><Link to={`/store/${encodeURIComponent(item.store.slug)}`}>{item.store.name}</Link></div><span className={`review-status review-status-${item.status.toLowerCase()}`}>{reviewStatuses[item.status]}</span></header><p><strong>{item.author.name}</strong></p><ReviewDates createdAt={item.createdAt} editedAt={item.editedAt} />
    {reply ? <><p className="review-plain">{item.content}</p><p className="review-muted">Стан відгуку: {reviewStatuses[item.parent.status]}</p></> : <><p className="review-verified">✓ {item.type === "PRODUCT_REVIEW" ? "Підтверджена покупка" : "Підтверджене замовлення"}</p>{!(deleted && context === "SELLER") && <>{item.rating !== null && <p className="review-rating">★ {item.rating} / 5</p>}{item.scores && <ReviewScores scores={item.scores} />}{item.comment && <p className="review-plain">{item.comment}</p>}</>}{deleted && <p className="review-muted">Автор видалив відгук. Повторне створення та відновлення недоступні.</p>}{context === "BUYER" && <p><Link to={`/orders/${encodeURIComponent(item.storeOrderId)}`}>Перейти до замовлення</Link></p>}{item.reply && <section className="review-reply"><strong>Відповідь магазину</strong><span className="review-status">{reviewStatuses[item.reply.status]}</span><ReviewDates createdAt={item.reply.createdAt} editedAt={item.reply.editedAt} /><p className="review-plain">{item.reply.content}</p>{item.reply.moderationReason && <p className="review-plain">Причина модерації відповіді: {item.reply.moderationReason}</p>}</section>}</>}
    {item.moderationReason && <p className="review-plain review-moderation">Причина модерації: {item.moderationReason}</p>}{context === "ADMIN" && <p className="review-muted">Версія {item.version}{item.moderatedAt && ` · Рішення ${new Date(item.moderatedAt).toLocaleString("uk-UA")}`}</p>}
    <div className="review-actions">{context === "BUYER" && !reply && !deleted && <>{item.actions.includes("EDIT") && <button className="button button-secondary" disabled={!allowed} onClick={() => setAction("edit")}>Редагувати</button>}{item.actions.includes("DELETE") && <button className="button button-secondary" disabled={!allowed} onClick={() => setAction("delete")}>Видалити</button>}</>}{context === "SELLER" && !reply && item.status === "PUBLISHED" && (item.reply ? item.reply.actions.includes("EDIT") : item.actions.includes("REPLY")) && <button className="button button-secondary" disabled={!allowed} onClick={() => setAction("reply")}>{item.reply ? "Редагувати відповідь" : "Відповісти"}</button>}{context === "ADMIN" && !deleted && (["HIDE", "RESTORE"] as const).filter(value => item.actions.includes(value)).map(value => <button key={value} className="button button-secondary" disabled={!allowed || !state.admin} onClick={() => setAction(value)}>{value === "HIDE" ? "Приховати" : "Відновити"}</button>)}</div>
    {context === "SELLER" && !reply && item.status === "PUBLISHED" && <ReportButton targetType={item.type} targetId={item.id} {...(item.author.id ? { authorId: item.author.id } : {})} />}
    {action && allowed && formAllowed && <>{action === "edit" && !reply && <ReviewForm type={item.type} review={item} onClose={() => setAction(null)} />}{action === "delete" && !reply && <DeleteReviewForm review={item} onClose={() => setAction(null)} />}{action === "reply" && !reply && <ReplyForm review={item} onClose={() => setAction(null)} />}{(action === "HIDE" || action === "RESTORE") && <ModerateReviewForm item={item} action={action} onClose={() => setAction(null)} />}</>}
  </article>;
}
