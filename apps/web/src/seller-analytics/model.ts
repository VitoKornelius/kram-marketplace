import type { SellerAnalyticsPeriodInput, SellerProductSort } from "@marketplace/shared";

export const periods = { TODAY: "Сьогодні", LAST_7_DAYS: "Останні 7 днів", LAST_30_DAYS: "Останні 30 днів", THIS_MONTH: "Цей місяць", CUSTOM: "Власний період" } as const;
export const tabs = { overview: "Огляд", sales: "Продажі", orders: "Замовлення", products: "Товари", conversion: "Конверсія", fulfillment: "Виконання" } as const;
export const sorts: Record<SellerProductSort, string> = { COMPLETED_UNITS: "Завершені одиниці", COMPLETED_AMOUNT: "Сума завершених продажів", PAID_ORDERS: "Оплачені замовлення", VIEWS: "Перегляди товарів", CART_ADDS: "Додавання до кошика", CONVERSION: "Конверсія товару" };
export const behaviorColumns = [
  { key: "storeViews", title: "Перегляди магазину", color: "#24563e", dash: undefined },
  { key: "productViews", title: "Перегляди товарів", color: "#526b9b", dash: "8 5" },
  { key: "cartAdds", title: "Додавання до кошика", color: "#ac4831", dash: "2 5" },
  { key: "checkoutStarts", title: "Початки оформлення", color: "#7c4f91", dash: "12 4 2 4" },
] as const;
export const allocationLabels = { HELD: "Утримується", DISPUTED: "У спорі", RELEASED: "Доступно", REFUNDED: "Повернено покупцям", PAID_OUT: "Виплачено" } as const;
export const publicationLabels: Record<string, string> = { DRAFT: "Чернетка", PENDING_REVIEW: "На розгляді", ACTIVE: "Активний", REJECTED: "Потребує змін", BLOCKED: "Заблоковано", ARCHIVED: "В архіві", INACTIVE: "Неактивний" };
export const returnLabels: Record<string, string> = { REQUESTED: "Очікує рішення", APPROVED: "Схвалено", REJECTED: "Відхилено", CANCELLED: "Скасовано", RETURN_SHIPPED: "Відправлено покупцем", RETURN_RECEIVED: "Отримано продавцем", REFUNDED: "Кошти повернено" };
export const orderLabels: Record<string, string> = { PAID: "Оплачено", CONFIRMED: "Підтверджено", PROCESSING: "Обробляється", SHIPPED: "Відправлено", COMPLETED: "Завершено", CANCELLED: "Скасовано", DISPUTED: "У спорі", REFUNDED: "Повернено кошти" };
export function money(value: string): string {
  const raw = BigInt(value); const absolute = raw < 0n ? -raw : raw;
  return `${raw < 0n ? "−" : ""}${(absolute / 100n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, "\u00a0")},${(absolute % 100n).toString().padStart(2, "0")} грн`;
}
export function chartFraction(value: string | number, maximum: bigint): number {
  if (maximum === 0n) return 0;
  return Number(BigInt(value) * 10000n / maximum) / 10000;
}
export const dateTime = (value: string | null) => value ? new Intl.DateTimeFormat("uk-UA", { dateStyle: "short", timeStyle: "short", timeZone: "Europe/Kyiv" }).format(new Date(value)) : "—";
export const ratio = (value: number | null) => value === null ? "—" : `${value.toLocaleString("uk-UA", { maximumFractionDigits: 2 })}%`;
export function validDate(value: string): boolean {
  return /^(20\d{2}|2100)-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(`${value}T00:00:00Z`)) && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;
}
export function periodError(input: SellerAnalyticsPeriodInput): string | null {
  if (input.period !== "CUSTOM") return null;
  if (!input.from || !input.to || !validDate(input.from) || !validDate(input.to)) return "Укажіть справжні календарні дати в межах 2000–2100 років.";
  const days = (Date.parse(input.to) - Date.parse(input.from)) / 86400000 + 1;
  if (days < 1) return "Дата завершення має бути не раніше дати початку.";
  if (days > 3660) return "Період не може перевищувати 3660 календарних днів.";
  return null;
}
export function readQuery(params: URLSearchParams) {
  const candidate = params.get("period") ?? "LAST_30_DAYS";
  const period = (Object.hasOwn(periods, candidate) ? candidate : "LAST_30_DAYS") as keyof typeof periods;
  const input: SellerAnalyticsPeriodInput = period === "CUSTOM" ? { period, from: params.get("from") ?? "", to: params.get("to") ?? "" } : { period };
  const positive = (key: string, fallback: number, maximum: number) => { const raw = params.get(key) ?? ""; return /^[1-9]\d*$/.test(raw) && Number.isSafeInteger(Number(raw)) && Number(raw) <= maximum ? Number(raw) : fallback; };
  const sortValue = params.get("sort") ?? "COMPLETED_UNITS";
  const statusValue = params.get("status") ?? "ALL";
  const tabValue = params.get("tab") ?? "overview";
  return { input, error: periodError(input), page: positive("page", 1, 100000), pageSize: positive("pageSize", 20, 100),
    sort: (Object.hasOwn(sorts, sortValue) ? sortValue : "COMPLETED_UNITS") as SellerProductSort,
    status: (Object.hasOwn(allocationLabels, statusValue) ? statusValue : "ALL") as keyof typeof allocationLabels | "ALL",
    tab: (Object.hasOwn(tabs, tabValue) ? tabValue : "overview") as keyof typeof tabs };
}
export function periodQuery(input: SellerAnalyticsPeriodInput): URLSearchParams {
  return new URLSearchParams(input.period === "CUSTOM" ? { period: input.period, from: input.from ?? "", to: input.to ?? "" } : { period: input.period });
}
export function updateQuery(params: URLSearchParams, changes: Record<string, string | null>): URLSearchParams {
  const next = new URLSearchParams(params);
  for (const [key, value] of Object.entries(changes)) value === null ? next.delete(key) : next.set(key, value);
  if (changes.period && changes.period !== "CUSTOM") { next.delete("from"); next.delete("to"); }
  if (Object.keys(changes).some(key => key !== "page")) next.delete("page");
  return next;
}
export type SellerActor = { status: string; user: { id: string; status: string; role: string } | null };
export const actorKey = (auth: SellerActor) => auth.status === "authenticated" && auth.user ? `${auth.user.id}:${auth.user.status}:${auth.user.role}` : null;
