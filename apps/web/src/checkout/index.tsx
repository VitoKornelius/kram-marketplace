import { OrderProgress } from "../fulfillment/progress";
import { ChatStartButton } from "../chat";
import { OrderReviewEligibilityPanel } from "../reviews";
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Link, useLocation, useNavigate, useParams } from "react-router-dom";
import { ArrowRight, CheckCircle2, Clock3, ImageOff, PackageCheck, Truck } from "lucide-react";
import type { BuyerCheckoutDTO, BuyerOrderListDTO, BuyerStoreOrderDTO, BuyerStoreOrderSummaryDTO, CheckoutCreatedReceipt, CheckoutDeliveryInput, DemoPaymentReceipt, PaymentAllocationStatus, PurchaseLineSnapshotDTO, StoreOrderStatus } from "@marketplace/shared";
import { ApiError, errorMessage, useAuth } from "../auth";
import { Field, Loading, Notice } from "../components";
import { cartStore, useCart } from "../cart/hooks";
import { cartLocked } from "../cart/state";
import { formatMoney } from "../products/money";
import { checkoutStore, useCheckout, usePrivateRead } from "./hooks";
import { changeDeliveryMode, checkoutLocked, checkoutSourceItemIds, checkoutSelection, quoteMatchesScope, emptyDelivery, normalizeDelivery, serverRemaining, type CheckoutState } from "./state";
import { BuyerReceiptPanel, FulfillmentHistory, FulfillmentNotice, ShipmentPanel, useFulfillment, useFulfillmentReconcile } from "../fulfillment";
import { CheckoutCancelPanel, OrderResolutionPanel } from "../resolution/panels";
import { ResolutionNavigation, ResolutionNotice } from "../resolution/common";
import { useResolution, useResolutionReconcile } from "../resolution/hooks";
import { resolutionLocked } from "../resolution/state";
import "./checkout.css";
export { CheckoutSession } from "./hooks";

const statuses: Record<StoreOrderStatus, string> = { PENDING_PAYMENT: "Очікує оплати", PAID: "Оплату підтверджено", CONFIRMED: "Підтверджено", PROCESSING: "Готується", SHIPPED: "Відправлено", COMPLETED: "Завершено", CANCELLED: "Скасовано", DISPUTED: "Спір", REFUNDED: "Повернено", EXPIRED: "Час оплати минув" };
const allocations: Record<PaymentAllocationStatus, string> = { HELD: "HELD — внутрішній облік", DISPUTED: "Спір", RELEASED: "Розблоковано", REFUNDED: "Повернено", PAID_OUT: "Виплачено" };
const date = (value: string) => new Date(value).toLocaleString("uk-UA", { dateStyle: "medium", timeStyle: "short" });
const checkoutPending = (value: BuyerCheckoutDTO) => value.status === "PENDING_PAYMENT";
const orderPending = (value: BuyerStoreOrderDTO) => value.status === "PENDING_PAYMENT";
const ordersPending = (value: BuyerOrderListDTO) => value.items.some(item => item.status === "PENDING_PAYMENT");

function Page({ title, intro, back = "/cart", backLabel = "До кошика", children }: { title: string; intro?: string; back?: string; backLabel?: string; children: ReactNode }) {
  return <main className="checkout-page"><Link className="text-link" to={back}>← {backLabel}</Link><header className="checkout-heading"><span className="kicker">КРАМ / ВАШІ ПОКУПКИ</span><h1>{title}</h1>{intro && <p>{intro}</p>}</header>{children}</main>;
}
function DemoNotice() {
  return <div className="checkout-demo"><p>Реальні гроші не списуються, дані картки не потрібні. Товари не резервуються. Доставку одержувач оплачує перевізнику окремо; її вартість не входить у суму товарів.</p></div>;
}
function BlockedPurchase() {
  return <Page title="Оформлення недоступне"><Notice kind="warning">Для цього облікового запису нові покупки недоступні. <Link className="text-link" to="/orders">Переглянути оплачені замовлення</Link> або <Link className="text-link" to="/profile">перевірити профіль</Link>.</Notice></Page>;
}
function SessionDenied() {
  return <Page title="Перевірте доступ"><Notice kind="warning">Не вдалося підтвердити доступ до покупок. Особисті дані приховано. <Link className="text-link" to="/profile">Перевірте профіль або увійдіть знову</Link>. Результат непідтвердженої дії можна уточнити після відновлення цього облікового запису.</Notice></Page>;
}

