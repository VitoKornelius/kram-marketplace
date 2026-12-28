import { Link } from "react-router-dom";
import { ShoppingBag } from "lucide-react";
import { useAuth } from "../auth";
import { useCart } from "./hooks";
import "./cart.css";
export function CartHeaderLink() {
  const auth = useAuth(); const state = useCart();
  const active = auth.status === "authenticated" && auth.user?.status === "ACTIVE";
  const units = active && state.status === "ready" ? state.data?.unitCount : undefined;
  return <Link className="nav-profile cart-header-link" to="/cart" aria-label={`Кошик${active ? units === undefined ? ": кількість уточнюється" : `: ${units} шт.` : ""}`}><ShoppingBag size={18} aria-hidden="true" /><span>Кошик</span>{active && <span className={`cart-badge${units === undefined ? " cart-badge-unknown" : ""}`} aria-hidden="true">{units === undefined ? "?" : units.toLocaleString("uk-UA")}</span>}</Link>;
}
