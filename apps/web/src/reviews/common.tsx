import type { Pagination, ProductReviewSummary, PublicProductReview, PublicStoreReview, StoreReviewScores, StoreReviewSummary } from "@marketplace/shared";
import { ApiError, errorMessage } from "../auth";
import { Notice } from "../components";
import { ReportButton } from "../reports/button";
import { reviewStore, useReviews } from "./hooks";
import "./reviews.css";

export const reviewStatuses = { PUBLISHED: "Опубліковано", HIDDEN: "Приховано модератором", USER_DELETED: "Видалено автором" };
export const scoreLabels = { overallRating: "Загальна оцінка", communicationRating: "Спілкування", processingSpeedRating: "Швидкість обробки", serviceRating: "Обслуговування" };
export const dateText = (value: string) => new Date(value).toLocaleDateString("uk-UA", { day: "numeric", month: "long", year: "numeric" });
export function RatingLabel({ rating, count, label }: { rating: number | null; count: number; label?: string }) {
  return <span className="review-rating">{label && `${label}: `}{rating === null || count === 0 ? "Ще немає відгуків" : <><span aria-hidden="true">★ </span>{rating.toFixed(1)} / 5 <span className="review-muted">· {count} відгуків</span></>}</span>;
}
export function ReviewDates({ createdAt, editedAt }: { createdAt: string; editedAt: string | null }) {
  return <span className="review-dates"><time dateTime={createdAt}>{dateText(createdAt)}</time>{editedAt && <> · Редаговано <time dateTime={editedAt}>{dateText(editedAt)}</time></>}</span>;
}
export function ReviewScores({ scores }: { scores: StoreReviewScores }) {
  return <dl className="review-criteria">{(Object.keys(scoreLabels) as (keyof StoreReviewScores)[]).map(key => <div key={key}><dt>{scoreLabels[key]}</dt><dd>{scores[key]} / 5</dd></div>)}</dl>;
}
export function PublicReviewCard({ review }: { review: PublicProductReview | PublicStoreReview }) {
  const authorId = (review.author as { id?: string }).id;
  return <article className="review-card"><header><strong>{review.author.name}</strong><ReviewDates createdAt={review.createdAt} editedAt={review.editedAt} /></header><p className="review-verified">✓ {review.type === "PRODUCT_REVIEW" ? "Підтверджена покупка" : "Підтверджене замовлення"}</p>{review.type === "PRODUCT_REVIEW" ? <p className="review-rating" aria-label={`Оцінка ${review.rating} з 5`}>★ {review.rating} / 5</p> : <ReviewScores scores={review} />}{review.comment && <p className="review-plain">{review.comment}</p>}<ReportButton targetType={review.type} targetId={review.id} {...(authorId ? { authorId } : {})} />{review.reply && <section className="review-reply" aria-label="Офіційна відповідь магазину"><strong>Відповідь магазину</strong><ReviewDates createdAt={review.reply.createdAt} editedAt={review.reply.editedAt} /><p className="review-plain">{review.reply.content}</p><ReportButton targetType="REVIEW_REPLY" targetId={review.reply.id} /></section>}</article>;
}
export function ReviewSummary({ summary }: { summary: ProductReviewSummary | StoreReviewSummary }) {
  const store = "averageOverallRating" in summary;
  return <section className="review-summary" aria-label="Оцінки покупців"><div className="review-summary-score"><RatingLabel rating={store ? summary.averageOverallRating : summary.averageRating} count={summary.reviewCount} />{store && <dl className="review-criteria">{([['Спілкування', summary.averageCommunicationRating], ['Швидкість обробки', summary.averageProcessingSpeedRating], ['Обслуговування', summary.averageServiceRating]] as const).map(([label, rating]) => <div key={label}><dt>{label}</dt><dd>{rating === null ? "—" : `${rating.toFixed(1)} / 5`}</dd></div>)}</dl>}</div><dl className="review-distribution" aria-label="Розподіл загальних оцінок">{([5, 4, 3, 2, 1] as const).map(star => <div key={star}><dt>{star} ★</dt><dd><meter min={0} max={Math.max(summary.reviewCount, 1)} value={summary.distribution[star]} aria-label={`${star} зірок: ${summary.distribution[star]} відгуків`} /><span>{summary.distribution[star]}</span></dd></div>)}</dl></section>;
}
export function ReviewsPagination({ pagination, onChange, disabled = false }: { pagination: Pagination; onChange: (page: number) => void; disabled?: boolean }) {
  if (!pagination.totalItems) return null;
  return <nav className="review-pagination" aria-label="Сторінки відгуків"><button className="button button-secondary" type="button" disabled={disabled || pagination.page <= 1} onClick={() => onChange(Math.min(pagination.page - 1, pagination.totalPages))}>Попередня</button><span>Сторінка {pagination.page} з {pagination.totalPages} · Усього {pagination.totalItems}</span><button className="button button-secondary" type="button" disabled={disabled || pagination.page >= pagination.totalPages} onClick={() => onChange(pagination.page + 1)}>Наступна</button></nav>;
}
export function ReviewFailure({ error }: { error: unknown }) {
  return <Notice kind="error">{error instanceof ApiError && error.status === 404 ? "Запис не знайдено або він недоступний у поточному обліковому записі." : errorMessage(error)}{error instanceof ApiError && error.code === "VERSION_CONFLICT" && <p>Відгук або відповідь змінилися. Перегляньте оновлені дані перед новим збереженням.</p>}</Notice>;
}
export function ReviewFeedback({ refresh }: { refresh?: () => Promise<void> }) {
  const state = useReviews(); if (state.phase === "idle") return null;
  return <div className="review-feedback">{state.phase === "error" ? <ReviewFailure error={state.error} /> : <Notice kind="warning">{state.phase === "pending" ? <p>Зберігаємо дію…</p> : state.phase === "confirmed" ? <p>Дію підтверджено. Оновлюємо поточні відгуки.</p> : <><p>Результат ще не підтверджено. Початковий запит збережено у цій вкладці. Нові зміни призупинені до уточнення результату.</p>{!!state.error && <p>{errorMessage(state.error)}</p>}<button type="button" className="button button-primary" disabled={!state.active || state.denied || state.command?.context === "ADMIN" && !state.admin} onClick={() => { void reviewStore.retry(); }}>Уточнити результат початкового запиту</button><p>Не закривайте вкладку. Для запиту іншого облікового запису увійдіть у нього знову.</p></>}</Notice>}{refresh && state.phase !== "pending" && <button className="button button-secondary" type="button" onClick={() => { void refresh(); }}>Оновити відгуки</button>}</div>;
}