function Failure({ error, names = {} }: { error: unknown; names?: Record<string, string> }) {
  if (!error) return null;
  const api = error instanceof ApiError ? error : null;
  const details = api?.businessDetails;
  const changes = details && "priceChanges" in details ? details.priceChanges : [];
  const stock = details && "stockChanges" in details ? details.stockChanges : [];
  const unavailable = details && "unavailableItems" in details ? details.unavailableItems : [];
  const requiresCart = api && ["VERSION_CONFLICT", "CHECKOUT_SELECTION_EMPTY", "CHECKOUT_ITEMS_UNAVAILABLE", "INSUFFICIENT_STOCK", "CHECKOUT_AMOUNT_LIMIT_EXCEEDED", "CHECKOUT_QUOTE_STALE", "CHECKOUT_QUOTE_EXPIRED"].includes(api.code);
  return <Notice kind={api?.code === "MAINTENANCE_MODE" ? "warning" : "error"}><p>{errorMessage(error)}</p>{api?.code === "MAINTENANCE_MODE" && <p>Введені дані доставки збережено в цій вкладці. Повторіть перегляд суми після відновлення покупок.</p>}
    {changes.length > 0 && <><p>Перевірте нові ціни. Потрібні новий перегляд суми та ваше окреме підтвердження.</p><ul className="checkout-error-lines">{changes.map((line, index) => {
      const id = line.sourceCartItemId ?? line.orderItemId;
      return <li key={id}><strong>{names[id] || `Позиція ${index + 1}`}</strong><span>Ціна за шт.: {formatMoney(line.oldUnitPriceMinor)} → {formatMoney(line.newUnitPriceMinor)}</span>{line.oldRegularUnitPriceMinor !== line.newRegularUnitPriceMinor && <span>Звичайна ціна: {formatMoney(line.oldRegularUnitPriceMinor)} → {formatMoney(line.newRegularUnitPriceMinor)}</span>}</li>;
    })}</ul><Link className="text-link" to="/checkout">Переглянути оформлення заново</Link></>}
    {stock.length > 0 && <ul>{stock.map((line, index) => <li key={line.sourceCartItemId ?? line.orderItemId}>{names[line.sourceCartItemId ?? line.orderItemId] || `Позиція ${index + 1}`}: зараз доступно {line.availableQuantity} шт.</li>)}</ul>}
    {unavailable.length > 0 && <ul>{unavailable.map((line, index) => <li key={line.sourceCartItemId ?? line.orderItemId}>{names[line.sourceCartItemId ?? line.orderItemId] || `Позиція ${index + 1}`}: товар зараз недоступний.</li>)}</ul>}
    {requiresCart && <p>Поверніться до кошика, перевірте вибрані товари й кількості, а потім перегляньте нову суму. <Link className="text-link" to="/cart">До кошика</Link></p>}
    {details && "checkoutId" in details && <Link className="text-link" to={`/checkout/${details.checkoutId}`}>Відкрити вже створене оформлення</Link>}
  </Notice>;
}

function CommandNotice({ state, names }: { state: CheckoutState; names?: Record<string, string> }) {
  if (!state.command || state.operation.phase === "idle") return null;
  const { operation, command } = state;
  const maintenance = operation.error instanceof ApiError && operation.error.code === "MAINTENANCE_MODE";
  if (operation.phase === "pending") return <Notice><p>{operation.label}…</p><p>Дочекайтеся відповіді перед наступною дією.</p></Notice>;
  if (operation.phase === "uncertain") return <Notice kind="warning"><p>{maintenance ? "Нові покупки та оплату тимчасово призупинено. Повторіть збережену дію після відновлення покупок. Строк уже створеного оформлення не подовжується." : `Результат дії «${operation.label}» ще не підтверджено.`}</p><p>Початковий запит збережений у цій вкладці для вашого облікового запису. Повторення уточнить його результат із тим самим ключем.</p><p>{errorMessage(operation.error)}</p><button type="button" className="button button-secondary" disabled={state.denied} onClick={() => { void checkoutStore.retry(); }}>{maintenance ? "Повторити збережену дію" : "Уточнити результат початкової дії"}</button>{command.checkoutId && <p><Link className="text-link" to={`/checkout/${command.checkoutId}`}>Переглянути стан цього оформлення</Link></p>}<p className="form-note">До уточнення результату інші дії з оплатою призупинено. Не закривайте вкладку.</p></Notice>;
  if (operation.phase === "confirmed") {
    const receipt = operation.result as { checkoutId: string };
    return <Notice kind="success"><p>Дію підтверджено. Завантажуємо збережений стан.</p><Link className="text-link" to={`/checkout/${receipt.checkoutId}`}>Відкрити оформлення</Link></Notice>;
  }
  return <Failure error={operation.error} names={names} />;
}

