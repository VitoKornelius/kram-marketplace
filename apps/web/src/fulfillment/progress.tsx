import type { BuyerStoreOrderDTO, SellerStoreOrderDTO, StoreOrderStatus } from "@marketplace/shared";
import { Link } from "react-router-dom";
import { orderGuidance, orderMilestones } from "./progress-model";
import "./progress.css";

export function OrderProgress({ order, audience, ready }: { order: BuyerStoreOrderDTO | SellerStoreOrderDTO; audience: "BUYER" | "SELLER"; ready: boolean }) {
  const milestones = orderMilestones(order); const guidance = orderGuidance(order, audience);
  const exceptional: Partial<Record<StoreOrderStatus, string>> = { CANCELLED: "Замовлення скасовано", EXPIRED: "Час оплати минув", REFUNDED: "Суму повернено в обліку", DISPUTED: "Замовлення на розгляді" };
  return <section className="order-progress panel" aria-label="Етапи та наступний крок замовлення">
    <div className="order-progress-heading"><div><span className="kicker">ВАШЕ ЗАМОВЛЕННЯ</span><h2>Від оформлення до отримання</h2></div><span>{order.unitCount} од. · {order.lineCount} поз.</span></div>
    <ol className="order-milestones" aria-label="Етапи замовлення">{milestones.map((step, index) => <li key={step.status} className={`${step.recorded ? "is-recorded" : ""} ${step.current ? "is-current" : ""}`} aria-current={step.current ? "step" : undefined}><span className="order-step-mark" aria-hidden="true">{step.recorded && !step.current ? "✓" : index + 1}</span><strong>{step.label}</strong><small>{step.at ? <time dateTime={step.at}>{new Date(step.at).toLocaleString("uk-UA", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "Europe/Kyiv" })}</time> : step.recorded ? "Етап підтверджено" : "Ще не зафіксовано"}</small>{step.current && <span className="order-current-label">Поточний стан</span>}</li>)}</ol>
    {exceptional[order.status] && <p className="order-exception" role="status">{exceptional[order.status]}{(order.refundedAt || order.cancelledAt) && <> · {new Date((order.refundedAt || order.cancelledAt)!).toLocaleString("uk-UA", { timeZone: "Europe/Kyiv" })}</>}</p>}
    <div className="order-next-summary"><div><span className="kicker">ЩО ДАЛІ</span><h3>{guidance.title}</h3><p>{guidance.description}</p></div>{ready && guidance.href && guidance.action && (guidance.href.startsWith("#") ? <a className="button button-primary" href={guidance.href}>{guidance.action} ↓</a> : <Link className="button button-primary" to={guidance.href}>{guidance.action} →</Link>)}</div>
    {!ready && <p className="order-stale-note" role="status">Стан ще не оновлено. Дочекайтеся завантаження або повторіть оновлення перед наступною дією.</p>}
    <nav className="order-section-links" aria-label="Розділи замовлення"><a href="#order-items">Товари</a><a href="#order-delivery">Доставка</a><a href="#order-resolution">Повернення та проблеми</a><a href="#order-history">Історія</a></nav>
    <small className="order-time-note">Час подій — за Києвом. Показано лише підтверджені дані замовлення.</small>
  </section>;
}
