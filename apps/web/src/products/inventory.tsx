import { useCallback, useEffect, useState, type FormEvent } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { useAuth } from "../auth";
import { Field, Notice } from "../components";
import { getInventory, getStock } from "./client";
import { dateLabel, PaginationControls, ProductResourceState, ProductStatusBadge, useProductResource, type ProductAction } from "./shared";
import { variantLabel } from "./variant-logic";
import type { ProductDetail } from "./types";

export function ProductInventory({ detail, action, writable }: { detail: ProductDetail; action: ProductAction; writable: boolean }) {
  const [page, setPage] = useState(1); const [target, setTarget] = useState(detail.product.hasVariants ? "" : "product");
  const [delta, setDelta] = useState(""); const [reason, setReason] = useState(""); const [error, setError] = useState<string | null>(null);
  const selected = detail.variants.find(variant => variant.id === target);
  const quantity = detail.product.hasVariants ? selected?.stockQuantity ?? null : detail.product.stockQuantity;
  const loader = useCallback(() => getInventory(detail.product.id, page, selected?.id), [detail.product.id, detail.product.version, page, selected?.id]); const resource = useProductResource(loader);
  const submit = (event: FormEvent) => {
    event.preventDefault(); setError(null); if (quantity === null || !writable || action.locked) return;
    if (!/^[+-]?\d+$/.test(delta.trim()) || BigInt(delta.trim()) === 0n || BigInt(delta.trim()) < -2147483647n || BigInt(delta.trim()) > 2147483647n) { setError("Вкажіть ненульову цілу зміну залишку, наприклад 5 або -2."); return; }
    const next = BigInt(quantity) + BigInt(delta.trim());
    if (next < 0n || next > 2147483647n) { setError("Після коригування залишок має бути від 0 до 2147483647."); return; }
    if (reason.trim().length < 3 || reason.trim().length > 1000) { setError("Поясніть причину коригування: від 3 до 1000 символів."); return; }
    action.run({ path: "/seller/inventory/adjustments", method: "POST", body: { ...(selected ? { variantId: selected.id } : { productId: detail.product.id }), quantityDelta: Number(delta), reason: reason.trim(), expectedVersion: detail.product.version }, label: selected ? `Коригування залишку ${selected.sku}` : "Коригування залишку" });
  };
  return <section className="panel product-section"><h2>Залишки та журнал</h2>{detail.product.hasVariants && <><div className="field"><label htmlFor="inventory-target">Варіант для перегляду й коригування</label><select id="inventory-target" value={target} disabled={action.locked} onChange={event => { setTarget(event.target.value); setPage(1); setDelta(""); setReason(""); setError(null); }}><option value="">Уся історія товару</option>{detail.variants.map(variant => <option key={variant.id} value={variant.id}>{variantLabel(detail.options, variant.optionValueIds)} · {variant.sku}{!variant.isActive && " · неактивний"}</option>)}</select></div><p className="form-note">Кожен варіант має окремий баланс. Загальна історія також зберігає закритий журнал простого товару після зміни типу. Баланси різних позицій не додаються.</p></>}
    {quantity !== null && <p className="product-stock-total">{quantity} <span>шт. зараз{selected ? ` · ${selected.sku}` : ""}</span></p>}
    {writable && quantity !== null && <form onSubmit={submit} className="product-stock-form"><fieldset disabled={action.locked} className="product-fieldset">{error && <Notice kind="error">{error}</Notice>}<div className="product-form-grid"><Field id="inventory-delta" label="Зміна кількості *" value={delta} onChange={event => setDelta(event.target.value)} required hint="Додайте: 5. Списання: -2." /><Field id="inventory-reason" label="Причина коригування *" value={reason} onChange={event => setReason(event.target.value)} required minLength={3} maxLength={1000} /></div><button className="button button-primary">Записати коригування</button></fieldset></form>}
    <ProductResourceState pending={resource.pending} error={resource.error} reload={() => { void resource.reload().catch(() => undefined); }} />{resource.data && <><div className="product-table-wrap"><table className="product-table"><caption className="sr-only">Історія руху запасів товару</caption><thead><tr><th>Дата, позиція та причина</th><th>До</th><th>Зміна</th><th>Після</th></tr></thead><tbody>{resource.data.items.map(item => <tr key={item.id}><td><time dateTime={item.createdAt}>{dateLabel(item.createdAt)}</time><p><strong>{item.sku || (item.targetType === "PRODUCT" ? "Простий товар" : "Варіант")}</strong>{item.targetType === "PRODUCT" && detail.product.hasVariants && " · закритий баланс"}</p><p>{item.reason === "INITIAL_STOCK" ? "Початковий залишок" : item.reasonText || item.metadata?.reasonText || "Коригування залишку"}</p><details className="product-journal-details"><summary>Деталі операції</summary><p>Автор: {item.actor ? item.actor.displayName || "Користувач" : "Система"}</p><p>Операція: {item.operationKey}</p>{item.metadata?.requestId && <p>Запит: {item.metadata.requestId}</p>}</details></td><td>{item.quantityBefore}</td><td>{item.quantityDelta > 0 ? "+" : ""}{item.quantityDelta}</td><td>{item.quantityAfter}</td></tr>)}</tbody></table></div>{!resource.data.items.length && <p className="form-note">Рухів запасів ще немає.</p>}<PaginationControls pagination={resource.data.pagination} onChange={setPage} disabled={resource.pending} /></>}
  </section>;
}