function SnapshotImage({ line }: { line: PurchaseLineSnapshotDTO }) {
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [line.imageUrl]);
  return <div className="checkout-image">{line.imageUrl && !failed ? <img src={line.imageUrl} alt={line.productName} loading="lazy" onError={() => setFailed(true)} /> : <span><ImageOff size={22} aria-hidden="true" /><small>Фото недоступне</small></span>}</div>;
}
function SnapshotLines({ items }: { items: PurchaseLineSnapshotDTO[] }) {
  return <ul className="checkout-lines">{items.map((line, index) => <li key={`${line.productId}:${line.variantId ?? "simple"}:${index}`}><SnapshotImage line={line} /><div className="checkout-line-description"><h3>{line.productName}</h3>{line.variantName && <p>{line.variantName}</p>}{line.selectedOptions.length > 0 && <p className="checkout-options">{line.selectedOptions.map(option => `${option.optionName}: ${option.valueName}`).join(" · ")}</p>}{line.sku && <p className="checkout-muted">Артикул: {line.sku}</p>}<p>{line.quantity} шт. × {formatMoney(line.unitPriceMinor)}</p>{line.regularUnitPriceMinor !== line.unitPriceMinor && <p className="checkout-muted">Звичайна ціна: <del>{formatMoney(line.regularUnitPriceMinor)}</del></p>}</div><div className="checkout-line-total"><small>Сума позиції</small><strong>{formatMoney(line.lineTotalMinor)}</strong></div></li>)}</ul>;
}
function DeliverySummary({ delivery }: { delivery: CheckoutDeliveryInput }) {
  return <dl className="checkout-delivery-summary"><div><dt>Одержувач</dt><dd>{delivery.recipientFirstName} {delivery.recipientLastName}</dd></div><div><dt>Контакти</dt><dd>{delivery.recipientPhone}<br />{delivery.recipientEmail}</dd></div><div><dt>Доставка</dt><dd>{delivery.requestedCarrier} · {delivery.city}<br />{delivery.deliveryMethod === "BRANCH" ? `Відділення: ${delivery.branchNumber}` : `Кур’єром: ${delivery.addressLine}`}{delivery.postalCode && <><br />Індекс: {delivery.postalCode}</>}</dd></div>{delivery.deliveryNote && <div><dt>Примітка</dt><dd className="checkout-note-text">{delivery.deliveryNote}</dd></div>}</dl>;
}

