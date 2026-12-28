import { useCallback, type ReactNode } from "react";
import { Link, useLocation } from "react-router-dom";
import { LayoutDashboard, Package, ShoppingBag, MessageCircle, Store, ChartNoAxesCombined, Wallet, Settings } from "lucide-react";
import { useAuth } from "./auth";
import { getSellerStore } from "./store-client";
import { useProductResource } from "./products/shared";
import "./seller-workspace.css";
import "./products/improvements.css";

const sections = [
  { label: "Огляд", icon: LayoutDashboard, links: [["/seller/dashboard", "Огляд магазину"]] },
  { label: "Товари", icon: Package, links: [["/seller/products", "Усі товари"], ["/seller/products?view=inventory", "Залишки"]] },
  { label: "Замовлення", icon: ShoppingBag, links: [["/seller/orders", "Замовлення"], ["/seller/returns", "Повернення"], ["/seller/disputes", "Спори"]] },
  { label: "Покупці", icon: MessageCircle, links: [["/seller/messages", "Повідомлення"], ["/seller/reviews", "Відгуки"]] },
  { label: "Вітрина", icon: Store, links: [["/seller/store/design", "Оформлення"], ["/seller/collections", "Добірки"], ["/seller/store/preview", "Попередній перегляд"]] },
  { label: "Аналітика", icon: ChartNoAxesCombined, links: [["/seller/analytics", "Аналітика"]] },
  { label: "Фінанси", icon: Wallet, links: [["/seller/finance", "Баланс"], ["/seller/finance/transactions", "Операції"]] },
  { label: "Налаштування", icon: Settings, links: [["/seller/store/settings", "Магазин"], ["/seller/application", "Заява магазину"]] },
];
function SellerNavigation({ children }: { children: ReactNode }) {
  const { user } = useAuth(); const location = useLocation();
  const loader = useCallback(() => getSellerStore(), [user?.id]); const store = useProductResource(loader);
  const active = (to: string) => {
    if (to.startsWith("/seller/products")) return location.pathname.startsWith("/seller/products") && (new URLSearchParams(location.search).get("view") === "inventory") === to.includes("?");
    return location.pathname === to || (to !== "/seller/finance" && location.pathname.startsWith(to + "/"));
  };
  return <div className="seller-workspace"><aside className="seller-sidebar"><div className="seller-identity"><span>КАБІНЕТ ПРОДАВЦЯ</span><strong>{store.data?.store?.name || "Мій магазин"}</strong>{store.data?.store && <Link to={`/store/${store.data.store.slug}`}>Відкрити вітрину ↗</Link>}</div><details className="seller-menu" open={!window.matchMedia("(max-width: 760px)").matches}><summary>Меню продавця</summary><nav aria-label="Меню продавця">{sections.map(({ label, icon: Icon, links }) => <div className="seller-nav-group" key={label}><div className="seller-nav-title"><Icon size={17} aria-hidden="true" />{label}</div>{links.map(([to, text]) => <Link key={to} to={to!} aria-current={active(to!) ? "page" : undefined}>{text}</Link>)}</div>)}</nav></details></aside><div className="seller-workspace-content">{children}</div></div>;
}
export function SellerWorkspace({ children }: { children: ReactNode }) {
  const location = useLocation(); const auth = useAuth();
  return auth.status === "authenticated" && /^\/seller(?:\/|$)/.test(location.pathname) ? <SellerNavigation key={auth.user?.id}>{children}</SellerNavigation> : <>{children}</>;
}
