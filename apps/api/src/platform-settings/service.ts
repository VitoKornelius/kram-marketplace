import type { PlatformSettingKey, PlatformSettingMutationReceipt, UpdatePlatformSettingInput } from "@marketplace/shared";
import { db } from "../db.js";
import { ApiError } from "../errors.js";
import { canAdvance, dbNow, lockIds, type OperationContext } from "../checkout/locks.js";
import { runIdempotentOperation } from "../common/idempotency.js";
import { adminIdentity } from "../admin-users/context.js";
import { settingDescriptor, settingSelection } from "./reads.js";
import { valueInputs } from "./validation.js";
import { MAINTENANCE_LOCK_ID, MAINTENANCE_LOCK_NAMESPACE } from "./maintenance.js";

// Fixed namespace and key IDs: every writer uses the same absent/existing-key lock.
const advisoryIds: Record<PlatformSettingKey, number> = { commissionRateBps: 1, shippedAttentionDays: 2, marketplaceName: 3, supportEmail: 4, chatImageMaxBytes: 5, maintenanceMode: MAINTENANCE_LOCK_ID };
export async function updatePlatformSetting(context: OperationContext, key: PlatformSettingKey, input: UpdatePlatformSettingInput) {
  await adminIdentity(db, context);
  return runIdempotentOperation({ actorUserId: context.actorId, key: context.key, requestId: context.requestId,
    scope: "admin.settings.update", payload: { key, ...input }, execute: async tx => {
      await lockIds(tx, "User", [context.actorId], "NO KEY UPDATE");
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${MAINTENANCE_LOCK_NAMESPACE}::integer, ${advisoryIds[key]}::integer)`;
      await tx.$queryRaw`SELECT "id" FROM "PlatformSetting" WHERE "key" = ${key} FOR UPDATE`;
      await adminIdentity(tx, context);
      const value = valueInputs[key].parse(input.value);
      const current = await tx.platformSetting.findUnique({ where: { key }, select: settingSelection });
      if ((current?.version ?? null) !== input.expectedVersion) throw new ApiError(409, "VERSION_CONFLICT", "Налаштування вже змінено. Оновіть сторінку.");
      const now = await dbNow(tx);
      if (current && current.value === value) {
        const data: PlatformSettingMutationReceipt = { setting: settingDescriptor(key, current), changed: false, occurredAt: now.toISOString() };
        return { status: 200, body: { data } };
      }
      if (current) canAdvance(current.version);
      const row = current
        ? await tx.platformSetting.update({ where: { id: current.id }, data: { value, version: current.version + 1, updatedByAdminId: context.actorId }, select: settingSelection })
        : await tx.platformSetting.create({ data: { key, value, version: 1, updatedByAdminId: context.actorId }, select: settingSelection });
      const before = settingDescriptor(key, current), after = settingDescriptor(key, row);
      await tx.adminAuditLog.create({ data: { adminId: context.actorId, action: "PLATFORM_SETTING_UPDATED", entityType: "PLATFORM_SETTING",
        entityId: row.id, reason: input.reason, requestId: context.requestId, createdAt: now,
        metadata: { schemaVersion: 1, key, before: { value: before.value, version: before.version, invalid: before.invalid },
          after: { value: after.value, version: after.version, invalid: false } } } });
      const data: PlatformSettingMutationReceipt = { setting: after, changed: true, occurredAt: now.toISOString() };
      return { status: 200, body: { data } };
    } });
}