export function CheckoutPage() {
  const auth = useAuth(); const state = useCheckout(); const location = useLocation();
  if (state.denied) return <SessionDenied />;
  if (auth.user?.status !== "ACTIVE") return <BlockedPurchase />;
  let sourceCartItemIds: string[] | undefined;
  try { sourceCartItemIds = checkoutSourceItemIds(location.search); } catch (error) { return <Page title="Перевірте позицію оформлення"><Notice kind="error">{error instanceof Error ? error.message : "Некоректна адреса."}</Notice><Link className="text-link" to="/cart">До кошика</Link></Page>; }
  return <CheckoutForm key={`${auth.user.id}:${sourceCartItemIds?.join(",") ?? "selected"}`} sourceCartItemIds={sourceCartItemIds} />;
}
function CheckoutForm({ sourceCartItemIds }: { sourceCartItemIds?: string[] }) {
  const state = useCheckout(); const cartState = useCart(); const cart = cartState.data; const navigate = useNavigate();
  const [delivery, setDelivery] = useState(emptyDelivery); const [now, setNow] = useState(Date.now());
  const received = useRef({ id: "", time: 0 }); const reviewHeading = useRef<HTMLHeadingElement>(null);
  const quote = state.quote;
  if (quote && received.current.id !== quote.quoteId) received.current = { id: quote.quoteId, time: Date.now() };
  useEffect(() => { void cartStore.refresh(); return () => checkoutStore.clearQuote(); }, []);
  useEffect(() => { if (cart) checkoutStore.invalidateCart(cart.id, cart.version); }, [cart?.id, cart?.version, quote?.quoteId]);
  useEffect(() => {
    if (!quote) return;
    reviewHeading.current?.focus();
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [quote?.quoteId]);
  useEffect(() => {
    if (state.operation.phase === "confirmed" && state.command?.kind === "create") navigate(`/checkout/${(state.operation.result as CheckoutCreatedReceipt).checkoutId}`, { replace: true });
  }, [state.operation.phase, state.operation.result, state.command?.kind, navigate]);
  const names = Object.fromEntries((cart?.groups.flatMap(group => group.items) ?? []).map(item => [item.id, `${item.product.name}${item.variantLabel ? `, ${item.variantLabel}` : ""}`]));
  const fields = state.previewError instanceof ApiError ? Object.fromEntries(state.previewError.details.map(detail => [detail.field.replace(/^delivery\./, ""), detail.message])) : {};
  const selection = checkoutSelection(cart, sourceCartItemIds);
  const locked = checkoutLocked(state); const canPreview = selection.ready && cartState.status === "ready" && !cartLocked(cartState) && !locked && !state.previewPending;
  const quoteCurrent = !!quote && quoteMatchesScope(quote, sourceCartItemIds) && !!cart && quote.cartId === cart.id && quote.cartVersion === cart.version && serverRemaining(quote.expiresAt, quote.serverNow, received.current.time, now) > 0;
  const update = (key: keyof CheckoutDeliveryInput, value: string) => { checkoutStore.clearQuote(); setDelivery(current => ({ ...current, [key]: value })); };
  const field = (key: keyof CheckoutDeliveryInput, label: string, maxLength: number, extra: Record<string, unknown> = {}) => <Field id={`delivery-${key}`} label={label} value={delivery[key] ?? ""} maxLength={maxLength} required error={fields[key]} disabled={locked || state.previewPending} onChange={event => update(key, event.target.value)} {...extra} />;
  const preview = (event: FormEvent) => { event.preventDefault(); if (canPreview && cart) void checkoutStore.preview({ expectedCartVersion: cart.version, delivery: normalizeDelivery(delivery), ...(sourceCartItemIds ? { sourceCartItemIds } : {}) }); };
  const create = () => {
    if (!quote || !quoteCurrent || !canPreview) return;
    void checkoutStore.run({ kind: "create", request: { path: "/checkouts", method: "POST", body: { quoteId: quote.quoteId, quoteToken: quote.quoteToken }, label: "Створити оформлення", kind: "create" } });
  };
  return <Page title="Оформлення замовлення" intro="Вкажіть доставку, перегляньте точну суму товарів і підтвердьте оформлення."><DemoNotice /><CommandNotice state={state} names={names} />
    {!cart && cartState.status !== "error" && <Loading>Завантажуємо вибрані товари…</Loading>}
    {cartState.status === "error" && <Notice kind="error"><p>{errorMessage(cartState.error)}</p><button className="button button-secondary" type="button" onClick={() => { void cartStore.refresh(); }}>Оновити кошик</button></Notice>}
    {sourceCartItemIds && <Notice><strong>Швидке оформлення однієї позиції</strong><p>Інші товари та їхній вибір у кошику зберігаються. До оформлення входить уся поточна кількість цієї позиції, включно з доданою раніше.</p>{selection.items.map(item => <p key={item.id}>{item.product.name}{item.variantLabel ? ` · ${item.variantLabel}` : ""} — {item.quantity} шт.</p>)}<Link className="text-link" to="/cart">Змінити кількість у кошику</Link></Notice>}
    {cart && !selection.ready && <Notice kind="warning">Щоб продовжити, виберіть доступні товари та перевірте їхню кількість. <Link className="text-link" to="/cart">Перейти до кошика</Link></Notice>}
    {cartLocked(cartState) && <Notice kind="warning">Спершу уточніть результат попередньої зміни <Link className="text-link" to="/cart">у кошику</Link>.</Notice>}
    <div className="checkout-layout"><section className="panel checkout-delivery"><h2><Truck size={21} aria-hidden="true" />Одержувач і доставка</h2><p className="checkout-muted">Заповніть адресу вручну. Дані перевізника та вартість доставки тут не перевіряються.</p><form onSubmit={preview}>
      <div className="checkout-form-grid">{field("recipientFirstName", "Ім’я", 80, { autoComplete: "given-name" })}{field("recipientLastName", "Прізвище", 80, { autoComplete: "family-name" })}{field("recipientPhone", "Телефон", 16, { type: "tel", autoComplete: "tel", pattern: "\\+[1-9][0-9]{7,14}", hint: "Міжнародний формат, наприклад +380501234567" })}{field("recipientEmail", "Email", 254, { type: "email", autoComplete: "email" })}{field("city", "Місто", 120, { autoComplete: "address-level2" })}{field("requestedCarrier", "Перевізник", 80, { placeholder: "Назва перевізника" })}</div>
      <fieldset className="checkout-method" disabled={locked || state.previewPending}><legend>Спосіб доставки</legend>{(["BRANCH", "COURIER"] as const).map(method => <label key={method}><input type="radio" name="deliveryMethod" value={method} checked={delivery.deliveryMethod === method} onChange={() => { checkoutStore.clearQuote(); setDelivery(current => changeDeliveryMode(current, method)); }} />{method === "BRANCH" ? "До відділення" : "Кур’єром"}</label>)}</fieldset>
      {delivery.deliveryMethod === "BRANCH" ? field("branchNumber", "Номер або назва відділення", 120) : field("addressLine", "Адреса: вулиця, будинок, квартира", 500, { autoComplete: "street-address" })}
      {field("postalCode", "Поштовий індекс (необов’язково)", 20, { required: false, autoComplete: "postal-code" })}
      <div className="field"><label htmlFor="delivery-note">Примітка до доставки (необов’язково)</label><textarea id="delivery-note" value={delivery.deliveryNote ?? ""} maxLength={1000} rows={3} disabled={locked || state.previewPending} onChange={event => update("deliveryNote", event.target.value)} aria-invalid={!!fields.deliveryNote} aria-describedby={fields.deliveryNote ? "delivery-note-error" : undefined} />{fields.deliveryNote && <small className="field-error" id="delivery-note-error">{fields.deliveryNote}</small>}</div>
      <Failure error={state.previewError} names={names} /><button type="submit" className="button button-primary" disabled={!canPreview}>{state.previewPending ? "Уточнюємо суму…" : quote ? "Оновити перегляд" : "Переглянути суму товарів"}<ArrowRight size={18} aria-hidden="true" /></button>
    </form></section><aside className="panel checkout-review" aria-labelledby="checkout-review-title"><h2 id="checkout-review-title" ref={reviewHeading} tabIndex={-1}>{quote ? "Перевірте оформлення" : "Вибрані товари"}</h2>{quote ? <>
      <DeliverySummary delivery={quote.delivery} /><div className="checkout-total"><span>Точна сума товарів</span><strong>{formatMoney(quote.totalAmountMinor)}</strong></div><p className="checkout-muted">Магазинів: {quote.stores.length}. Для кожного буде окреме замовлення.</p>
      {!quoteCurrent && <Notice kind="warning">Строк перегляду минув або кошик змінився. Отримайте нову суму перед підтвердженням.</Notice>}
      <button type="button" className="button button-primary full-width" disabled={!quoteCurrent || !canPreview} onClick={create}>Підтвердити {formatMoney(quote.totalAmountMinor)}</button><p className="checkout-muted">Підтвердження створить замовлення з очікуванням оплати. Товари не резервуються.</p>
    </> : <><p>Позицій: {cart ? selection.lineCount : "—"} · Одиниць: {cart ? selection.unitCount : "—"}</p><p className="checkout-muted">Після заповнення доставки з’явиться сума, отримана від сервера, та кнопка окремого підтвердження.</p></>}</aside></div>
    {quote && <section className="checkout-preview-groups" aria-label="Вибрані товари за магазинами">{quote.stores.map(store => <section className="checkout-store" key={store.storeId}><header><span className="kicker">МАГАЗИН</span><h2>{store.storeName}</h2></header><SnapshotLines items={store.items} /><footer><span>Сума товарів магазину</span><strong>{formatMoney(store.itemsSubtotalMinor)}</strong></footer></section>)}</section>}
  </Page>;
}

function Countdown({ checkout, receivedAt }: { checkout: BuyerCheckoutDTO; receivedAt: number }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => { const timer = window.setInterval(() => setNow(Date.now()), 1000); return () => window.clearInterval(timer); }, []);
  const seconds = Math.ceil(serverRemaining(checkout.expiresAt, checkout.serverNow, receivedAt, now) / 1000);
  return <div className="checkout-countdown"><Clock3 size={23} aria-hidden="true" /><div><span>Час до завершення оплати</span><strong aria-label={`Залишилось ${Math.floor(seconds / 60)} хвилин ${seconds % 60} секунд`}>{Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, "0")}</strong><small>{seconds > 0 ? "Час орієнтовний; остаточну перевірку виконує сервер. Це не резерв товару." : "Час сплив. Оновлюємо остаточний стан із сервера."}</small></div></div>;
}
function OrderCard({ order }: { order: BuyerStoreOrderSummaryDTO }) {
  return <article className="checkout-order-card"><div><span className="kicker">ЗАМОВЛЕННЯ № {order.publicNumber}</span><h2>{order.store.name}</h2><p>{date(order.createdAt)} · {order.lineCount} поз. · {order.unitCount} шт.</p><span className={`checkout-status checkout-status-${order.status.toLowerCase()}`}>{statuses[order.status]}</span></div><div className="checkout-order-card-total"><strong>{formatMoney(order.itemsSubtotalMinor)}</strong><Link className="text-link" to={`/orders/${order.id}`}>Деталі замовлення <ArrowRight size={15} aria-hidden="true" /></Link></div></article>;
}

