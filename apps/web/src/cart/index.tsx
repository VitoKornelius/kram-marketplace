import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Link, useNavigate } from "react-router-dom";
import { ImageOff, ShoppingBag, Trash2 } from "lucide-react";
import type { CartGroupDTO, CartItemDTO, CartUnavailabilityReason } from "@marketplace/shared";
import { ApiError, errorMessage, useAuth } from "../auth";
import { Loading, Notice } from "../components";
import { formatMoney } from "../products/money";
import { cartStore, useCart } from "./hooks";
import { cartLocked, eligibleSelection, parseCartQuantity, type CartState } from "./state";
import { buyNowCheckoutHref } from "./buy-now";
import "./cart.css";
export { CartHeaderLink } from "./header";
export { CartSession } from "./hooks";

function CartActivity({ state, scope }: { state: CartState; scope?: string }) {
  if (!state.activity || scope && state.activity.scope !== scope) return null;
  const { operation, activity } = state;
  const maintenance = operation.error instanceof ApiError && operation.error.code === "MAINTENANCE_MODE";
  return <div className="cart-activity"><Notice kind={operation.phase === "uncertain" ? "warning" : activity.kind}>
    {operation.phase === "pending" ? <p>Виконуємо: {operation.label}…</p> : operation.phase === "uncertain" ? <><p>{maintenance ? "Нові покупки тимчасово призупинено. Початкову дію та введену кількість збережено в цій вкладці. Повторіть дію після відновлення покупок." : `Результат дії «${operation.label}» ще не підтверджено. Початковий запит збережено, інші зміни призупинено.`}</p><p>{errorMessage(operation.error)}</p><button type="button" className="button button-secondary" onClick={() => { void cartStore.retry(); }}>Повторити початкову дію</button><p className="form-note">Повторення не додає другу дію. Оновлення кошика саме по собі не підтверджує результат.</p></> : <><p>{activity.message}</p>{operation.phase === "confirmed" && <p>Оновлюємо актуальну ціну, наявність і підсумок.</p>}</>}
    {scope && <Link className="text-link" to="/cart">Перейти до кошика</Link>}
  </Notice></div>;
}

