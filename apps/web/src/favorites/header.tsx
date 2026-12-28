import { Link } from "react-router-dom";
import { Heart } from "lucide-react";
import { useAuth } from "../auth";
import { useFavorites } from "./hooks";
import "./favorites.css";

export function FavoriteHeaderLink() {
  const auth = useAuth(); const state = useFavorites();
  const active = auth.status === "authenticated" && auth.user?.status === "ACTIVE";
  const count = active && !state.denied ? state.count : null;
  return <Link className="nav-profile favorite-header-link" to="/favorites" aria-label={`Обране${active ? count === null ? ": кількість уточнюється" : `: товарів — ${count}` : ""}`}>
    <Heart size={18} aria-hidden="true" /><span>Обране</span>{active && <span className={`favorite-badge${count === null ? " favorite-badge-unknown" : ""}`} aria-hidden="true">{count === null ? "?" : count.toLocaleString("uk-UA")}</span>}
  </Link>;
}