export function CheckoutPaymentPage() {
  const { checkoutId = "" } = useParams(); const auth = useAuth(); const state = useCheckout();
  const fulfillment = useFulfillment(); const resolution = useResolution();
  if (state.denied || fulfillment.denied || resolution.denied) return <SessionDenied />;
  return <PaymentDetail key={`${auth.user?.id}:${auth.user?.status}:${checkoutId}`} checkoutId={checkoutId} />;
}
function PaymentDetail({ checkoutId }: { checkoutId: string }) {
  const auth = useAuth(); const state = useCheckout();
  const resource = usePrivateRead<BuyerCheckoutDTO>(`/checkouts/${encodeURIComponent(checkoutId)}`, checkoutPending);
  const resolution = useResolutionReconcile("checkout", checkoutId, "BUYER", resource);
  const checkout = resource.data; const handled = useRef<{ receipt: unknown; revision: number } | null>(null); const handledError = useRef<unknown>(null);
  useEffect(() => {
    const receipt = state.operation.result as { checkoutId: string } | undefined;
    if (state.operation.phase !== "confirmed" || receipt?.checkoutId !== checkoutId || handled.current?.receipt === receipt) return;
    handled.current = { receipt, revision: resource.revision };
    void resource.refresh(true);
    // Read the current cart; a replay receipt's old version/quantities are never
    // merged into it. This also updates the header after partial cleanup.
    if (state.command?.kind === "confirm" && (receipt as DemoPaymentReceipt).outcome === "SUCCESS") void cartStore.refresh(true);
  }, [state.operation.phase, state.operation.result, state.command?.kind, checkoutId, resource.refresh, resource.revision]);
  useEffect(() => {
    const current = handled.current;
    if (current && resource.status === "ready" && state.operation.phase === "confirmed" && current.receipt === state.operation.result && resource.revision > current.revision) checkoutStore.acknowledge();
  }, [resource.status, resource.revision, state.operation.phase, state.operation.result]);
  useEffect(() => {
    if (state.command?.checkoutId !== checkoutId || !["error", "conflict"].includes(state.operation.phase) || !state.operation.error || handledError.current === state.operation.error) return;
    handledError.current = state.operation.error;
    void resource.refresh(true);
  }, [state.command?.checkoutId, checkoutId, state.operation.phase, state.operation.error, resource.refresh]);
  useEffect(() => {
    if (!checkout || checkout.status !== "PENDING_PAYMENT") return;
    const remaining = serverRemaining(checkout.expiresAt, checkout.serverNow, resource.receivedAt, Date.now());
    // Settle expiry once at the boundary; normal bounded polling handles a
    // temporarily unavailable server. This timer never initiates payment.
    if (remaining <= 0) return;
    const timer = window.setTimeout(() => { if (document.visibilityState === "visible") void resource.refresh(true); }, Math.min(remaining + 100, 2_147_483_647));
    return () => window.clearTimeout(timer);
  }, [checkout, resource.receivedAt, resource.refresh]);
  const names = Object.fromEntries(checkout?.storeOrders.flatMap(order => order.items.map(line => [line.id, `${line.productName}${line.variantName ? `, ${line.variantName}` : ""}`])) ?? []);
  const readReady = resource.status === "ready";
  const expiredLocally = !!checkout && serverRemaining(checkout.expiresAt, checkout.serverNow, resource.receivedAt, Date.now()) <= 0;
  const actionable = auth.user?.status === "ACTIVE" && !state.denied && !checkoutLocked(state) && !resolutionLocked(resolution) && readReady && !expiredLocally;
  const errorCode = state.operation.error instanceof ApiError ? state.operation.error.code : "";
  const requiresNewAgreement = state.command?.checkoutId === checkoutId && ["PRICE_CHANGED", "CHECKOUT_QUOTE_STALE", "CHECKOUT_ITEMS_UNAVAILABLE", "INSUFFICIENT_STOCK"].includes(errorCode);
  const confirm = (outcome: "SUCCESS" | "FAILURE") => {
    if (!checkout?.canPay || !actionable || requiresNewAgreement) return;
    void checkoutStore.run({ kind: "confirm", checkoutId, paymentId: checkout.latestPayment.id, request: { path: `/payments/${checkout.latestPayment.id}/confirm-demo`, method: "POST", body: { outcome }, label: outcome === "SUCCESS" ? "Підтвердити оплату" : "Відхилити оплату" } });
  };
  const retry = () => {
    if (!checkout?.canRetry || !actionable) return;
    void checkoutStore.run({ kind: "retry", checkoutId, request: { path: `/checkouts/${checkoutId}/payments`, method: "POST", body: {}, label: "Створити нову спробу оплати" } });
  };
  return <Page title={checkout ? `Оформлення № ${checkout.publicNumber}` : "Стан оформлення"} back="/orders" backLabel="Мої замовлення"><DemoNotice /><CommandNotice state={state} names={names} /><ResolutionNotice state={resolution} />
    {!!resource.error && <><Failure error={resource.error} /><button type="button" className="button button-secondary" onClick={() => { void resource.refresh(); }}>Оновити стан</button></>}
    {!checkout && !resource.error && <Loading>Завантажуємо збережене оформлення…</Loading>}
    {checkout && <><div className="checkout-layout"><section className="panel checkout-payment"><div className="checkout-total"><span>Сума товарів</span><strong>{formatMoney(checkout.totalAmountMinor)}</strong></div>
      {checkout.status === "PAID" ? <Notice kind="success"><p><strong>Оплату успішно підтверджено.</strong></p><p>Для кожного магазину збережено окреме замовлення. Реальні кошти не списувалися.</p></Notice> : checkout.status === "EXPIRED" ? <Notice kind="warning"><p><strong>Час оплати минув.</strong></p><p>Оформлення завершене без оплати. Повторна спроба для нього недоступна; товари не резервувались.</p><Link className="text-link" to="/cart">Повернутися до кошика</Link></Notice> : checkout.status === "CANCELLED" ? <Notice kind="warning">Оформлення скасовано. <Link className="text-link" to="/cart">До кошика</Link></Notice> : <>
        <Countdown checkout={checkout} receivedAt={resource.receivedAt} />
        {checkout.latestPayment.status === "FAILED" && <Notice kind="warning"><p><strong>Спроба оплати не пройшла.</strong></p><p>{checkout.latestPayment.failureMessage || "Замовлення очікує нової спроби. Товари ще не придбано."}</p></Notice>}
        {checkout.latestPayment.status === "PROCESSING" && <Notice>Спроба обробляється. Оновлюємо її стан.</Notice>}
        {requiresNewAgreement && <Notice kind="warning">Для цих товарів потрібна нова перевірка. <Link className="text-link" to="/checkout">Переглянути й підтвердити нову суму</Link></Notice>}
        {checkout.canPay && !requiresNewAgreement && <div className="checkout-payment-actions"><button type="button" className="button button-primary" disabled={!actionable} onClick={() => confirm("SUCCESS")}><CheckCircle2 size={18} aria-hidden="true" />Підтвердити оплату</button><button type="button" className="button button-secondary" disabled={!actionable} onClick={() => confirm("FAILURE")}>Відхилити оплату</button></div>}
        {checkout.canRetry && <button type="button" className="button button-primary" disabled={!actionable || requiresNewAgreement} onClick={retry}>Спробувати ще раз</button>}
      </>}
      <p className="checkout-muted">Спроба № {checkout.latestPayment.publicNumber}</p><button className="inline-button" type="button" disabled={resource.status === "loading"} onClick={() => { void resource.refresh(); }}>{resource.status === "loading" ? "Уточнюємо стан…" : "Оновити стан"}</button>
      <CheckoutCancelPanel checkout={checkout} ready={readReady} />
    </section><aside className="panel checkout-review"><h2>Збережена доставка</h2><DeliverySummary delivery={checkout.delivery} /></aside></div>
    <section className="checkout-preview-groups" aria-label="Замовлення магазинів">{checkout.storeOrders.map(order => <section className="checkout-store" key={order.id}><OrderCard order={order} /><SnapshotLines items={order.items} /><div className="fulfillment-embedded"><ShipmentPanel shipment={order.shipment} requestedCarrier={order.delivery.requestedCarrier} completionAuthority={order.completionAuthority} /><FulfillmentHistory history={order.history} /><p><Link className="text-link" to={`/orders/${order.id}`}>Деталі та підтвердження отримання цього замовлення</Link></p></div></section>)}</section></>}
  </Page>;
}