export function AddToCart({ productId, variantId, available, availableQuantity, compact = false }: {
  productId: string; variantId: string | null; available: boolean; availableQuantity?: number | null; compact?: boolean;
}) {
  const auth = useAuth(); const state = useCart(); const navigate = useNavigate(); const id = useId();
  const [quantity, setQuantity] = useState("1"); const [error, setError] = useState<string | null>(null);
  const [buyNowOwner, setBuyNowOwner] = useState<string | null>(null);
  const scope = `add:${productId}:${variantId ?? "simple"}`; const locked = cartLocked(state);
  const blocked = auth.user?.status === "BLOCKED" || state.denied;
  const disabled = !available || blocked || auth.status === "loading" || auth.status === "unavailable" || locked;
  useEffect(() => {
    if (!buyNowOwner || buyNowOwner !== auth.user?.id || state.status !== "ready" || state.operation.phase !== "idle" || state.activity?.scope !== scope || state.activity.kind !== "success") return;
    const href = buyNowCheckoutHref(state.data, productId, variantId);
    setBuyNowOwner(null);
    if (href) navigate(href); else setError("Позиція змінилася. Перевірте її кількість і доступність у кошику.");
  }, [buyNowOwner, auth.user?.id, state, scope, productId, variantId, navigate]);
  const submit = (event: FormEvent | null, buyNow = false) => {
    event?.preventDefault(); if (disabled) return;
    try {
      const count = parseCartQuantity(compact ? "1" : quantity);
      if (availableQuantity !== undefined && availableQuantity !== null && count > availableQuantity) throw new Error(`Зараз доступно ${availableQuantity} шт. Зменшіть кількість.`);
      setError(null);
      if (!auth.user) { navigate(`/login?returnUrl=${encodeURIComponent(`/products/${productId}`)}`); return; }
      setBuyNowOwner(buyNow ? auth.user.id : null);
      void cartStore.run(scope, { path: "/cart/items", method: "POST", body: { productId, variantId, quantity: count }, label: `Додати ${count} шт. до кошика` });
    } catch (failure) { setError(failure instanceof Error ? failure.message : "Перевірте кількість."); }
  };
  return <div className={`cart-add${compact ? " cart-add-compact" : ""}`}><form onSubmit={event => submit(event)}>
    {!compact && <div className="field cart-quantity-field"><label htmlFor={id}>Кількість</label><input id={id} value={quantity} type="number" inputMode="numeric" min={1} max={availableQuantity ?? 2147483647} step={1} required disabled={disabled} onChange={event => { setQuantity(event.target.value); setError(null); }} aria-invalid={!!error} aria-describedby={error ? `${id}-error` : undefined} /></div>}
    <button type="submit" className={`button ${compact ? "button-secondary" : "button-primary"}`} disabled={disabled}><ShoppingBag size={17} aria-hidden="true" />{!available ? "Немає в наявності" : "Додати до кошика"}</button>
    {!compact && <button type="button" className="button button-secondary" disabled={disabled} onClick={() => submit(null, true)}>Купити зараз</button>}
  </form>{error && <p className="field-error" id={`${id}-error`} role="alert">{error}</p>}
    {!compact && <p className="form-note">«Купити зараз» додає вказану кількість до цієї позиції та відкриває оформлення лише для неї. Якщо вона вже є в кошику, перед підтвердженням ви побачите її сумарну кількість. Вибір інших товарів зберігається.</p>}
    {blocked && <p className="form-note">Кошик недоступний для заблокованого облікового запису.</p>}
    {auth.status === "unavailable" && <p className="form-note">Не вдалося перевірити сесію. <Link to={`/login?returnUrl=${encodeURIComponent(`/products/${productId}`)}`} className="text-link">Увійти знову</Link></p>}
    {locked && state.activity?.scope !== scope && <p className="form-note">Спершу уточніть попередню дію <Link className="text-link" to="/cart">у кошику</Link>.</p>}
    <CartActivity state={state} scope={scope} />
    {state.activity?.scope === scope && state.status === "error" && !state.denied && <p role="alert" className="field-error">Актуальний кошик не завантажено. <button type="button" className="inline-button" onClick={() => { void cartStore.refresh(); }}>Оновити</button></p>}
  </div>;
}

function SelectionCheckbox({ checked, mixed = false, disabled, onChange, children, id }: {
  checked: boolean; mixed?: boolean; disabled: boolean; onChange: (value: boolean) => void; children: ReactNode; id?: string;
}) {
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => { if (input.current) input.current.indeterminate = mixed; }, [mixed]);
  return <label className="cart-check"><input id={id} ref={input} type="checkbox" checked={checked} aria-checked={mixed ? "mixed" : checked} disabled={disabled} onChange={event => onChange(event.target.checked)} />{children}</label>;
}

