import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import type { StoreSettingsDTO, StoreSettingsRead } from "@marketplace/shared";
import { errorMessage, useAuth } from "./auth";
import { usePrivateRead } from "./checkout/hooks";
import { Field, Loading, Notice } from "./components";
import { PublicCategorySelector } from "./category-pages";
import { OperationNotice, useProductAction, type ProductAction } from "./products/shared";
import { StoreMediaField, useStoreMediaBusy } from "./storefront/media";
import { SellerFrame, useRetainedEditor } from "./storefront/common";
import { storeSettingsDraft, storeSettingsInput } from "./store-settings-state";

export function SellerStoreSettingsPage() {
  const auth = useAuth();
  if (auth.status !== "authenticated" || auth.user?.status !== "ACTIVE") return <SellerFrame title="Налаштування магазину"><Notice kind="warning">Редагування доступне активному власнику активного магазину.</Notice><Link to="/seller/application" className="text-link">Стан заявки магазину</Link></SellerFrame>;
  return <Settings key={auth.user.id} actorId={auth.user.id} />;
}

function Settings({ actorId }: { actorId: string }) {
  const resource = usePrivateRead<StoreSettingsRead>("/seller/store/settings");
  const scope = `${actorId}:store-settings`; const action = useProductAction(scope); const mediaBusy = useStoreMediaBusy(scope);
  const [resetToken, setResetToken] = useState(0); const [success, setSuccess] = useState(false);
  const ticket = useRef<{ revision: number } | null>(null); const handled = useRef<unknown>(null);
  useEffect(() => {
    if (action.state.phase !== "confirmed" || handled.current === action.state.result) return;
    handled.current = action.state.result; ticket.current = { revision: resource.revision };
    void resource.refresh(true);
  }, [action.state.phase, action.state.result, resource.revision, resource.refresh]);
  useEffect(() => {
    if (!ticket.current || resource.status !== "ready" || resource.revision <= ticket.current.revision) return;
    ticket.current = null; setSuccess(action.state.phase === "confirmed"); action.operation.reconcile(); setResetToken(value => value + 1);
  }, [resource.status, resource.revision, action.state.phase, action.operation]);
  const refresh = () => { void resource.refresh(true); };
  const replaceDraft = () => { ticket.current = { revision: resource.revision }; refresh(); };
  return <SellerFrame title="Налаштування магазину"><p>Основні дані, публічна адреса, логотип і поріг низького залишку. Збереження перевіряє вашу версію; товари та історія замовлень залишаються пов’язаними з магазином.</p><OperationNotice action={action} reload={refresh} />{success && <Notice kind="success">Налаштування збережено. Актуальну версію перевірено.</Notice>}
    {!!resource.error && <Notice kind="error"><p>{errorMessage(resource.error)}</p><button type="button" className="button button-secondary" onClick={refresh}>Перевірити доступ і завантажити дані</button><p><Link className="text-link" to="/seller/application">Стан заявки магазину</Link></p></Notice>}
    {!resource.data && !resource.error && <Loading>Завантажуємо налаштування…</Loading>}
    {resource.data && !resource.error && <><StoreSettingsForm store={resource.data.store} scope={scope} action={action} resetToken={resetToken} disabled={resource.status !== "ready" || action.locked || mediaBusy} /><div className="sf-form-actions"><button type="button" className="button button-secondary" disabled={resource.status === "loading" || ["pending", "uncertain", "confirmed"].includes(action.state.phase) || mediaBusy} onClick={replaceDraft}>Замінити чернетку актуальними даними</button><p className="form-note">Ця дія прибере незбережені правки та завантажить поточну версію. Звичайне фонове оновлення ваші поля не змінює.</p></div></>}
  </SellerFrame>;
}

export function StoreSettingsForm({ store, scope, action, resetToken, disabled }: { store: StoreSettingsDTO; scope: string; action: ProductAction; resetToken: number; disabled: boolean }) {
  const [draft, setDraft] = useRetainedEditor(`${scope}:${store.id}:draft`, storeSettingsDraft(store)); const [error, setError] = useState<string | null>(null); const handledReset = useRef(resetToken);
  useEffect(() => { if (handledReset.current !== resetToken) { handledReset.current = resetToken; setDraft(storeSettingsDraft(store)); setError(null); } }, [resetToken, store, setDraft]);
  const patch = <K extends keyof typeof draft>(key: K, value: (typeof draft)[K]) => { setDraft(previous => ({ ...previous, [key]: value })); setError(null); };
  return <form className="panel sf-fields" onSubmit={event => { event.preventDefault(); if (disabled) return; try { const body = storeSettingsInput(draft); setError(null); action.run({ path: "/seller/store/settings", method: "PATCH", body, label: "Збереження налаштувань магазину" }); } catch (failure) { setError(failure instanceof Error ? failure.message : errorMessage(failure)); } }}>
    <h2>Дані магазину</h2><p className="form-note">Версія чернетки: {draft.expectedVersion} · Поточна версія: {store.version}</p>{draft.expectedVersion !== store.version && <Notice kind="warning">Магазин уже змінився. Ваші поля збережено, але перед новим збереженням потрібно завантажити актуальну версію.</Notice>}
    <Field id="settings-store-name" label="Назва магазину" required maxLength={100} value={draft.name} disabled={disabled} onChange={event => patch("name", event.target.value)} />
    <Field id="settings-store-slug" label="Адреса магазину" required minLength={3} maxLength={80} value={draft.slug} disabled={disabled} onChange={event => patch("slug", event.target.value)} hint="3–80 латинських літер, цифр і дефісів. Зміна адреси змінить публічне посилання магазину." />
    <p><Link className="text-link" to={`/store/${encodeURIComponent(store.slug)}`}>Відкрити поточну вітрину</Link></p>
    <label>Короткий опис<textarea rows={3} maxLength={240} required value={draft.shortDescription} disabled={disabled} onChange={event => patch("shortDescription", event.target.value)} /></label>
    <label>Про магазин<textarea rows={7} maxLength={10000} value={draft.description ?? ""} disabled={disabled} onChange={event => patch("description", event.target.value)} /></label>
    <PublicCategorySelector value={draft.primaryCategoryId} disabled={disabled} onChange={value => patch("primaryCategoryId", value)} />
    <Field id="settings-low-stock" label="Поріг низького залишку" inputMode="numeric" required value={draft.lowStockThreshold} disabled={disabled} onChange={event => patch("lowStockThreshold", event.target.value)} hint="Ціле число від 0. Використовується для визначення товарів і варіантів із низьким залишком." />
    <h2>Логотип магазину</h2><StoreMediaField scope={`${scope}:logo`} value={draft.logoMediaId ? { mediaId: draft.logoMediaId, altText: draft.name || "Логотип магазину" } : null} onChange={image => patch("logoMediaId", image?.mediaId ?? null)} disabled={disabled} editableAlt={false} />
    <p className="form-note">Окремий логотип і тексти, задані в конструкторі вітрини, налаштовуються <Link className="text-link" to="/seller/store/design">у конструкторі</Link>.</p>
    {error && <Notice kind="error">{error}</Notice>}<button className="button button-primary" type="submit" disabled={disabled}>Зберегти налаштування</button>
  </form>;
}
