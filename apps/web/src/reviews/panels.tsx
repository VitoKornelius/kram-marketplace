import { useState } from "react";
import { Link } from "react-router-dom";
import type { ReviewEligibility, ReviewReference, ReviewType } from "@marketplace/shared";
import { useAuth } from "../auth";
import { Loading, Notice } from "../components";
import { usePrivateRead } from "../checkout/hooks";
import { ReviewFailure, ReviewFeedback, reviewStatuses } from "./common";
import { ReviewForm } from "./forms";
import { useReviewReconcile } from "./hooks";
import { reviewLocked } from "./state";
const eligibilityReasons: Record<string, string> = { ORDER_NOT_COMPLETED: "Відгук про товар доступний після завершення замовлення.", ORDER_NOT_ELIGIBLE: "Відгук про магазин доступний для завершеного замовлення або замовлення з поверненою сумою.", ALREADY_EXISTS: "Відгук уже створено.", USER_DELETED: "Відгук видалено. Повторне створення недоступне.", ACCOUNT_BLOCKED: "Обліковий запис має доступ лише для перегляду." };
export function OrderReviewEligibilityPanel({ orderId }: { orderId: string }) {
  const auth = useAuth(); if (auth.status !== "authenticated" || !auth.user) return null;
  return <EligibilityPanel key={`${auth.user.id}:${auth.user.status}:${orderId}`} orderId={orderId} />;
}
function EligibilityPanel({ orderId }: { orderId: string }) {
  const auth = useAuth(); const resource = usePrivateRead<ReviewEligibility>(`/orders/${encodeURIComponent(orderId)}/review-eligibility`); const state = useReviewReconcile(resource);
  const ready = resource.status === "ready" && !reviewLocked(state);
  return <section className="panel reviews-eligibility"><h2>Відгуки про покупку</h2><p>Про товар можна залишити один відгук за всіма покупками. Про магазин — окремий відгук для цього замовлення.</p>{auth.user?.status === "BLOCKED" && <Notice kind="warning">Історія доступна лише для перегляду.</Notice>}<ReviewFeedback refresh={() => resource.refresh(true)} />{!!resource.error && <><ReviewFailure error={resource.error} /><button className="button button-secondary" onClick={() => { void resource.refresh(true); }}>Повторити</button></>}{!resource.data && resource.status === "loading" && <Loading>Перевіряємо доступність відгуків…</Loading>}{resource.data && <div className="review-eligibility-list">{resource.data.products.map(product => <EligibilityItem key={`${product.productId}:${product.existing?.version ?? "new"}`} type="PRODUCT_REVIEW" name={product.productName} eligible={product.eligible} reason={product.reason} existing={product.existing} ready={ready} productId={product.productId} verifiedOrderItemId={product.verifiedOrderItemId} />)}<EligibilityItem key={`store:${resource.data.store.existing?.version ?? "new"}`} type="STORE_REVIEW" name={resource.data.store.storeName} eligible={resource.data.store.eligible} reason={resource.data.store.reason} existing={resource.data.store.existing} ready={ready} orderId={orderId} /></div>}</section>;
}
function EligibilityItem({ type, name, eligible, reason, existing, ready, productId, verifiedOrderItemId, orderId }: { type: ReviewType; name: string; eligible: boolean; reason: string | null; existing: ReviewReference | null; ready: boolean; productId?: string; verifiedOrderItemId?: string; orderId?: string }) {
  const [open, setOpen] = useState(false);
  return <article className="review-eligibility-item"><h3>{type === "PRODUCT_REVIEW" ? "Товар" : "Магазин"}: {name}</h3>{existing ? <><p>{reviewStatuses[existing.status]}{existing.status === "USER_DELETED" && " · Повторне створення недоступне"}</p><Link to={`/account/reviews?${new URLSearchParams({ type, reviewId: existing.id })}`}>Переглянути мій відгук</Link></> : eligible ? <><button type="button" className="button button-secondary" disabled={!ready} onClick={() => setOpen(value => !value)}>{open ? "Закрити форму" : "Залишити відгук"}</button>{open && ready && <ReviewForm type={type} {...(productId ? { productId } : {})} {...(verifiedOrderItemId ? { verifiedOrderItemId } : {})} {...(orderId ? { orderId } : {})} onClose={() => setOpen(false)} />}</> : <p className="review-muted">{eligibilityReasons[reason ?? ""] ?? "Відгук для цієї покупки зараз недоступний."}</p>}</article>;
}
