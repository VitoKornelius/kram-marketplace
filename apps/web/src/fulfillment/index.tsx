import { useStatusPageQuery } from "../status-page-query";
import { ChatStartButton } from "../chat";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Link, useParams } from "react-router-dom";
import type { BuyerStoreOrderDTO, CheckoutDeliveryInput, OrderHistoryDTO, OrderResolutionDTO, PaymentAllocationStatus, SellerOrderAction, SellerOrderListDTO, SellerOrderStatus, SellerStoreOrderDTO, ShipmentDTO, ShipOrderInput, ShippedAttentionListDTO, StoreOrderStatus } from "@marketplace/shared";
import { ApiError, errorMessage, useAuth } from "../auth";
import { Field, Loading, Notice } from "../components";
import { usePrivateRead } from "../checkout/hooks";
import { formatMoney } from "../products/money";
import { fulfillmentStore, useFulfillment, useFulfillmentReconcile } from "./hooks";
import { fulfillmentLocked, hasHistoryGap, normalizeShipment, receiptAcknowledgement, validShipment, type FulfillmentState } from "./state";
import { OrderResolutionPanel } from "../resolution/panels";
import { ResolutionNavigation, ResolutionNotice } from "../resolution/common";
import { useResolution, useResolutionReconcile } from "../resolution/hooks";
import { completionText, resolutionLocked, shipmentCompletionLabel } from "../resolution/state";
import "../checkout/checkout.css";
import "./fulfillment.css";
import { OrderProgress } from "./progress";
export { FulfillmentSession, useFulfillment, useFulfillmentReconcile } from "./hooks";

const statusNames: Record<StoreOrderStatus, string> = { PENDING_PAYMENT: "Очікує оплати", PAID: "Оплату підтверджено", CONFIRMED: "Підтверджено", PROCESSING: "Готується", SHIPPED: "Відправлено", COMPLETED: "Завершено", CANCELLED: "Скасовано", DISPUTED: "Спір", REFUNDED: "Повернено", EXPIRED: "Час оплати минув" };
const sellerStatuses: SellerOrderStatus[] = ["PAID", "CONFIRMED", "PROCESSING", "SHIPPED", "COMPLETED", "CANCELLED", "DISPUTED", "REFUNDED"];
const actionNames: Record<SellerOrderAction | "CONFIRM_RECEIPT", string> = { CONFIRM: "Підтвердити замовлення", START_PROCESSING: "Почати підготовку", SHIP: "Підтвердити відправлення", CONFIRM_RECEIPT: "Підтвердити отримання" };
const allocationNames: Record<PaymentAllocationStatus, string> = { HELD: "HELD · сума утримується в внутрішньому обліку", RELEASED: "RELEASED · сума розблокована для продавця в внутрішньому обліку", DISPUTED: "DISPUTED · сума в спорі", REFUNDED: "REFUNDED · суму повернено в внутрішньому обліку", PAID_OUT: "PAID_OUT · виплату позначено в внутрішньому обліку" };
const date = (value: string) => new Date(value).toLocaleString("uk-UA", { dateStyle: "medium", timeStyle: "short" });