const availabilityLabels: Record<CartUnavailabilityReason, string> = {
  PRODUCT_UNAVAILABLE: "Товар зараз недоступний.", STORE_UNAVAILABLE: "Магазин зараз недоступний.", CATEGORY_UNAVAILABLE: "Категорія товару зараз недоступна.",
  VARIANT_UNAVAILABLE: "Цей варіант зараз недоступний.", OUT_OF_STOCK: "Товар закінчився.", INSUFFICIENT_STOCK: "Для вказаної кількості недостатньо товару.", AMOUNT_LIMIT_EXCEEDED: "Сума цієї позиції перевищує допустиму межу.",
};
function CartImage({ item }: { item: CartItemDTO }) {
  const [failed, setFailed] = useState(false);
  useEffect(() => { setFailed(false); }, [item.image?.url]);
  return <div className="cart-item-image">{item.image && !failed ? <img src={item.image.url} alt={item.image.altText || item.product.name} loading="lazy" onError={() => setFailed(true)} /> : <span><ImageOff size={24} aria-hidden="true" /><small>Фото недоступне</small></span>}</div>;
}
function CartLine({ item, version, disabled, onRemove }: { item: CartItemDTO; version: number; disabled: boolean; onRemove: (item: CartItemDTO) => void }) {
  const [quantity, setQuantity] = useState(String(item.quantity)); const [dirty, setDirty] = useState(false); const [error, setError] = useState<string | null>(null); const id = useId();
  useEffect(() => { if (!dirty) setQuantity(String(item.quantity)); }, [item.quantity, dirty]);
  const canChangeQuantity = item.displaySource === "CURRENT" && item.maxQuantity !== null && item.maxQuantity > 0;
  const save = async (value: string) => {
    try {
      const next = parseCartQuantity(value);
      if (item.maxQuantity !== null && next > item.maxQuantity) throw new Error(`Для цієї позиції зараз можна вказати не більше ${item.maxQuantity} шт.`);
      setError(null);
      const success = await cartStore.run(`quantity:${item.id}`, { path: `/cart/items/${item.id}`, method: "PATCH", body: { expectedVersion: version, quantity: next }, label: "Змінити кількість" });
      if (success) setDirty(false);
    } catch (failure) { setError(failure instanceof Error ? failure.message : "Перевірте кількість."); }
  };
  const select = (isSelected: boolean) => { void cartStore.run(`selection:${item.id}`, { path: "/cart/selection", method: "PATCH", body: { expectedVersion: version, cartItemIds: [item.id], isSelected }, label: isSelected ? "Вибрати товар" : "Зняти вибір товару" }); };
  return <li className={`cart-item${item.eligible ? "" : " cart-item-unavailable"}`} data-cart-item={item.id}>
    <div className="cart-item-choice"><SelectionCheckbox id={`cart-select-${item.id}`} checked={item.isSelected} disabled={disabled || !item.eligible && !item.isSelected} onChange={select}><span className="cart-sr-only">Вибрати {item.product.name}{item.variantLabel ? `, ${item.variantLabel}` : ""}</span></SelectionCheckbox></div>
    <CartImage item={item} /><div className="cart-item-details"><h3>{item.product.href ? <Link to={item.product.href}>{item.product.name}</Link> : item.product.name}</h3>
      {item.variantLabel && <p className="cart-variant-label">{item.variantLabel}</p>}{item.sku && <p className="cart-muted">Артикул: {item.sku}</p>}
      {item.displaySource === "ADDED_SNAPSHOT" && <p className="cart-muted">Назва збережена під час додавання.</p>}
      {item.unavailabilityReason && <div className="cart-line-warning" role="status"><p>{availabilityLabels[item.unavailabilityReason]}{item.availableQuantity !== null && ` Доступно: ${item.availableQuantity} шт.`}</p>{item.isSelected && <p>Позицію вибрано, але її суму не включено в підсумок доступних товарів. <button type="button" className="inline-button" disabled={disabled} onClick={() => select(false)}>Зняти вибір</button></p>}
        {canChangeQuantity && item.maxQuantity! < item.quantity && <button type="button" className="inline-button" disabled={disabled} onClick={() => { const next = String(item.maxQuantity); setQuantity(next); setDirty(true); void save(next); }}>Зменшити до {item.maxQuantity} шт.</button>}
      </div>}
      {item.priceChanged && item.addedUnitPriceMinor !== null && item.effectiveUnitPriceMinor !== null && <p className="cart-price-change" role="status">Ціна змінилася: {formatMoney(item.addedUnitPriceMinor)} → {formatMoney(item.effectiveUnitPriceMinor)} за шт.</p>}
      <div className="cart-line-actions">{item.variantId && item.product.href && <Link className="text-link" to={item.product.href}>Обрати інший варіант</Link>}<button className="inline-button cart-remove" type="button" disabled={disabled} onClick={() => onRemove(item)} aria-label={`Видалити ${item.product.name}${item.variantLabel ? `, ${item.variantLabel}` : ""}`}><Trash2 size={15} aria-hidden="true" />Видалити</button></div>
    </div>
    <div className="cart-item-order"><div className="cart-unit-price">{item.effectiveUnitPriceMinor === null ? <span>Ціна недоступна</span> : <><strong>{formatMoney(item.effectiveUnitPriceMinor)}</strong><small>за шт.</small>{item.regularUnitPriceMinor !== null && BigInt(item.regularUnitPriceMinor) > BigInt(item.effectiveUnitPriceMinor) && <del>{formatMoney(item.regularUnitPriceMinor)}</del>}</>}</div>
      <form className="cart-quantity-form" onSubmit={event => { event.preventDefault(); void save(quantity); }}><label htmlFor={id}>Кількість</label><div><input id={id} type="number" inputMode="numeric" min={1} max={item.maxQuantity ?? 2147483647} step={1} required value={quantity} disabled={disabled || !canChangeQuantity} onChange={event => { setQuantity(event.target.value); setDirty(true); setError(null); }} aria-invalid={!!error} aria-describedby={error ? `${id}-error` : undefined} /><button type="submit" className="button button-secondary" disabled={disabled || !canChangeQuantity || !dirty}>Зберегти</button></div>{dirty && Number(quantity) !== item.quantity && <small>Зараз у кошику: {item.quantity} шт.</small>}{error && <p id={`${id}-error`} className="field-error" role="alert">{error}</p>}</form>
      <div className="cart-line-subtotal"><small>Сума позиції</small><strong>{item.lineSubtotalMinor === null ? "Недоступна" : formatMoney(item.lineSubtotalMinor)}</strong></div>
    </div>
  </li>;
}

