import { useId } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { Heart, LoaderCircle, RefreshCw, Trash2 } from "lucide-react";
import { errorMessage, useAuth } from "../auth";
import { favoritesStore, useFavorite } from "./hooks";
import { favoriteLoginHref } from "./state";
import "./favorites.css";

export function FavoriteButton({ productId, compact = false, removeOnly = false, disabled = false }: {
  productId: string; compact?: boolean; removeOnly?: boolean; disabled?: boolean;
}) {
  const auth = useAuth(); const state = useFavorite(productId, !disabled); const location = useLocation(); const navigate = useNavigate(); const id = useId();
  const active = auth.status === "authenticated" && auth.user?.status === "ACTIVE";
  const guest = auth.status === "anonymous"; const blocked = auth.user?.status === "BLOCKED" || state.denied;
  const saved = state.membership[productId]; const pending = !!state.pending[productId];
  const error = state.errors[productId]; const unknown = active && saved === undefined;
  const unavailable = disabled || blocked || pending || auth.status === "loading" || auth.status === "unavailable";
  const canRetryRead = unknown && state.status === "error";
  const label = blocked ? "Обране недоступне" : pending ? "Зберігаємо зміни…" : guest ? "Увійти, щоб додати до обраного"
    : canRetryRead ? "Повторити перевірку обраного" : unknown && !removeOnly ? "Перевіряємо обране…"
    : removeOnly || saved ? "Видалити з обраного" : "Додати до обраного";
  const click = () => {
    if (unavailable) return;
    if (guest) { navigate(favoriteLoginHref(location)); return; }
    if (!active) return;
    if (unknown && !removeOnly) { if (canRetryRead) void favoritesStore.refresh(true); return; }
    void favoritesStore.setFavorite(productId, removeOnly ? false : !saved);
  };
  const message = error ? `${errorMessage(error)} Перевірте поточний стан перед повторенням.`
    : canRetryRead ? "Не вдалося перевірити обране. Повторіть запит."
    : auth.status === "unavailable" ? "Не вдалося перевірити сесію. Увійдіть знову."
    : blocked ? "Обране недоступне для цього облікового запису." : null;
  return <div className={`favorite-control${compact ? " favorite-control-compact" : ""}`}>
    <button type="button" className={`favorite-button${saved && active ? " favorite-button-saved" : ""}${removeOnly ? " favorite-button-remove" : ""}`}
      onClick={click} disabled={unavailable || unknown && !canRetryRead && !removeOnly}
      aria-label={label} aria-pressed={active && !unknown ? saved : undefined} aria-busy={pending || unknown && state.status === "loading"}
      aria-describedby={message ? `${id}-message` : undefined} title={label}>
      {pending || unknown && !canRetryRead && !removeOnly ? <LoaderCircle size={18} className="spin" aria-hidden="true" />
        : canRetryRead && !removeOnly ? <RefreshCw size={18} aria-hidden="true" />
        : removeOnly ? <Trash2 size={17} aria-hidden="true" /> : <Heart size={18} fill={saved && active ? "currentColor" : "none"} aria-hidden="true" />}
      <span>{label}</span>
    </button>
    {message && <p id={`${id}-message`} className="favorite-error" role="alert">{message}{!!error && unknown && <button type="button" className="inline-button" disabled={pending} onClick={() => { void favoritesStore.refresh(true); }}>Оновити стан</button>}</p>}
  </div>;
}