export function OrdersPage() {
  const auth = useAuth(); const state = useCheckout();
  const fulfillment = useFulfillment(); const resolution = useResolution();
  if (state.denied || fulfillment.denied || resolution.denied) return <SessionDenied />;
  return <OrderList key={`${auth.user?.id}:${auth.user?.status}`} />;
}
function OrderList() {
  const auth = useAuth(); const state = useCheckout(); const [page, setPage] = useState(1); const [status, setStatus] = useState("");
  const fulfillment = useFulfillment();
  const resource = usePrivateRead<BuyerOrderListDTO>(`/orders?page=${page}&pageSize=20${status ? `&status=${status}` : ""}`, ordersPending);
  const data = resource.data;
  return <Page title="Мої замовлення" intro="Окреме замовлення для кожного магазину, зі збереженими товарами та доставкою." back="/catalog" backLabel="До каталогу"><ResolutionNavigation context="BUYER" /><CommandNotice state={state} /><FulfillmentNotice state={fulfillment} /><ResolutionNotice />
    {auth.user?.status === "BLOCKED" && <Notice kind="warning">Обліковий запис заблокований. Доступні ваші оплачені замовлення та підтвердження їх отримання, коли це дозволяє стан замовлення.</Notice>}
    <div className="checkout-order-toolbar"><div className="field"><label htmlFor="order-status">Стан замовлення</label><select id="order-status" value={status} onChange={event => { setStatus(event.target.value); setPage(1); }}><option value="">Усі стани</option>{Object.entries(statuses).map(([value, label]) => <option value={value} key={value}>{label}</option>)}</select></div><button type="button" className="button button-secondary" disabled={resource.status === "loading"} onClick={() => { void resource.refresh(); }}>Оновити замовлення</button></div>
    {!!resource.error && <Failure error={resource.error} />}{!data && !resource.error && <Loading>Завантажуємо замовлення…</Loading>}
    {data && <>{data.items.length === 0 ? <section className="panel checkout-empty"><PackageCheck size={38} aria-hidden="true" /><h2>Замовлень поки немає</h2><p>{status ? "За вибраним станом нічого не знайдено." : "Після оформлення тут з’являться замовлення ваших магазинів."}</p><Link className="text-link" to="/cart">Перейти до кошика</Link></section> : <div className="checkout-orders">{data.items.map(order => <OrderCard key={order.id} order={order} />)}</div>}
      <nav className="checkout-pagination" aria-label="Сторінки замовлень"><button type="button" className="button button-secondary" disabled={page <= 1 || resource.status === "loading"} onClick={() => setPage(value => value - 1)}>Попередня</button><span>Сторінка {data.page} із {Math.max(1, Math.ceil(data.total / data.pageSize))} · Усього: {data.total}</span><button type="button" className="button button-secondary" disabled={data.page * data.pageSize >= data.total || resource.status === "loading"} onClick={() => setPage(value => value + 1)}>Наступна</button></nav>
    </>}
  </Page>;
}