function GroupSelection({ items, version, disabled, scope, children }: { items: CartItemDTO[]; version: number; disabled: boolean; scope: string; children: ReactNode }) {
  const selection = eligibleSelection(items);
  return <SelectionCheckbox checked={selection.checked} mixed={selection.mixed} disabled={disabled || !selection.ids.length} onChange={isSelected => { void cartStore.run(scope, { path: "/cart/selection", method: "PATCH", body: { expectedVersion: version, cartItemIds: selection.ids, isSelected }, label: isSelected ? "Вибрати доступні товари" : "Зняти вибір доступних товарів" }); }}>{children}</SelectionCheckbox>;
}
function CartGroup({ group, version, disabled, onRemove }: { group: CartGroupDTO; version: number; disabled: boolean; onRemove: (item: CartItemDTO) => void }) {
  return <section className="cart-group" aria-labelledby={`cart-store-${group.store.id}`}><header className="cart-group-heading"><div><span className="kicker">МАГАЗИН</span><h2 id={`cart-store-${group.store.id}`}>{group.store.href ? <Link to={group.store.href}>{group.store.name}</Link> : group.store.name}</h2></div><GroupSelection items={group.items} version={version} disabled={disabled} scope={`store:${group.store.id}`}>Доступні товари магазину</GroupSelection></header><ul className="cart-items">{group.items.map(item => <CartLine key={item.id} item={item} version={version} disabled={disabled} onRemove={onRemove} />)}</ul><footer className="cart-group-total"><span>Вибрані доступні товари магазину</span><strong>{group.eligibleSelectedSubtotalMinor === null ? "Сума недоступна" : formatMoney(group.eligibleSelectedSubtotalMinor)}</strong></footer></section>;
}

