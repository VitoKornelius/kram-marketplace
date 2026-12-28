import { useState } from "react";
import type { PlatformSettingDescriptor, PlatformSettingKey, PlatformSettingsRead } from "@marketplace/shared";
import { Notice } from "../components";
import { usePlatformInfo } from "../platform-info";
import { AdminAccess, AdminFailure, AdminPage, ReadState, Snapshot, date } from "./common";
import { adminStore, useAdminRead, useAdminReconcile } from "./hooks";
import { adminLocked, settingValue, validReason } from "./state";

const labels: Record<PlatformSettingKey, string> = { maintenanceMode: "Пауза нових покупок", commissionRateBps: "Комісія платформи", shippedAttentionDays: "Увага до відправлень", marketplaceName: "Назва маркетплейсу", supportEmail: "Контакт підтримки", chatImageMaxBytes: "Розмір зображення чату" };
const descriptions: Record<PlatformSettingKey, string> = {
  maintenanceMode: "Призупиняє зміни кошика, нове оформлення та оплату, включно з уже створеними неоплаченими оформленнями. Їхній строк оплати не подовжується. Каталог, вхід, адміністрування, повідомлення та виконання вже оплачених замовлень, спори й повернення залишаються доступними.",
  chatImageMaxBytes: "Ціле число 1024–5242880 байтів. Типово 5 МіБ; застосовується до нових завантажень і прикріплення фото. Уже надіслані зображення не видаляються.",
  commissionRateBps: "Ціле число 0–10000 bps; 100 bps = 1%. Діє лише для нових знімків оформлення. Уже створене оформлення, включно з очікуванням оплати, зберігає погоджену ставку. Після зміни стару пропозицію оформлення потрібно оновити.",
  shippedAttentionDays: "Ціле число 1–90 днів; типовий поріг за відсутності запису — 14. Негайно змінює чергу чинних SHIPPED після понад N × 24 години. Не завершує замовлення, не повертає і не розблоковує кошти.",
  marketplaceName: "Назва в заголовку сайту й назвах сторінок, 1–80 символів. За відсутності запису — «Крам». Не змінює назви, адреси чи історію магазинів.",
  supportEmail: "Публічна email-адреса підтримки, до 254 символів. За відсутності запису контакт не показується. Це не адреса доставки системних листів і не конфігурація SMTP.",
};
export function AdminSettingsPage() { return <AdminAccess><Settings /></AdminAccess>; }
function Settings() {
  const resource = useAdminRead<PlatformSettingsRead>("/admin/settings"); const platform = usePlatformInfo(); const [success, setSuccess] = useState<string | null>(null);
  const [completed, setCompleted] = useState<Partial<Record<PlatformSettingKey, number>>>({});
  const state = useAdminReconcile(resource, "/admin/settings", receipt => {
    if (!("setting" in receipt)) return;
    // A no-op has no new server version, but its submitted form must still reset.
    // Reset only that setting; other drafts survive the shared list refresh.
    setCompleted(previous => ({ ...previous, [receipt.setting.key]: (previous[receipt.setting.key] ?? 0) + 1 }));
    setSuccess(receipt.changed ? `Налаштування «${labels[receipt.setting.key]}» збережено. Показано актуальні дані.` : "Значення не змінилося. Нової версії та запису аудиту не створено; актуальний стан перевірено.");
    if (["marketplaceName", "supportEmail", "maintenanceMode"].includes(receipt.setting.key)) void platform.refresh();
  });
  return <AdminPage title="Налаштування платформи" intro="Кожна зміна має причину й очікувану версію. Наявні фінансові знімки не перераховуються.">{success && <Notice kind="success">{success}</Notice>}<ReadState resource={resource}>{resource.data && <><Snapshot asOf={resource.data.asOf} />{resource.data.items.map(setting => <SettingForm key={`${setting.key}:${setting.version}:${completed[setting.key] ?? 0}`} setting={setting} disabled={resource.status !== "ready" || adminLocked(state)} />)}</>}</ReadState></AdminPage>;
}
function SettingForm({ setting, disabled }: { setting: PlatformSettingDescriptor; disabled: boolean }) {
  const [value, setValue] = useState(setting.value === null ? "" : String(setting.value)); const [reason, setReason] = useState(""); const [confirmed, setConfirmed] = useState(false); const [error, setError] = useState<unknown>(null);
  const numeric = setting.key === "commissionRateBps" || setting.key === "shippedAttentionDays" || setting.key === "chatImageMaxBytes";
  return <form className="panel admin-form" onSubmit={event => { event.preventDefault(); if (disabled) return; try { if (!validReason(reason) || !confirmed) throw new Error("Вкажіть причину (1–2000 символів) та підтвердьте зміну."); const next = settingValue(setting.key, value); setError(null); void adminStore.run({ action: "UPDATE_SETTING", targetId: setting.key, body: { value: next, expectedVersion: setting.version, reason: reason.trim() } }); } catch (failure) { setError(failure); } }}>
    <h2>{labels[setting.key]}</h2><p>{descriptions[setting.key]}</p><p className="admin-muted">Ключ: {setting.key}. {setting.version === null ? "Запис відсутній — буде створено." : `Версія ${setting.version}.`} Оновлено: {date(setting.updatedAt)}{setting.updatedBy ? ` · ${setting.updatedBy.name}` : ""}</p>
    {setting.invalid ? <Notice kind="error">{setting.key === "maintenanceMode" ? "Збережене значення некоректне. Нові покупки призупинено до виправлення." : "Збережене значення некоректне й не застосовується."} Введіть правильне значення для виправлення версії {setting.version}.</Notice> : !setting.configured && <Notice kind={setting.key === "commissionRateBps" ? "warning" : "info"}>{setting.key === "commissionRateBps" ? "Комісію не налаштовано. Нове оформлення недоступне до встановлення ставки." : setting.value === null ? "Значення не налаштовано." : `Використовується типове значення: ${setting.key === "maintenanceMode" ? "нові покупки дозволено" : setting.value}.`}</Notice>}
    <label>Нове значення{setting.key === "maintenanceMode" ? <select required disabled={disabled} value={value} onChange={event => setValue(event.target.value)}><option value="" disabled>Оберіть стан</option><option value="false">Нові покупки дозволено</option><option value="true">Нові покупки призупинено</option></select> : <input type={setting.key === "supportEmail" ? "email" : "text"} inputMode={numeric ? "numeric" : undefined} required disabled={disabled} value={value} onChange={event => setValue(event.target.value)} />}</label><label>Причина зміни<textarea required rows={3} disabled={disabled} value={reason} onChange={event => setReason(event.target.value)} /></label><small>{[...reason.trim()].length} / 2000 символів</small><label className="admin-checkbox"><input type="checkbox" disabled={disabled} checked={confirmed} onChange={event => setConfirmed(event.target.checked)} />Підтверджую {setting.version === null ? "створення налаштування" : `зміну версії ${setting.version}`} та його вплив, описаний вище.</label>{!!error && <AdminFailure error={error} />}<button type="submit" className="button button-primary" disabled={disabled || !confirmed || !validReason(reason)}>{setting.invalid ? "Виправити значення" : "Зберегти налаштування"}</button>
  </form>;
}
