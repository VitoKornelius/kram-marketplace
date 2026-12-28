import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import type { BuyerOverviewDTO, BuyerOverviewOrderDTO, OverviewBucket, StoreOrderStatus } from "@marketplace/shared";
import { errorMessage, useAuth } from "../auth";
import { usePrivateRead } from "../checkout/hooks";
import { Loading, Notice } from "../components";
import { formatMoney } from "../products/money";
import { disputeStatuses } from "../resolution/common";
import { returnStatuses } from "../returns/state";
import "./discovery.css";

const orderStatuses: Record<StoreOrderStatus, string> = { PENDING_PAYMENT: "Очікує оплати", PAID: "оплату підтверджено", CONFIRMED: "Підтверджено", PROCESSING: "Готується", SHIPPED: "Відправлено", COMPLETED: "Завершено", CANCELLED: "Скасовано", DISPUTED: "Спір", REFUNDED: "Повернено", EXPIRED: "Час оплати минув" };
const quickLinks = [["/orders", "Замовлення"], ["/cart", "Кошик"], ["/favorites", "Обране"], ["/compare", "Порівняння"], ["/messages", "Повідомлення"], ["/notifications", "Сповіщення"], ["/account/reviews", "Мої відгуки"], ["/account/reports", "Мої скарги"], ["/profile", "Особисті дані"], ["/account/notification-settings", "Налаштування сповіщень"]];

export function BuyerAccountPage() {
  const auth = useAuth(); const resource = usePrivateRead<BuyerOverviewDTO>("/account/overview");
  return <main className="discovery-page"><header className="discovery-heading"><span className="kicker">ВАШІ ПОКУПКИ</span><h1>Мій кабінет</h1><p>{auth.user?.firstName ? `${auth.user.firstName}, тут` : "Тут"} зібрані ваші замовлення та звернення.</p></header><nav className="account-quick-links" aria-label="Розділи кабінету">{quickLinks.map(([href, label]) => <Link key={href} className="button button-secondary" to={href!}>{label}</Link>)}</nav>
    <div className="discovery-refresh"><button type="button" className="button button-secondary" disabled={resource.status === "loading"} onClick={() => { void resource.refresh(true); }}>Оновити огляд</button></div>
    {!!resource.error && <Notice kind="error">{errorMessage(resource.error)}</Notice>}{resource.status === "loading" && <Loading>Оновлюємо ваш кабінет…</Loading>}
    {resource.data && !resource.error && <BuyerOverviewContent data={resource.data} />}
  </main>;
}

function OverviewSection<T>({ title, href, bucket, children }: { title: string; href: string; bucket: OverviewBucket<T>; children: ReactNode }) {
  return <section className="panel account-section"><header><h2>{title}</h2><span>Усього: {bucket.total}</span></header>{bucket.items.length ? <><ul className="account-items">{children}</ul><p className="form-note">Показано {bucket.items.length} із {bucket.total}.</p></> : <p className="form-note">Зараз тут немає записів.</p>}<Link className="text-link" to={href}>Переглянути розділ</Link></section>;
}

function OverviewOrders({ title, href = "/orders", bucket, receipt = false }: { title: string; href?: string; bucket: OverviewBucket<BuyerOverviewOrderDTO>; receipt?: boolean }) {
  return <OverviewSection title={title} href={href} bucket={bucket}>{bucket.items.map(order => <li key={order.id}><Link to={order.href}>Замовлення № {order.publicNumber}</Link><strong>{order.store.name}</strong><span>{orderStatuses[order.status]} · {formatMoney(order.itemsSubtotalMinor)}</span>{receipt && (order.canConfirmReceipt ? <Link className="text-link" to={order.href}>Перевірити й підтвердити отримання</Link> : <span className="form-note">Отримання зараз не можна підтвердити. Причина доступна в замовленні.</span>)}</li>)}</OverviewSection>;
}

export function BuyerOverviewContent({ data }: { data: BuyerOverviewDTO }) {
  return <>{data.accountStatus === "BLOCKED" && <Notice kind="warning">Нові покупки для цього облікового запису недоступні. Історія та виконання оплачених замовлень, спори й повернення залишаються доступними.</Notice>}<p className="form-note">Станом на {new Date(data.asOf).toLocaleString("uk-UA")} · До {data.sampleLimit} записів у кожному розділі.</p><div className="account-overview-grid">
    <OverviewOrders title="Активні замовлення" bucket={data.activeOrders} />
    <OverviewOrders title="Відправлені замовлення" href="/orders?status=SHIPPED" bucket={data.shippedOrders} receipt />
    <OverviewSection title="Повернення в роботі" href="/returns" bucket={data.activeReturns}>{data.activeReturns.items.map(item => <li key={item.id}><Link to={item.href}>Повернення № {item.publicNumber}</Link><span>Замовлення № {item.orderPublicNumber}</span><span>{returnStatuses[item.status]}</span></li>)}</OverviewSection>
    <OverviewSection title="Відкриті спори" href="/disputes" bucket={data.openDisputes}>{data.openDisputes.items.map(item => <li key={item.id}><Link to={item.href}>Спір № {item.publicNumber}</Link><span>Замовлення № {item.orderPublicNumber}</span><span>{disputeStatuses[item.status]}</span></li>)}</OverviewSection>
    <OverviewSection title="Можна залишити відгук" href="/account/reviews" bucket={data.eligibleReviews}>{data.eligibleReviews.items.map(item => <li key={`${item.type}:${item.targetId}:${item.storeOrderId}`}><strong>{item.targetName}</strong><span>{item.type === "PRODUCT_REVIEW" ? "Відгук про товар" : "Відгук про магазин"} · Замовлення № {item.orderPublicNumber}</span><Link className="text-link" to={item.href}>Відкрити замовлення для відгуку</Link></li>)}</OverviewSection>
    <OverviewOrders title="Останні замовлення" bucket={data.recentOrders} />
  </div></>;
}