export function CartPage() {
  const auth = useAuth(); const state = useCart(); const cart = state.data; const title = useRef<HTMLHeadingElement>(null); const pendingFocus = useRef<{ removedId: string; nextId?: string } | null>(null);
  useEffect(() => { void cartStore.refresh(); }, [auth.user?.id]);
  useEffect(() => {
    if (!cart || state.status !== "ready" || !pendingFocus.current) return;
    const focus = pendingFocus.current;
    if (cart.groups.some(group => group.items.some(item => item.id === focus.removedId))) return;
    pendingFocus.current = null;
    const next = focus.nextId ? document.getElementById(`cart-select-${focus.nextId}`) : null;
    if (next instanceof HTMLInputElement && !next.disabled) next.focus(); else title.current?.focus();
  }, [cart, state.status]);
  const blocked = auth.user?.status === "BLOCKED" || state.denied;
  const items = cart?.groups.flatMap(group => group.items) ?? []; const disabled = cartLocked(state) || state.status !== "ready";
  const remove = (item: CartItemDTO) => {
    if (!cart) return;
    const index = items.findIndex(line => line.id === item.id); pendingFocus.current = { removedId: item.id, nextId: (items[index + 1] ?? items[index - 1])?.id };
    void cartStore.run(`remove:${item.id}`, { path: `/cart/items/${item.id}`, method: "DELETE", body: { expectedVersion: cart.version }, label: "Видалити товар із кошика" });
  };
  return <main className="cart-page"><Link className="text-link" to="/catalog">← Продовжити покупки</Link><header className="cart-page-heading"><span className="kicker">КРАМ / ВАШІ ПОКУПКИ</span><h1 ref={title} tabIndex={-1}>Кошик</h1><p>Вибирайте товари й перевіряйте актуальну ціну та наявність.</p></header>
    {blocked ? <Notice kind="error">Кошик недоступний. Перевірте стан облікового запису <Link className="text-link" to="/profile">у профілі</Link> або увійдіть знову.</Notice> : <>
      <CartActivity state={state} />
      {state.status === "error" && <Notice kind="error"><p>{errorMessage(state.error)}</p><p>{cart ? "Нижче показано попередні дані. Кількість у шапці та актуальний підсумок потребують оновлення." : "Не вдалося завантажити кошик."}</p><button type="button" className="button button-secondary" onClick={() => { void cartStore.refresh(); }}>Спробувати ще раз</button></Notice>}
      {!cart && state.status !== "error" && <Loading>Завантажуємо кошик…</Loading>}
      {cart && cart.lineCount === 0 && <section className="panel cart-empty"><ShoppingBag size={40} aria-hidden="true" /><h2>У кошику поки порожньо</h2><p>Додайте товар із каталогу або оберіть потрібний варіант на його сторінці.</p><Link className="button button-primary" to="/catalog">До каталогу</Link></section>}
      {cart && cart.lineCount > 0 && <><div className="cart-toolbar"><GroupSelection items={items} version={cart.version} disabled={disabled} scope="all">Вибрати всі доступні товари</GroupSelection><span>Позицій: {cart.lineCount} · Одиниць: {cart.unitCount}</span><button type="button" className="inline-button" disabled={state.status === "loading" || state.operation.phase === "pending"} onClick={() => { void cartStore.refresh(); }}>Оновити ціни й наявність</button></div>
        {state.status === "loading" && <p className="cart-refresh-status" role="status">Уточнюємо ціни й наявність…</p>}
        <div className="cart-layout"><div className="cart-groups">{cart.groups.map(group => <CartGroup key={group.store.id} group={group} version={cart.version} disabled={disabled} onRemove={remove} />)}</div><aside className="panel cart-summary" aria-labelledby="cart-summary-title"><h2 id="cart-summary-title">Вибрані товари</h2><dl><div><dt>Вибрано позицій</dt><dd>{cart.selectedLineCount}</dd></div><div><dt>Вибрано одиниць</dt><dd>{cart.selectedUnitCount}</dd></div><div><dt>Доступних одиниць</dt><dd>{cart.eligibleSelectedUnitCount}</dd></div></dl><div className="cart-summary-total"><span>Сума вибраних доступних товарів</span><strong>{state.status !== "ready" ? "Потребує оновлення" : cart.eligibleSelectedSubtotalMinor === null ? "Сума недоступна" : formatMoney(cart.eligibleSelectedSubtotalMinor)}</strong></div>
          {cart.selectedLineCount === 0 && <p className="cart-summary-note" role="status">Жодного товару не вибрано. Позначте потрібні позиції.</p>}
          {cart.selectedUnavailableCount > 0 && <p className="cart-line-warning" role="status">Вибраних недоступних позицій: {cart.selectedUnavailableCount}. Зменшіть їхню кількість, зніміть вибір або видаліть їх.</p>}
          {cart.issues.includes("AMOUNT_LIMIT_EXCEEDED") && <p className="cart-line-warning" role="status">Сума перевищує допустиму межу. Зменшіть кількість або виберіть менше товарів.</p>}
          {cart.selectionReady && state.status === "ready" && <p className="cart-summary-note">Усі вибрані позиції доступні за останньою перевіркою.</p>}
          <p className="cart-summary-note">Кошик не резервує товар. Ціна та наявність можуть змінитися.</p><div className="cart-next-step">{cart.selectionReady && !disabled ? <Link className="button button-primary full-width" to="/checkout">Перейти до оформлення</Link> : <button className="button button-primary full-width" type="button" disabled>Перейти до оформлення</button>}<p>Далі — доставка, перевірка суми й підтвердження оплати.</p></div>
        </aside></div></>}
    </>}
  </main>;
}