export function StockInventory() {
  const { user } = useAuth(); const [params, setParams] = useSearchParams();
  const submittedSearch = (params.get("search") ?? "").slice(0, 200);
  const stockState = ["LOW", "OUT"].includes(params.get("stockState") ?? "") ? params.get("stockState")! : "ALL";
  const includeInactive = params.get("includeInactive") === "true";
  const rawPage = params.get("page") ?? "1";
  const page = /^[1-9]\d{0,4}$/.test(rawPage) ? Number(rawPage) : 1;
  const [search, setSearch] = useState(submittedSearch);
  useEffect(() => setSearch(submittedSearch), [submittedSearch]);
  const change = (values: Record<string, string>) => setParams({ view: "inventory", search: submittedSearch,
    stockState, includeInactive: String(includeInactive), page: "1", ...values });
  const setPage = (value: number) => change({ page: String(value) });
  const setSubmittedSearch = (value: string) => change({ search: value });
  const setStockState = (value: string) => change({ stockState: value });
  const setIncludeInactive = (value: boolean) => change({ includeInactive: String(value) });
  const query = new URLSearchParams({ search: submittedSearch, stockState, includeInactive: String(includeInactive), page: String(page), pageSize: "20" }).toString();
  const loader = useCallback(() => getStock(query), [query, user?.id]); const resource = useProductResource(loader);
  return <><form className="panel product-filters" onSubmit={event => { event.preventDefault(); setSubmittedSearch(search.trim()); }}><Field id="stock-search" label="Назва товару або артикул" value={search} maxLength={200} onChange={event => setSearch(event.target.value)} /><div className="field"><label htmlFor="stock-state">Залишок</label><select id="stock-state" value={stockState} onChange={event => { setStockState(event.target.value); }}><option value="ALL">Усі залишки</option><option value="LOW">Закінчується</option><option value="OUT">Немає в наявності</option></select></div><button className="button button-secondary">Знайти</button><label className="product-inactive-filter"><input type="checkbox" checked={includeInactive} onChange={event => { setIncludeInactive(event.target.checked); }} />Показати неактивні позиції</label></form><ProductResourceState pending={resource.pending} error={resource.error} reload={() => { void resource.reload().catch(() => undefined); }} />{resource.data && <><div className="panel product-table-wrap"><table className="product-table"><caption className="sr-only">Залишки облікових позицій магазину</caption><thead><tr><th>Товар і варіант</th><th>Артикул</th><th>Залишок</th><th>Стан</th></tr></thead><tbody>{resource.data.items.map(item => <tr key={item.variantId || item.productId}><td><Link className="text-link" to={`/seller/products/${item.productId}`}>{item.productName}</Link>{item.variantLabel && <p>{item.variantLabel}</p>}</td><td>{item.sku}</td><td><strong>{item.stockQuantity} шт.</strong>{item.stockQuantity === 0 ? <p>Немає в наявності</p> : item.stockQuantity <= item.lowStockThreshold && <p>Закінчується · поріг {item.lowStockThreshold} шт.</p>}</td><td><ProductStatusBadge status={item.publicationStatus} />{!item.isActive && <p>Позиція неактивна</p>}</td></tr>)}</tbody></table>{!resource.data.items.length && <p className="product-empty">Позицій за цими умовами немає.</p>}</div><PaginationControls pagination={resource.data.pagination} onChange={setPage} disabled={resource.pending} /></>}</>;
}
