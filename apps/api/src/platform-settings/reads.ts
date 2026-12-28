import type { PlatformSettingDescriptor, PlatformSettingKey, PlatformSettingsRead, PublicPlatformInfo } from "@marketplace/shared";
import type { Prisma } from "../generated/prisma/client.js";
import { db } from "../db.js";
import { ApiError } from "../errors.js";
import { dbNow, type IdentityContext, type Tx } from "../checkout/locks.js";
import { adminSnapshot } from "../admin-users/context.js";
import { userName } from "../admin-users/reads.js";
import { settingKeys, valueInputs } from "./validation.js";
import { maintenanceModeValue } from "./maintenance.js";

export const settingSelection = { id: true, key: true, value: true, version: true, updatedAt: true,
  updatedByAdmin: { select: { id: true, displayName: true, firstName: true, lastName: true } } } satisfies Prisma.PlatformSettingSelect;
type SettingRow = Prisma.PlatformSettingGetPayload<{ select: typeof settingSelection }>;
const defaults = { commissionRateBps: null, shippedAttentionDays: 14, marketplaceName: "Крам", supportEmail: null, chatImageMaxBytes: 5242880, maintenanceMode: false };
const effects: Record<PlatformSettingKey, string> = {
  maintenanceMode: "Призупиняє нові зміни кошика, оформлення та підтвердження оплат. Виконання оплачених замовлень, повернення, вхід і читання залишаються доступними.",
  chatImageMaxBytes: "Максимум байтів одного зображення чату; перевіряється під час завантаження й додавання до повідомлення. Збережені вкладення залишаються доступними.",
  commissionRateBps: "Ставка лише для нових знімків оформлення; наявні замовлення зберігають погоджену комісію.",
  shippedAttentionDays: "Поріг уваги до відправлених замовлень; без автоматичного повернення коштів чи завершення.",
  marketplaceName: "Назва маркетплейсу в заголовку сайту.",
  supportEmail: "Публічна контактна адреса підтримки; не налаштування доставки пошти.",
};
export function settingDescriptor(key: PlatformSettingKey, row: SettingRow | null | undefined): PlatformSettingDescriptor {
  const parsed = row ? valueInputs[key].safeParse(row.value) : undefined;
  return { key, value: row ? (parsed?.success ? parsed.data : null) : defaults[key], version: row?.version ?? null,
    configured: parsed?.success ?? false, invalid: !!row && !parsed?.success,
    updatedAt: row?.updatedAt.toISOString() ?? null,
    updatedBy: row ? { id: row.updatedByAdmin.id, name: userName(row.updatedByAdmin) } : null, effect: effects[key] } as PlatformSettingDescriptor;
}
function invalidSetting(): never {
  throw new ApiError(503, "PLATFORM_SETTING_INVALID", "Налаштування платформи потребує виправлення адміністратором.");
}
/** Reads once inside the caller's snapshot. Never opens an independent transaction. */
export async function readShippedAttentionDays(tx: Pick<Tx, "platformSetting">): Promise<number> {
  const row = await tx.platformSetting.findUnique({ where: { key: "shippedAttentionDays" }, select: { value: true } });
  if (!row) return 14;
  const value = valueInputs.shippedAttentionDays.safeParse(row.value);
  if (!value.success) invalidSetting();
  return value.data;
}
export function getPlatformSettings(context: IdentityContext): Promise<PlatformSettingsRead> {
  return adminSnapshot(context, async tx => {
    const asOf = await dbNow(tx);
    const rows = await tx.platformSetting.findMany({ where: { key: { in: [...settingKeys] } }, select: settingSelection });
    return { items: settingKeys.map(key => settingDescriptor(key, rows.find(row => row.key === key))), asOf: asOf.toISOString() };
  });
}
export function getPublicPlatformInfo(): Promise<PublicPlatformInfo> {
  return db.$transaction(async tx => {
    await tx.$executeRaw`SET TRANSACTION READ ONLY`;
    const rows = await tx.platformSetting.findMany({ where: { key: { in: ["marketplaceName", "supportEmail", "maintenanceMode"] } }, select: { key: true, value: true } });
    const name = rows.find(row => row.key === "marketplaceName"), email = rows.find(row => row.key === "supportEmail");
    const parsedName = name ? valueInputs.marketplaceName.safeParse(name.value) : undefined;
    const parsedEmail = email ? valueInputs.supportEmail.safeParse(email.value) : undefined;
    if ((parsedName && !parsedName.success) || (parsedEmail && !parsedEmail.success)) invalidSetting();
    return { marketplaceName: parsedName?.success ? parsedName.data : "Крам", supportEmail: parsedEmail?.success ? parsedEmail.data : null,
      maintenanceMode: maintenanceModeValue(rows.find(row => row.key === "maintenanceMode")) };
  }, { isolationLevel: "RepeatableRead", maxWait: 2000, timeout: 10000 });
}
