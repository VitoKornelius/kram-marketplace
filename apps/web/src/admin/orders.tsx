import { Link } from "react-router-dom";
import type { AdminOrderIndexDTO } from "@marketplace/shared";
import { Notice } from "../components";
import { formatMoney } from "../products/money";
import { AdminAccess, AdminPage, Filters, ListBoundary, Pagination, ReadState, Snapshot, StoreFlags, date, statusLabels, statusOptions, useListNavigation } from "./common";
import { adminListPath, orderStatuses, type AdminFilters } from "./filters";
import { useAdminRead } from "./hooks";
export function AdminOrderIndexPage() { return <AdminAccess><ListBoundary kind="orders">{filters => <OrderIndex filters={filters} />}</ListBoundary></AdminAccess>; }
function OrderIndex({ filters }: { filters: AdminFilters }) {
  const resource = useAdminRead<AdminOrderIndexDTO>(adminListPath("orders", filters)); const navigation = useListNavigation(filters);
  return <AdminPage title="Оплачені замовлення" intro="Індекс містить оплачені замовлення, включно із завершеними та поверненими. Відкрийте замовлення для чинного процесу розгляду."><Filters key={navigation.search} kind="orders" filters={filters} fields={[{ key: "publicNumber", label: "Точний номер", placeholder: "123-1" }, { key: "status", label: "Стан", options: statusOptions(orderStatuses) }, { key: "storeId", label: "ID магазину" }, { key: "buyerId", label: "ID покупця" }, { key: "blockedSeller", label: "Зобов’язання заблокованого продавця", options: [{ value: "true", label: "Тільки незавершені" }, { value: "false", label: "Решта замовлень" }] }]} />
    {filters.values.blockedSeller === "true" && <Notice kind="warning">Це чинні оплачені зобов’язання, де магазин або власника заблоковано. Розглядайте їх через наявні процеси скасування, спору та повернення; блокування не повертає кошти автоматично.</Notice>}
    <ReadState resource={resource} empty={resource.data?.items.length === 0}>{resource.data && <><Snapshot asOf={resource.data.asOf} /><div className="admin-table-wrap"><table className="admin-table"><thead><tr><th>Замовлення</th><th>Магазин</th><th>Стан</th><th>Сума UAH</th><th>Оплачено</th></tr></thead><tbody>{resource.data.items.map(order => <tr key={order.id}><td><Link to={`/admin/orders/${order.id}${navigation.search}`}>№ {order.publicNumber}</Link><small>{order.lineCount} позицій</small></td><td><Link to={`/admin/stores/${order.store.id}`}>{order.store.name}</Link><StoreFlags store={order.store} /></td><td>{statusLabels[order.status]}<small>{statusLabels[order.allocationStatus]}</small>{order.blockedSellerObligation && <span className="admin-badge warning">Потрібне виконання зобов’язань</span>}</td><td>{formatMoney(order.itemsSubtotalMinor)}<small><Link to={`/admin/finance/payments/${order.paymentId}`}>Переглянути оплату</Link></small></td><td>{date(order.paidAt)}</td></tr>)}</tbody></table></div></>}</ReadState>{resource.data && <Pagination data={resource.data} onPage={navigation.page} disabled={resource.status === "loading"} />}
  </AdminPage>;
}
