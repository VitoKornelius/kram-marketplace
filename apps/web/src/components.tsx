import { useRef, useState, type FormEvent, type InputHTMLAttributes, type ReactNode } from "react";
import { AlertCircle, CheckCircle2, Eye, EyeOff, LoaderCircle } from "lucide-react";
import { ApiError, errorMessage } from "./auth";

export function Notice({ children, kind = "info" }: { children: ReactNode; kind?: "info" | "error" | "success" | "warning" }) {
  return <div className={`notice notice-${kind}`} role={kind === "error" ? "alert" : "status"}>
    {kind === "success" ? <CheckCircle2 size={20} aria-hidden="true" /> : <AlertCircle size={20} aria-hidden="true" />}
    <div>{children}</div>
  </div>;
}

export function Loading({ children = "Відновлюємо вашу сесію…" }: { children?: ReactNode }) {
  return <div className="loading-state" role="status"><LoaderCircle className="spin" size={26} aria-hidden="true" /><p>{children}</p></div>;
}

export function Field({ label, hint, error, id, type, ...props }: InputHTMLAttributes<HTMLInputElement> & { label: string; hint?: string; error?: string; id: string }) {
  const [visible, setVisible] = useState(false);
  const password = type === "password";
  const descriptions = [hint ? `${id}-hint` : "", error ? `${id}-error` : ""].filter(Boolean).join(" ") || undefined;
  return <div className="field">
    <label htmlFor={id}>{label}</label>
    <div className={password ? "input-wrap has-toggle" : "input-wrap"}>
      <input {...props} id={id} type={password && visible ? "text" : type} aria-invalid={error ? true : undefined} aria-describedby={descriptions} />
      {password && <button className="password-toggle" type="button" aria-label={visible ? "Приховати пароль" : "Показати пароль"} aria-pressed={visible} onClick={() => setVisible(!visible)} disabled={props.disabled}>
        {visible ? <EyeOff size={19} aria-hidden="true" /> : <Eye size={19} aria-hidden="true" />}
      </button>}
    </div>
    {hint && <small id={`${id}-hint`} className="field-hint">{hint}</small>}
    {error && <small id={`${id}-error`} className="field-error">{error}</small>}
  </div>;
}

export function useSubmission() {
  const inFlight = useRef(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fields, setFields] = useState<Record<string, string>>({});
  const submit = async (event: FormEvent | null, action: () => Promise<void>) => {
    event?.preventDefault();
    if (inFlight.current) return;
    inFlight.current = true;
    setPending(true); setError(null); setFields({});
    try { await action(); }
    catch (failure) {
      setError(errorMessage(failure));
      if (failure instanceof ApiError) setFields(Object.fromEntries(failure.details.map(detail => [detail.field, detail.message])));
    } finally { inFlight.current = false; setPending(false); }
  };
  return { pending, error, fields, submit };
}

export function SubmitButton({ pending, children, busyText = "Зачекайте…" }: { pending: boolean; children: ReactNode; busyText?: string }) {
  return <button className="button button-primary full-width" type="submit" disabled={pending}>
    {pending && <LoaderCircle size={18} className="spin" aria-hidden="true" />}{pending ? busyText : children}
  </button>;
}

export function passwordValidation(password: string, confirmation: string) {
  if (password !== confirmation) throw new ApiError(400, "PASSWORD_MISMATCH", "Паролі не збігаються.", [{ field: "confirmation", message: "Повторіть новий пароль без змін." }]);
  const characters = Array.from(password).length;
  if (characters < 12 || characters > 128 || new TextEncoder().encode(password).length > 512) {
    throw new ApiError(400, "INVALID_PASSWORD", "Пароль має містити від 12 до 128 символів.", [{ field: "password", message: "Використайте від 12 до 128 символів." }]);
  }
}
