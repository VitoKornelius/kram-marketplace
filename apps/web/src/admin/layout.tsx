import { NavLink, Outlet } from "react-router-dom";
import { useAuth } from "../auth";
import { AdminAccess, AdminFeedback } from "./common";
import "./admin.css";
const groups = [
  { label: "Огляд", links: [["/admin/dashboard", "Панель огляду"], ["/admin/users", "Користувачі"]] },
  { label: "Каталог", links: [["/admin/stores", "Магазини"], ["/admin/products", "Товари"], ["/admin/categories", "Категорії"]] },
  { label: "Операції", links: [["/admin/orders", "Оплачені замовлення"], ["/admin/orders/shipped-attention", "Увага до відправлень"], ["/admin/disputes", "Спори"], ["/admin/returns", "Повернення"]] },
  { label: "Модерація", links: [["/admin/reports", "Скарги"], ["/admin/reviews", "Відгуки та відповіді"]] },
  { label: "Платформа", links: [["/admin/notifications", "Сповіщення"], ["/admin/finance", "Фінанси"], ["/admin/settings", "Налаштування"], ["/admin/audit-log", "Журнал аудиту"]] },
];
export function AdminLayout() {
  const auth = useAuth();
  return <AdminAccess><div className="admin-layout"><aside className="admin-sidebar"><h2>Адмінпанель</h2><nav aria-label="Адміністративні розділи">{groups.map(group => <section key={group.label}><h3>{group.label}</h3>{group.links.map(([path, label]) => <NavLink key={path} to={path!} end={path === "/admin/orders"}>{label}</NavLink>)}</section>)}</nav></aside><div className="admin-content"><AdminFeedback /><Outlet key={`${auth.user?.id}:${auth.user?.status}:${auth.user?.role}`} /></div></div></AdminAccess>;
}