export function OrderDetailPage() {
  const { orderId = "" } = useParams(); const auth = useAuth(); const state = useCheckout();
  const fulfillment = useFulfillment(); const resolution = useResolution();
  if (state.denied || fulfillment.denied || resolution.denied) return <SessionDenied />;
  return <OrderDetail key={`${auth.user?.id}:${auth.user?.status}:${orderId}`} orderId={orderId} />;
}
function OrderDetail({ orderId }: { orderId: string }) {
  const resource = usePrivateRead<BuyerStoreOrderDTO>(`/orders/${encodeURIComponent(orderId)}`, orderPending);
  const fulfillment = useFulfillmentReconcile(orderId, resource);
  const resolution = useResolutionReconcile("order", orderId, "BUYER", resource);
  const order = resource.data;
  return <Page title={order ? `Замовлення № ${order.publicNumber}` : "Деталі замовлення"} back="/orders" backLabel="Мої замовлення">
    <ResolutionNavigation context="BUYER" /><FulfillmentNotice state={fulfillment} /><ResolutionNotice state={resolution} />
    {!!resource.error && <><Failure error={resource.error} /><button type="button" className="button button-secondary" onClick={() => { void resource.refresh(); }}>Спробувати ще раз</button></>}
    {!order && !resource.error && <Loading>Завантажуємо збережене замовлення…</Loading>}
    {order && <><div className="checkout-order-detail-intro"><span className={`checkout-status checkout-status-${order.status.toLowerCase()}`}>{statuses[order.status]}</span><Link className="text-link" to={`/checkout/${order.checkoutId}`}>Переглянути оформлення та оплату</Link></div><OrderProgress order={order} audience="BUYER" ready={resource.status === "ready"} /><div id="order-receipt" className="panel order-receipt-top"><BuyerReceiptPanel order={order} ready={resource.status === "ready"} /></div><DemoNotice /><div className="checkout-layout"><div className="checkout-detail-stack"><section id="order-items" className="checkout-store"><header><span className="kicker">МАГАЗИН</span><h2>{order.store.name}</h2>{!order.isOwnStore && <ChatStartButton storeId={order.store.id} storeOrderId={order.id} />}{order.store.href && <Link className="text-link" to={order.store.href}>Сторінка магазину</Link>}<p className="checkout-muted">Товари, варіанти й ціни збережено під час оформлення.</p></header><SnapshotLines items={order.items} /><footer><span>Сума товарів</span><strong>{formatMoney(order.itemsSubtotalMinor)}</strong></footer></section>
      <div id="order-resolution"><OrderResolutionPanel order={order} context="BUYER" checkoutId={order.checkoutId} ready={resource.status === "ready"} /></div>{["COMPLETED", "REFUNDED"].includes(order.status) && <OrderReviewEligibilityPanel orderId={order.id} />}<div id="order-history"><FulfillmentHistory history={order.history} /></div></div><aside id="order-delivery" className="panel checkout-review"><h2>Доставка</h2><DeliverySummary delivery={order.delivery} /><ShipmentPanel shipment={order.shipment} requestedCarrier={order.delivery.requestedCarrier} completionAuthority={order.completionAuthority} /><div className="checkout-allocation"><h3>Облік коштів</h3><p>{order.allocation ? allocations[order.allocation.status] : "Розподіл суми ще не створено."}</p><p className="checkout-muted">Це внутрішній стан обліку. Він не підтверджує утримання чи переказ реальних коштів. Розблокування суми (RELEASED) не є реальною виплатою продавцю.</p></div></aside></div></>}
  </Page>;
}
