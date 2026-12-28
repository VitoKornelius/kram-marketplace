import { Link } from "react-router-dom";
import { Columns3 } from "lucide-react";
import { useAuth } from "../auth";
import { useComparison } from "./hooks";
import "./comparison.css";
export function ComparisonHeaderLink() {
  const auth = useAuth(); const state = useComparison();
  const active = auth.status === "authenticated" && auth.user?.status === "ACTIVE" && !state.denied;
  return <Link className="nav-profile comparison-header" to="/compare" aria-label={`Порівняння${active ? state.count === null ? ": кількість уточнюється" : `: товарів — ${state.count}` : ""}`}>
    <Columns3 size={18} aria-hidden="true" /><span>Порівняння</span>{active && <span className="comparison-badge" aria-hidden="true">{state.count ?? "?"}</span>}
  </Link>;
}
