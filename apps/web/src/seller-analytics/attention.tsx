import { Link } from "react-router-dom";
import type { SellerAnalyticsOverviewDTO } from "@marketplace/shared";
import type { ProductList } from "../products/types";
import { useSellerRead } from "./hooks";
import { Panel, Resource } from "./common";
import "./attention.css";

export function SellerAttention({ data }: { data: SellerAnalyticsOverviewDTO }) {
  const drafts = useSellerRead<ProductList>("/seller/products?status=DRAFT&page=1&pageSize=5");
  const tasks = [...data.attention, { key: "stockLow", label: "Товари закінчуються", count: data.stock.positiveLow, href: "/seller/products?view=inventory&stockState=LOW" }, { key: "stockOut", label: "Нульові залишки", count: data.stock.out, href: "/seller/products?view=inventory&stockState=OUT" }, { key: "reviews", label: "Відгуки без відповіді", count: data.ratings.awaitingReply, href: "/seller/reviews?type=STORE_REVIEW&status=PUBLISHED&reply=ABSENT" }];
  const waiting = new Set(["order_SHIPPED", "dispute_UNDER_REVIEW", "return_APPROVED", "return_RETURN_RECEIVED"]);
  const uniqueTasks = [...new Map(tasks.map(task => [task.href, task])).values()];
  const actions = uniqueTasks.filter(t => t.count > 0 && !waiting.has(t.key));
  const tracked = uniqueTasks.filter(t => t.count > 0 && waiting.has(t.key));
  const tips: Record<string, string> = { order_PAID: "Перевірити й підтвердити замовлення", order_CONFIRMED: "Почати підготовку товарів", order_PROCESSING: "Вказати відправлення покупцеві", unreadChat: "Відповісти покупцям", stockLow: "Перевірити й поповнити залишки", stockOut: "Уточнити наявність позицій", reviews: "Подякувати або допомогти покупцеві", dispute_OPEN: "Переглянути звернення", return_REQUESTED: "Розглянути запит покупця", return_RETURN_SHIPPED: "Перевірити повернене відправлення" };
  return <Panel title="Потребує уваги" note="Поточні справи магазину за весь час. Натисніть картку, щоб перейти до потрібних замовлень або товарів.">
    {actions.length ? <div className="seller-attention-grid">{actions.map(t => <Link className="seller-attention-card" key={t.key} to={t.href}><span className="seller-attention-count">{t.count}</span><strong>{t.label}</strong><span>{tips[t.key] || "Переглянути та виконати наступну дію"} →</span></Link>)}</div> : <p className="seller-attention-clear">✓ У поточних чергах немає справ, які потребують вашої дії.</p>}
    <div className="seller-draft-attention"><h3>Завершіть підготовку товарів</h3><Resource resource={drafts}>{list => <>{list.pagination.total ? <><p>Збережені чернетки: <strong>{list.pagination.total}</strong>. Перевірте фото, опис і характеристики перед публікацією.</p><ul>{list.items.map(p => { const notes = [!p.primaryImage ? "Додайте фото" : null, p.description.replace(/<[^>]*>/g, " ").replace(/&nbsp;/g, " ").trim().length < 60 ? "Доповніть опис" : null].filter(Boolean); return <li key={p.id}><Link to={`/seller/products/${p.id}${!p.primaryImage ? "#product-photos" : "#product-information"}`}><strong>{p.name}</strong><span>{notes.join(" · ") || "Перевірте готовність і опублікуйте"} →</span></Link></li>; })}</ul><Link className="text-link" to="/seller/products?status=DRAFT">Усі чернетки →</Link></> : <p>Незавершених чернеток немає. Можна додати новий товар.</p>}</>}</Resource></div>
    {!!tracked.length && <details className="seller-attention-tracking"><summary>На контролі · {tracked.length} черги</summary><div className="sa-attention">{tracked.map(t => <Link to={t.href} key={t.key}><span>{t.label}</span><strong>{t.count}</strong><span>→</span></Link>)}</div></details>}
    <p className="sa-note">Залишки рахуються за обліковими позиціями, включно з варіантами та чернетками. Пороги визначає магазин.</p>
  </Panel>;
}
