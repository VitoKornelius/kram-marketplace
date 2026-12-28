import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { StoreImage, StoreImageInput } from "@marketplace/shared";
import { PrivateImage, useProductAction } from "../products/shared";
import { getProductOperation } from "../products/client";
import { ActionFeedback } from "./common";
const uploadScopes = new Set<string>();
const uploadListeners = new Set<() => void>();
const subscribe = (listener: () => void) => { uploadListeners.add(listener); return () => { uploadListeners.delete(listener); }; };
function registerScope(scope: string) {
  if (uploadScopes.has(scope)) return;
  uploadScopes.add(scope);
  getProductOperation(scope).subscribe(() => uploadListeners.forEach(listener => listener()));
}
function unresolved(prefix: string) { return [...uploadScopes].filter(scope => scope.startsWith(`${prefix}:`) && ["pending", "uncertain", "confirmed"].includes(getProductOperation(scope).snapshot().phase)); }
export function isStoreMediaBusy(prefix: string) { return unresolved(prefix).length > 0; }
export function useStoreMediaBusy(prefix: string) { return useSyncExternalStore(subscribe, () => isStoreMediaBusy(prefix)); }
export function StoreUploadFeedback({ scope }: { scope: string }) {
  const snapshot = useSyncExternalStore(subscribe, () => unresolved(scope).map(key => `${key}=${getProductOperation(key).snapshot().phase}`).join("|"));
  if (!snapshot) return null;
  return <div className="sf-upload-operations">{unresolved(scope).map(key => <UploadOperation key={key} scope={key} />)}</div>;
}
function UploadOperation({ scope }: { scope: string }) {
  const action = useProductAction(scope);
  return <><ActionFeedback action={action} />{action.state.phase === "confirmed" && <p role="status">Зображення завантажено. Відкрийте його поле в налаштуваннях, щоб застосувати результат. До цього збереження призупинено.</p>}</>;
}
export function StoreMedia({ image, className = "" }: { image: StoreImage | null; className?: string }) {
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [image?.url]);
  if (!image || failed) return <div className={`sf-image-placeholder ${className}`} role="img" aria-label={image?.altText || "Зображення відсутнє"}>Без зображення</div>;
  if (/^\/api\/v1\/store-media\/[^/]+\/private$/.test(image.url)) return <PrivateImage path={image.url.replace(/^\/api\/v1/, "")} alt={image.altText} className={className} />;
  return <img className={className} src={image.url} alt={image.altText} loading="lazy" onError={() => setFailed(true)} />;
}
export function StoreMediaField({ value, onChange, scope, disabled = false, editableAlt = true }: { value: StoreImageInput | null; onChange: (image: StoreImageInput | null) => void; scope: string; disabled?: boolean; editableAlt?: boolean }) {
  const operationScope = `${scope}:upload`; registerScope(operationScope);
  const action = useProductAction(operationScope); const [error, setError] = useState<string | null>(null);
  const handled = useRef<unknown>(null); const callback = useRef(onChange); callback.current = onChange; const alt = useRef(value?.altText || "Зображення магазину"); alt.current = value?.altText || "Зображення магазину";
  useEffect(() => {
    if (action.state.phase !== "confirmed" || handled.current === action.state.result) return;
    handled.current = action.state.result;
    const result = action.state.result as { upload: { id: string } };
    callback.current({ mediaId: result.upload.id, altText: alt.current }); action.operation.reconcile();
  }, [action.state.phase, action.state.result, action.operation]);
  return <><fieldset className="sf-media-field" disabled={disabled || action.locked}><legend>Зображення</legend>
    {value && <><StoreMedia image={{ url: `/api/v1/store-media/${value.mediaId}/private`, altText: value.altText }} />{editableAlt && <label>Опис зображення<input value={value.altText} maxLength={200} required onChange={event => onChange({ ...value, altText: event.target.value })} /></label>}<button type="button" className="button button-secondary" onClick={() => onChange(null)}>Прибрати зображення</button></>}
    <label>Завантажити JPEG, PNG або WebP (до 5 МіБ)<input type="file" accept="image/jpeg,image/png,image/webp" onChange={event => {
      const file = event.target.files?.[0]; event.target.value = ""; if (!file) return;
      if (!["image/jpeg", "image/png", "image/webp"].includes(file.type) || file.size > 5 * 1024 * 1024) { setError("Оберіть JPEG, PNG або WebP розміром до 5 МіБ."); return; }
      setError(null); action.run({ path: "/seller/store/uploads", method: "POST", body: file, label: "Завантаження зображення", kind: "upload" });
    }} /></label>{error && <p role="alert">{error}</p>}
  </fieldset><ActionFeedback action={action} /></>;
}


