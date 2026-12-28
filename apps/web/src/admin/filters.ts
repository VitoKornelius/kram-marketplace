export type AdminListKind = "users" | "orders" | "payments" | "audit";
export type AdminFilters = { page: number; pageSize: number; values: Record<string, string> };
export const orderStatuses = ["PAID", "CONFIRMED", "PROCESSING", "SHIPPED", "COMPLETED", "CANCELLED", "DISPUTED", "REFUNDED"];
export const paymentStatuses = ["PENDING", "PROCESSING", "PAID", "PARTIALLY_REFUNDED", "REFUNDED", "FAILED", "CANCELLED"];
const fields: Record<AdminListKind, string[]> = { users: ["search", "status", "userId"], orders: ["publicNumber", "status", "storeId", "buyerId", "blockedSeller"], payments: ["publicNumber", "status"], audit: ["adminId", "action", "entityType", "entityId", "requestId", "from", "to"] };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const validAdminId = (id: string) => uuid.test(id);
const error = () => new Error("Некоректні параметри. Перевірте фільтри або скиньте їх.");
function pageNumber(value: string, maximum: number) { if (!/^[1-9][0-9]*$/.test(value) || value.length > 6 || Number(value) > maximum) throw error(); return Number(value); }
function utc(value: string) { return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value) && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === (value.includes(".") ? value : value.replace("Z", ".000Z")); }
export function parseAdminFilters(kind: AdminListKind, search: string): AdminFilters {
  const params = new URLSearchParams(search); const values: Record<string, string> = {};
  for (const [key, value] of params) {
    if (!["page", "pageSize", ...fields[kind]].includes(key) || params.getAll(key).length !== 1) throw error();
    if (key !== "page" && key !== "pageSize") values[key] = value;
  }
  const page = pageNumber(params.get("page") ?? "1", 100000); const pageSize = pageNumber(params.get("pageSize") ?? "20", 100);
  for (const [key, value] of Object.entries(values)) {
    if (["userId", "storeId", "buyerId", "adminId", "entityId", "requestId"].includes(key)) { if (!uuid.test(value)) throw error(); values[key] = value.toLowerCase(); }
    if (key === "search") { if ([...value.trim()].length > 100 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u.test(value)) throw error(); values[key] = value.trim(); }
    if (key === "status" && !(kind === "users" ? ["ACTIVE", "BLOCKED"] : kind === "orders" ? orderStatuses : paymentStatuses).includes(value)) throw error();
    if (key === "blockedSeller" && !["true", "false"].includes(value)) throw error();
    if (key === "publicNumber") {
      if (kind === "orders" ? value.length > 64 || !/^[1-9][0-9]*-[1-9][0-9]*$/.test(value) : !/^[1-9][0-9]{0,18}$/.test(value) || BigInt(value) > 9223372036854775807n) throw error();
    }
    if (["action", "entityType"].includes(key) && (value.length > 100 || !/^[A-Z][A-Z0-9_]*$/.test(value))) throw error();
    if (["from", "to"].includes(key) && !utc(value)) throw error();
  }
  if (kind === "orders" && values.blockedSeller === "true" && values.status && !["PAID", "CONFIRMED", "PROCESSING", "SHIPPED", "DISPUTED"].includes(values.status)) throw new Error("Черга заблокованих продавців містить тільки незавершені оплачені замовлення.");
  if (kind === "audit" && ((values.from === undefined) !== (values.to === undefined) || values.from && values.to && Date.parse(values.from) > Date.parse(values.to))) throw new Error("Вкажіть обидві межі UTC; початок має передувати кінцю.");
  return { page, pageSize, values };
}
export function adminFilterSearch(filters: AdminFilters) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(filters.values)) if (value !== "") params.set(key, value);
  if (filters.page !== 1) params.set("page", String(filters.page));
  if (filters.pageSize !== 20) params.set("pageSize", String(filters.pageSize));
  return params.size ? `?${params}` : "";
}
export function adminListPath(kind: AdminListKind, filters: AdminFilters) {
  const base = { users: "/admin/users", orders: "/admin/order-index", payments: "/admin/finance/payments", audit: "/admin/audit-log" }[kind];
  const params = new URLSearchParams(adminFilterSearch(filters)); params.set("page", String(filters.page)); params.set("pageSize", String(filters.pageSize)); return `${base}?${params}`;
}