function Page({ title, children, admin = false }: { title: string; children: ReactNode; admin?: boolean }) {
  return <main className="checkout-page fulfillment-page"><Link className="text-link" to={admin ? "/admin/stores" : "/seller"}>← {admin ? "Модерація" : "Мій магазин"}</Link><header className="checkout-heading"><span className="kicker">КРАМ / {admin ? "УВАГА ДО ЗАМОВЛЕНЬ" : "ОПЛАЧЕНІ ЗАМОВЛЕННЯ"}</span><h1>{title}</h1></header>{children}</main>;
}
export function FulfillmentDenied() {
  return <Notice kind="warning"><p>Не вдалося підтвердити доступ. Особисті дані приховано.</p><p><Link className="text-link" to="/profile">Перевірте профіль або увійдіть знову</Link>. Початкову непідтверджену дію можна уточнити лише після входу до того самого облікового запису.</p></Notice>;
}
export function FulfillmentNotice({ state }: { state: FulfillmentState }) {
  if (!state.command || state.phase === "idle") return null;
  const href = `${state.command.action === "CONFIRM_RECEIPT" ? "" : "/seller"}/orders/${encodeURIComponent(state.command.orderId)}`;
  if (state.phase === "pending") return <Notice><p>{actionNames[state.command.action]}…</p><p>Дочекайтеся відповіді перед наступною дією.</p></Notice>;
  if (state.phase === "uncertain") return <Notice kind="warning"><p><strong>Результат дії ще не підтверджено.</strong></p><p>Початковий запит збережений лише в цій вкладці для вашого облікового запису. Повторення уточнить його результат із тим самим ключем та даними.</p><p>{errorMessage(state.error)}</p><button type="button" className="button button-secondary" disabled={state.denied} onClick={() => { void fulfillmentStore.retry(); }}>Уточнити результат початкової дії</button><p><Link className="text-link" to={href}>Відкрити замовлення цієї дії</Link></p><p>До уточнення інші дії з виконанням замовлень призупинено. Не закривайте вкладку.</p></Notice>;
  if (state.phase === "confirmed") return <Notice kind="success"><p>Дію підтверджено. Завантажуємо актуальний стан замовлення.</p><Link className="text-link" to={href}>Відкрити замовлення</Link></Notice>;
  return <FulfillmentFailure error={state.error} />;
}
function FulfillmentFailure({ error }: { error: unknown }) {
  const code = error instanceof ApiError ? error.code : "";
  const messages: Record<string, string> = {
    TRACKING_ALREADY_USED: "Ця пара перевізника та номера відстеження вже використана. Перевірте обидва значення.",
    ORDER_HAS_ACTIVE_DISPUTE: "Замовлення має активний спір. Завершення та розблокування суми недоступні.",
    ORDER_HAS_ACTIVE_RETURN: "Замовлення має незавершене повернення. Завершення та розблокування суми недоступні.",
    VERSION_CONFLICT: "Замовлення змінилося. Оновлюємо його стан; перевірте дані перед новою дією.",
    STATUS_CONFLICT: "Стан замовлення не дозволяє цю дію. Оновлюємо дані із сервера.",
    VERSION_LIMIT_REACHED: "Досягнуто межі версії замовлення. Дія не виконана.",
    STORE_NOT_ACTIVE: "Поточний стан магазину не дозволяє виконати цю дію.",
  };
  return <Notice kind="error">{messages[code] || errorMessage(error)}</Notice>;
}
export function FulfillmentDemo() {
  return <div className="checkout-demo"><p>Оплата, утримання й розблокування суми — внутрішній облік. Реального списання, банківського переказу чи виплати продавцю немає. Сервіс не замовляє доставку в перевізника.</p></div>;
}
function CopyTracking({ value }: { value: string }) {
  const [message, setMessage] = useState("");
  return <><button type="button" className="button button-secondary order-copy" onClick={async () => { try { await navigator.clipboard.writeText(value); setMessage("Номер скопійовано"); } catch { setMessage("Не вдалося скопіювати. Виділіть номер і скопіюйте його вручну."); } }}>Скопіювати номер</button><span className="order-copy-status" role="status">{message}</span></>;
}
export function ShipmentPanel({ shipment, requestedCarrier, completionAuthority }: { shipment: ShipmentDTO | null; requestedCarrier: string; completionAuthority: OrderResolutionDTO["completionAuthority"] }) {
  return <section className="fulfillment-shipment" aria-label="Відомості про відправлення"><h3>Відправлення</h3><dl className="checkout-delivery-summary"><div><dt>Перевізник, вибраний під час оформлення</dt><dd>{requestedCarrier}</dd></div>
    {!shipment || shipment.status === "PENDING" ? <div><dt>Стан відправлення</dt><dd>Відправлення ще не підтверджене магазином.</dd></div> : <><div><dt>Фактичний перевізник</dt><dd>{shipment.carrier}{shipment.carrier !== requestedCarrier && <small className="fulfillment-difference">Відрізняється від вибраного під час оформлення.</small>}</dd></div><div><dt>Номер відстеження</dt><dd className="fulfillment-tracking">{shipment.trackingNumber}{shipment.trackingNumber && <CopyTracking key={shipment.trackingNumber} value={shipment.trackingNumber} />}</dd></div>{shipment.shippedAt && <div><dt>Відправлено</dt><dd><time dateTime={shipment.shippedAt}>{date(shipment.shippedAt)}</time></dd></div>}{shipment.receivedConfirmedAt && <div><dt>{shipmentCompletionLabel(completionAuthority)}</dt><dd><time dateTime={shipment.receivedConfirmedAt}>{date(shipment.receivedConfirmedAt)}</time></dd></div>}</>}
  </dl></section>;
}
export function FulfillmentHistory({ history }: { history: OrderHistoryDTO[] }) {
  return <section className="panel checkout-history"><h2>Історія замовлення</h2>{hasHistoryGap(history) && <p className="checkout-muted">Історія містить пропуск між збереженими подіями. Показано лише наявні записи в порядку, отриманому від сервера.</p>}{history.length ? <ol>{history.map(event => <li key={event.id}><span className="checkout-history-dot" aria-hidden="true" /><div><strong>{statusNames[event.toStatus]}</strong><p><time dateTime={event.createdAt}>{date(event.createdAt)}</time> · {event.actorType === "SYSTEM" ? "Система" : event.actorType === "BUYER" ? "Покупець" : event.actorType === "STORE" ? "Магазин" : "Адміністратор"}</p></div></li>)}</ol> : <p>Збережених подій поки немає.</p>}</section>;
}
function ConfirmationDialog({ title, children, confirmLabel, onConfirm, onCancel }: { title: string; children: ReactNode; confirmLabel: string; onConfirm: () => void; onCancel: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null); const cancel = useRef<HTMLButtonElement>(null); const id = useId();
  useEffect(() => {
    const opener = document.activeElement; const node = dialog.current;
    node?.showModal(); cancel.current?.focus();
    return () => { node?.close(); if (opener instanceof HTMLElement && opener.isConnected) opener.focus(); };
  }, []);
  return <dialog ref={dialog} className="fulfillment-dialog" aria-labelledby={`${id}-title`} aria-describedby={`${id}-body`} onCancel={event => { event.preventDefault(); onCancel(); }}><h2 id={`${id}-title`}>{title}</h2><div id={`${id}-body`}>{children}</div><div className="fulfillment-actions"><button type="button" ref={cancel} className="button button-secondary" onClick={onCancel}>Скасувати</button><button type="button" className="button button-primary" onClick={onConfirm}>{confirmLabel}</button></div></dialog>;
}
export function BuyerReceiptPanel({ order, ready }: { order: BuyerStoreOrderDTO; ready: boolean }) {
  const state = useFulfillment(); const resolution = useResolution(); const [consentVersion, setConsentVersion] = useState<number | null>(null);
  const terminalMessage = order.status === "CANCELLED" ? "Замовлення скасовано. Підтвердження отримання для нього недоступне." : order.status === "REFUNDED" ? "Суму в обліку за замовленням повернено. Підтвердження отримання для нього недоступне." : order.status === "EXPIRED" ? "Строк оплати минув; оформлення завершено без оплати. Підтвердження отримання для цього замовлення недоступне." : null;
  const allowed = !terminalMessage && order.canConfirmReceipt && ready && !fulfillmentLocked(state) && !resolutionLocked(resolution);
  useEffect(() => { if (!allowed) setConsentVersion(null); }, [allowed]);
  const reason = order.receiptBlockReason;
  const confirm = () => {
    if (consentVersion === null || !allowed) { setConsentVersion(null); return; }
    const expectedVersion = consentVersion; setConsentVersion(null);
    void fulfillmentStore.run({ orderId: order.id, action: "CONFIRM_RECEIPT", body: { expectedVersion, acknowledged: true } });
  };
  return <section className="fulfillment-receipt"><h3>Отримання замовлення</h3>
    {order.status === "COMPLETED" ? <p>{completionText(order.completionAuthority)} {order.allocation?.status === "RELEASED" ? "Суму розблоковано в внутрішньому обліку; це не реальна виплата." : "Стан суми наведено в внутрішньому обліку нижче."}</p> : terminalMessage ? <p>{terminalMessage}</p> : order.canConfirmReceipt ? <><p>Підтверджуйте лише після фактичного отримання й перевірки всіх товарів цього магазину.</p><button type="button" className="button button-primary" disabled={!allowed} onClick={() => setConsentVersion(order.version)}>Підтвердити отримання</button></> : <p>{reason === "ACTIVE_DISPUTE" ? "Підтвердження отримання недоступне: для замовлення відкритий спір. Сума не розблоковується." : reason === "ACTIVE_RETURN" ? "Підтвердження отримання недоступне: повернення за цим замовленням ще не завершене. Сума не розблоковується." : reason === "STATE_CONFLICT" ? "Поточний стан замовлення не дозволяє підтвердити отримання. Сума не розблоковується автоматично." : "Підтвердження стане доступним після відправлення, якщо стан замовлення дозволятиме його завершення."}</p>}
    {consentVersion !== null && allowed && <ConfirmationDialog title="Підтвердити отримання товарів?" confirmLabel="Так, я отримав товар" onCancel={() => setConsentVersion(null)} onConfirm={confirm}><p>{receiptAcknowledgement}</p><p>Після цього замовлення буде завершене. Звичайне повернення товарів і відкриття спору стануть недоступними.</p><p className="fulfillment-demo-note">У цьому середовищі «кошти — передано продавцю» означає розблокування суми в обліку. Реального переказу або виплати немає.</p></ConfirmationDialog>}
  </section>;
}
function Delivery({ delivery }: { delivery: CheckoutDeliveryInput }) {
  return <dl className="checkout-delivery-summary"><div><dt>Одержувач</dt><dd>{delivery.recipientFirstName} {delivery.recipientLastName}</dd></div><div><dt>Контакти</dt><dd>{delivery.recipientPhone}<br />{delivery.recipientEmail}</dd></div><div><dt>Доставка</dt><dd>{delivery.city}<br />{delivery.deliveryMethod === "BRANCH" ? `Відділення: ${delivery.branchNumber}` : `Кур’єром: ${delivery.addressLine}`}{delivery.postalCode && <><br />Індекс: {delivery.postalCode}</>}</dd></div>{delivery.deliveryNote && <div><dt>Примітка</dt><dd className="checkout-note-text">{delivery.deliveryNote}</dd></div>}</dl>;
}
function Pagination({ data, loading, setPage }: { data: { page: number; pageSize: number; total: number }; loading: boolean; setPage: (page: number) => void }) {
  return <nav className="checkout-pagination" aria-label="Сторінки замовлень"><button type="button" className="button button-secondary" disabled={loading || data.page <= 1} onClick={() => setPage(data.page - 1)}>Попередня</button><span>Сторінка {data.page} із {Math.max(1, Math.ceil(data.total / data.pageSize))} · Усього: {data.total}</span><button type="button" className="button button-secondary" disabled={loading || data.page * data.pageSize >= data.total} onClick={() => setPage(data.page + 1)}>Наступна</button></nav>;
}
export function SellerOrdersPage() {
  const auth = useAuth(); const state = useFulfillment(); const resolution = useResolution();
  return state.denied || resolution.denied ? <Page title="Замовлення магазину"><FulfillmentDenied /></Page> : <SellerOrderList key={`${auth.user?.id}:${auth.user?.status}`} />;
}
function SellerOrderTab({ value, label, active, onSelect }: { value: string; label: string; active: boolean; onSelect: (value: string) => void }) {
  const resource = usePrivateRead<SellerOrderListDTO>(`/seller/orders?page=1&pageSize=1${value ? `&status=${value}` : ""}`);
  return <button type="button" aria-current={active ? "page" : undefined} onClick={() => onSelect(value)}>{label}<small>{resource.error || !resource.data ? "—" : resource.data.total}</small></button>;
}
const sellerOrderNext: Record<string, string> = { PAID: "Підтвердити замовлення →", CONFIRMED: "Почати підготовку →", PROCESSING: "Додати дані відправлення →", SHIPPED: "Переглянути доставку →", COMPLETED: "Переглянути виконане замовлення →" };
function SellerOrderList() {
  const auth = useAuth(); const state = useFulfillment(); const { page, setPage, status, setStatus } = useStatusPageQuery(sellerStatuses);
  const resource = usePrivateRead<SellerOrderListDTO>(`/seller/orders?page=${page}&pageSize=20${status ? `&status=${status}` : ""}`); const data = resource.data;
  return <Page title="Замовлення магазину"><ResolutionNavigation context="SELLER" /><ResolutionNotice /><p>Оплачені замовлення вашого магазину. Підтверджуйте, готуйте та відправляйте кожне замовлення окремо.</p>{auth.user?.status === "BLOCKED" && <Notice kind="warning">Обліковий запис заблокований. Виконання власних уже оплачених замовлень залишається доступним.</Notice>}<FulfillmentNotice state={state} />
    <nav className="seller-order-tabs" aria-label="Етапи замовлень">{[["", "Усі"], ["PAID", "Нові"], ["CONFIRMED", "Підтверджені"], ["PROCESSING", "Готуються"], ["SHIPPED", "Відправлені"], ["COMPLETED", "Завершені"]].map(([value, label]) => <SellerOrderTab key={value} value={value!} label={label!} active={status === value} onSelect={setStatus} />)}</nav><div className="checkout-order-toolbar"><div className="field"><label htmlFor="seller-order-status">Стан замовлення</label><select id="seller-order-status" value={status} onChange={event => { setStatus(event.target.value); }}><option value="">Усі оплачені замовлення</option>{sellerStatuses.map(value => <option value={value} key={value}>{statusNames[value]}</option>)}</select></div><button type="button" className="button button-secondary" disabled={resource.status === "loading"} onClick={() => { void resource.refresh(); }}>Оновити замовлення</button></div>
    {!!resource.error && <FulfillmentFailure error={resource.error} />}{!data && !resource.error && <Loading>Завантажуємо замовлення магазину…</Loading>}
    {data && <>{data.items.length ? <div className="checkout-orders">{data.items.map(order => <article className="checkout-order-card" key={order.id}><div><span className="kicker">ЗАМОВЛЕННЯ</span><h2>№ {order.publicNumber}</h2><p>{date(order.createdAt)} · {order.lineCount} поз. · {order.unitCount} шт.</p><span className={`checkout-status checkout-status-${order.status.toLowerCase()}`}>{statusNames[order.status]}</span><p>{allocationNames[order.allocationStatus]}</p></div><div className="checkout-order-card-total"><strong>{formatMoney(order.itemsSubtotalMinor)}</strong><Link className="text-link" to={`/seller/orders/${encodeURIComponent(order.id)}`}>{sellerOrderNext[order.status] || "Переглянути замовлення →"}</Link></div></article>)}</div> : <section className="panel checkout-empty"><h2>Оплачених замовлень не знайдено</h2><p>{status ? "Спробуйте інший фільтр стану." : "Тут з’являться оплачені замовлення вашого магазину."}</p></section>}<Pagination data={data} loading={resource.status === "loading"} setPage={setPage} /></>}
  </Page>;
}
export function SellerOrderDetailPage() {
  const { orderId = "" } = useParams(); const auth = useAuth(); const state = useFulfillment(); const resolution = useResolution();
  return state.denied || resolution.denied ? <Page title="Замовлення магазину"><FulfillmentDenied /></Page> : <SellerOrderDetail key={`${auth.user?.id}:${auth.user?.status}:${orderId}`} orderId={orderId} />;
}
function SellerOrderDetail({ orderId }: { orderId: string }) {
  const auth = useAuth(); const resource = usePrivateRead<SellerStoreOrderDTO>(`/seller/orders/${encodeURIComponent(orderId)}`); const order = resource.data; const state = useFulfillmentReconcile(orderId, resource);
  const resolution = useResolutionReconcile("order", orderId, "SELLER", resource);
  return <Page title={order ? `Замовлення № ${order.publicNumber}` : "Деталі замовлення"}><ResolutionNavigation context="SELLER" /><ResolutionNotice state={resolution} /><FulfillmentDemo />{auth.user?.status === "BLOCKED" && <Notice kind="warning">Обліковий запис заблокований. Ви можете виконати власне вже оплачене замовлення.</Notice>}<FulfillmentNotice state={state} />
    {!!resource.error && <FulfillmentFailure error={resource.error} />}<button className="button button-secondary fulfillment-refresh" type="button" disabled={resource.status === "loading"} onClick={() => { void resource.refresh(); }}>Оновити стан</button>{!order && !resource.error && <Loading>Завантажуємо збережене замовлення…</Loading>}
    {order && <><div className="checkout-order-detail-intro"><span className={`checkout-status checkout-status-${order.status.toLowerCase()}`}>{statusNames[order.status]}</span><span>Оплату підтверджено {date(order.paidAt)}</span>{!order.isOwnStore && <ChatStartButton scope="STORE" storeOrderId={order.id}>Написати покупцю</ChatStartButton>}</div><OrderProgress order={order} audience="SELLER" ready={resource.status === "ready"} /><div id="order-actions"><SellerActions key={`${order.id}:${order.version}`} order={order} ready={resource.status === "ready"} /></div><div className="checkout-layout"><div className="checkout-detail-stack"><section id="order-items" className="checkout-store"><header><h2>Збережені товари</h2><p>Назви, варіанти та ціни на момент оформлення.</p></header><ul className="fulfillment-lines">{order.items.map(line => <li key={line.id}><div><h3>{line.productName}</h3>{line.variantName && <p>{line.variantName}</p>}{line.selectedOptions.length > 0 && <p>{line.selectedOptions.map(option => `${option.optionName}: ${option.valueName}`).join(" · ")}</p>}{line.sku && <p>Артикул: {line.sku}</p>}<p>{line.quantity} шт. × {formatMoney(line.unitPriceMinor)}</p>{line.regularUnitPriceMinor !== line.unitPriceMinor && <p>Звичайна ціна: <del>{formatMoney(line.regularUnitPriceMinor)}</del></p>}</div><strong>{formatMoney(line.lineTotalMinor)}</strong></li>)}</ul><footer><span>Сума товарів</span><strong>{formatMoney(order.itemsSubtotalMinor)}</strong></footer></section><div id="order-resolution"><OrderResolutionPanel order={order} context="SELLER" ready={resource.status === "ready"} /></div><div id="order-history"><FulfillmentHistory history={order.history} /></div></div><aside id="order-delivery" className="panel checkout-review"><h2>Доставка</h2><Delivery delivery={order.delivery} /><ShipmentPanel shipment={order.shipment} requestedCarrier={order.delivery.requestedCarrier} completionAuthority={order.completionAuthority} /><section className="checkout-allocation"><h3>Облік коштів</h3><p>{allocationNames[order.allocationStatus]}</p><dl className="checkout-delivery-summary"><div><dt>Комісія платформи ({order.financial.commissionRateBps / 100}%)</dt><dd>{formatMoney(order.financial.platformFeeMinor)}</dd></div><div><dt>Сума продавця</dt><dd>{formatMoney(order.financial.sellerAmountMinor)}</dd></div></dl><p>RELEASED означає розблокування суми в внутрішньому обліку, а не реальну виплату продавцю.</p></section></aside></div></>}
  </Page>;
}
function SellerActions({ order, ready }: { order: SellerStoreOrderDTO; ready: boolean }) {
  const state = useFulfillment(); const resolution = useResolution(); const [carrier, setCarrier] = useState(order.delivery.requestedCarrier); const [tracking, setTracking] = useState(""); const [dispatch, setDispatch] = useState<ShipOrderInput | null>(null);
  const permitted: SellerOrderAction | null = order.status === "PAID" ? "CONFIRM" : order.status === "CONFIRMED" ? "START_PROCESSING" : order.status === "PROCESSING" ? "SHIP" : null;
  const next = permitted && order.availableActions.includes(permitted) ? permitted : null;
  const allowed = ready && !fulfillmentLocked(state) && !resolutionLocked(resolution); const input = normalizeShipment(order.version, carrier, tracking);
  const run = (action: SellerOrderAction, body: ShipOrderInput | { expectedVersion: number }) => { if (!allowed || next !== action) return; void fulfillmentStore.run({ orderId: order.id, action, body }); };
  return <section className="panel fulfillment-next"><h2>Виконання замовлення</h2>{next === "SHIP" ? <form onSubmit={event => { event.preventDefault(); if (allowed && validShipment(input)) setDispatch(input); }}><p>Вкажіть фактичні дані вже підготовленого відправлення. Після підтвердження змінити їх не можна.</p><p>Покупець вибрав: <strong>{order.delivery.requestedCarrier}</strong>.</p><Field id="fulfillment-carrier" label="Фактичний перевізник" required maxLength={80} value={carrier} disabled={!allowed} onChange={event => setCarrier(event.target.value)} /><Field id="fulfillment-tracking" label="Номер відстеження" required maxLength={120} value={tracking} disabled={!allowed} onChange={event => setTracking(event.target.value)} />{input.carrier !== order.delivery.requestedCarrier && <p className="fulfillment-difference">Фактичний перевізник відрізняється від вибору покупця. Перевірте зміну перед відправленням.</p>}<button type="submit" className="button button-primary" disabled={!allowed || !validShipment(input)}>Перевірити відправлення</button></form> : next ? <><p>{next === "CONFIRM" ? "Підтвердьте прийняття оплаченого замовлення магазином." : "Почніть підготовку товарів до відправлення."}</p><button type="button" className="button button-primary" disabled={!allowed} onClick={() => run(next, { expectedVersion: order.version })}>{actionNames[next]}</button></> : <p>{order.status === "SHIPPED" ? "Відправлення збережено. Очікуємо явного підтвердження отримання покупцем. Час очікування не завершує замовлення автоматично." : order.status === "COMPLETED" ? completionText(order.completionAuthority) : "Для поточного стану наступна дія виконання недоступна. Перевірте історію та стан суми в обліку."}</p>}
    {dispatch && allowed && next === "SHIP" && <ConfirmationDialog title="Підтвердити відправлення?" confirmLabel="Так, замовлення відправлено" onCancel={() => setDispatch(null)} onConfirm={() => { const body = dispatch; setDispatch(null); run("SHIP", body); }}><p>Підтверджуйте лише фактичне відправлення товарів цього замовлення. Після підтвердження перевізник і номер відстеження залишаться незмінними.</p><dl className="checkout-delivery-summary"><div><dt>Вибір покупця</dt><dd>{order.delivery.requestedCarrier}</dd></div><div><dt>Фактичний перевізник</dt><dd>{dispatch.carrier}</dd></div><div><dt>Номер відстеження</dt><dd>{dispatch.trackingNumber}</dd></div></dl>{dispatch.carrier !== order.delivery.requestedCarrier && <p className="fulfillment-difference">Ви підтверджуєте іншого перевізника, ніж вибрав покупець.</p>}<p className="fulfillment-demo-note">Ця дія зберігає дані в маркетплейсі; вона не створює відправлення у службі доставки.</p></ConfirmationDialog>}
  </section>;
}
export function AdminShippedAttentionPage() {
  const auth = useAuth();
  return <AttentionList key={`${auth.user?.id}:${auth.user?.status}`} />;
}
function AttentionList() {
  const [page, setPage] = useState(1); const resource = usePrivateRead<ShippedAttentionListDTO>(`/admin/orders/shipped-attention?page=${page}&pageSize=20`); const data = resource.data;
  return <Page title="Відправлення, що потребують уваги" admin><p>Замовлення, відправлені понад 14 повних діб тому, отримання яких ще не підтверджено. Сума в обліку залишається в стані HELD.</p><Notice><p>Цей список лише для перегляду. Тривале очікування не завершує замовлення та не розблоковує суму в обліку автоматично.</p></Notice><FulfillmentDemo /><button type="button" className="button button-secondary fulfillment-refresh" disabled={resource.status === "loading"} onClick={() => { void resource.refresh(); }}>Оновити список</button>
    {!!resource.error && <FulfillmentFailure error={resource.error} />}{!data && !resource.error && <Loading>Завантажуємо відправлення…</Loading>}{data && <><div className="fulfillment-attention-total" role="status"><h2>Потребують уваги: {data.total}</h2><p>Станом на <time dateTime={data.asOf}>{date(data.asOf)}</time>. Лічильник і список отримані разом.</p></div>{data.items.length ? <div className="checkout-orders">{data.items.map(item => <article className="panel fulfillment-attention-card" key={item.storeOrderId}><h3>Замовлення № {item.publicNumber}</h3><Link className="text-link" to={`/admin/orders/${encodeURIComponent(item.storeOrderId)}`}>Переглянути замовлення</Link><p><strong>{item.store.name}</strong> · {item.store.status === "BLOCKED" ? "Магазин заблоковано" : item.store.status === "ACTIVE" ? "Магазин активний" : "Магазин неактивний"}{item.ownerBlocked ? " · Власника заблоковано" : ""}</p><dl className="checkout-delivery-summary"><div><dt>Відправлено</dt><dd>{date(item.shippedAt)}</dd></div><div><dt>Межа 336 годин після відправлення</dt><dd>{date(item.attentionAfter)}</dd></div><div><dt>Перевізник та номер відстеження</dt><dd>{item.carrier}<br />{item.trackingNumber}</dd></div><div><dt>Сума товарів</dt><dd>{formatMoney(item.itemsSubtotalMinor)}</dd></div><div><dt>Стан</dt><dd>Відправлено · HELD</dd></div></dl>{item.hasActiveDispute && <p>Є активний спір.</p>}{item.hasActiveReturn && <p>Є незавершене повернення.</p>}</article>)}</div> : <section className="panel checkout-empty"><h2>Немає відправлень за цими умовами</h2><p>Оновлення сторінки покаже замовлення, які перетнули часову межу.</p></section>}<Pagination data={data} loading={resource.status === "loading"} setPage={setPage} /></>}
  </Page>;
}
