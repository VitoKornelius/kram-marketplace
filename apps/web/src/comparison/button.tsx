import { useId } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { Check, Columns3 } from "lucide-react";
import { errorMessage, useAuth } from "../auth";
import { comparisonStore, useComparisonProduct } from "./hooks";
import { comparisonHref, comparisonLoginHref } from "./state";
import "./comparison.css";

export function ComparisonButton({ productId, categoryId, hasVariants, selectedVariantId, disabled = false, compact = false }: {
  productId: string; categoryId: string; hasVariants: boolean; selectedVariantId?: string | null; disabled?: boolean; compact?: boolean;
}) {
  const auth = useAuth(); const state = useComparisonProduct(productId, !disabled); const navigate = useNavigate(); const location = useLocation(); const id = useId();
  const active = auth.status === "authenticated" && auth.user?.status === "ACTIVE";
  const saved = state.membership[productId]; const unknown = active && saved === undefined;
  const blocked = state.denied || auth.user?.status === "BLOCKED";
  const retry = unknown && state.status === "error";
  const needsChoice = hasVariants && !selectedVariantId;
  const replacing = !!saved && !needsChoice && saved.selectedVariantId !== (hasVariants ? selectedVariantId : null);
  const savedSelection = active && !!saved && !replacing && !blocked && !state.pending;
  const label = blocked ? "Порівняння недоступне" : auth.status === "anonymous" ? "Увійти, щоб порівнювати" : state.pending ? "Зберігаємо зміни…" : retry ? "Оновити порівняння"
    : unknown ? "Перевіряємо порівняння…" : replacing ? "Порівнювати цей варіант" : saved ? "У порівнянні — відкрити порівняння"
    : needsChoice ? "Обрати варіант для порівняння" : "Додати до порівняння";
  const unavailable = disabled || blocked || state.pending || auth.status === "loading" || auth.status === "unavailable" || unknown && !retry;
  const click = () => {
    if (unavailable) return;
    if (auth.status === "anonymous") { navigate(comparisonLoginHref(location)); return; }
    if (!active) return;
    if (unknown) { void comparisonStore.refresh(true); return; }
    if (saved && !replacing) { navigate(comparisonHref(saved.categoryId)); return; }
    if (needsChoice) { navigate(`/products/${productId}`); return; }
    const selection = hasVariants ? selectedVariantId! : null;
    void comparisonStore.run(saved
      ? { kind: "replace", productId, categoryId: saved.categoryId, selectedVariantId: selection, expectedSelectedVariantId: saved.selectedVariantId }
      : { kind: "add", productId, categoryId, selectedVariantId: selection });
  };
  const message = state.operationError ? `${errorMessage(state.operationError)} Стан оновлено або потребує перевірки; повторна дія — лише за вашим вибором.`
    : retry ? "Не вдалося перевірити порівняння. Оновіть стан." : blocked ? "Порівняння недоступне для цього облікового запису."
    : auth.status === "unavailable" ? "Не вдалося перевірити сесію." : null;
  return <div className={`comparison-control${compact ? " comparison-control-compact" : ""}`}>
    <button type="button" className={`comparison-button${savedSelection ? " comparison-button-saved" : ""}`} onClick={click} disabled={unavailable} title={label} aria-label={label}
      aria-busy={state.pending || unknown && state.status === "loading"} aria-describedby={message ? `${id}-message` : undefined}>
      {savedSelection ? <Check size={18} aria-hidden="true" /> : <Columns3 size={18} aria-hidden="true" />}<span>{savedSelection ? "У порівнянні" : label}</span>
    </button>
    {message && <p className="comparison-error" id={`${id}-message`} role="alert">{message}</p>}
  </div>;
}
