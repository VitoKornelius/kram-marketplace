import type { NotificationFilterContext, NotificationReadAllReceipt, NotificationReadReceipt, UpdateNotificationPreferencesInput } from "@marketplace/shared";
import { db } from "../db.js";
import { ApiError } from "../errors.js";
import { canAdvance, dbNow, lockIds, type IdentityContext, type OperationContext, type Tx } from "../checkout/locks.js";
import { runIdempotentOperation } from "../common/idempotency.js";
import { notificationIdentity, notificationScope, preferenceSelection, preferencesDTO } from "./reads.js";

async function lockIdentity(tx: Tx, context: IdentityContext, admin: boolean) {
  // User lock serializes preference creation and moderation; session lock prevents
  // revocation from committing between the late check and this command's commit.
  await lockIds(tx, "User", [context.actorId], "NO KEY UPDATE");
  await tx.$queryRaw`SELECT "id" FROM "AuthSession" WHERE "id" = ${context.sessionId}::uuid AND "userId" = ${context.actorId}::uuid FOR SHARE`;
  await notificationIdentity(tx, context, admin);
}
async function operation(context: OperationContext, scope: string, payload: unknown, admin: boolean,
  execute: (tx: Tx) => Promise<{ status: number; body: unknown }>) {
  await notificationIdentity(db, context, admin);
  const result = await runIdempotentOperation({ actorUserId: context.actorId, key: context.key, requestId: context.requestId,
    scope, payload, execute: async tx => { await lockIdentity(tx, context, admin); return execute(tx); } });
  // Cached receipts bypass execute; never expose them to a revoked session or a
  // demoted/blocked administrator that changed while the idempotency claim waited.
  await notificationIdentity(db, context, admin);
  return result;
}
export function markNotificationRead(context: IdentityContext, id: string, admin = false): Promise<NotificationReadReceipt> {
  return db.$transaction(async tx => {
    await lockIdentity(tx, context, admin);
    const where = { ...notificationScope(context, admin), id };
    const row = await tx.notification.findFirst({ where, select: { id: true, readAt: true } });
    if (!row) throw new ApiError(404, "RESOURCE_NOT_FOUND", "Сповіщення не знайдено.");
    if (row.readAt) return { id, readAt: row.readAt.toISOString() };
    const now = await dbNow(tx);
    await tx.notification.updateMany({ where: { ...where, readAt: null }, data: { readAt: now } });
    const updated = await tx.notification.findFirstOrThrow({ where, select: { readAt: true } });
    return { id, readAt: updated.readAt!.toISOString() };
  }, { maxWait: 2000, timeout: 10000 });
}
export function markAllNotificationsRead(context: OperationContext, filter: NotificationFilterContext, admin = false) {
  return operation(context, admin ? "notifications.admin.read-all" : "notifications.read-all", admin ? {} : { context: filter }, admin, async tx => {
    const now = await dbNow(tx);
    // One UPDATE statement defines the snapshot. No page limit and no subsequent
    // pass: concurrent uncommitted/new notifications remain unread.
    const result = await tx.notification.updateMany({ where: { ...notificationScope(context, admin, filter), readAt: null }, data: { readAt: now } });
    const data: NotificationReadAllReceipt = { markedCount: result.count, readAt: now.toISOString(), context: admin ? "ADMIN" : filter };
    return { status: 200, body: { data } };
  });
}
export function updateNotificationPreferences(context: OperationContext, input: UpdateNotificationPreferencesInput) {
  return operation(context, "notifications.preferences.update", input, false, async tx => {
    const row = await tx.notificationPreference.findUnique({ where: { userId: context.actorId }, select: preferenceSelection });
    if ((row?.version ?? 0) !== input.expectedVersion)
      throw new ApiError(409, "VERSION_CONFLICT", "Налаштування вже змінено. Оновіть сторінку.");
    const { expectedVersion: _expectedVersion, ...flags } = input;
    if (row && (Object.keys(flags) as (keyof typeof flags)[]).every(key => row[key] === flags[key]))
      return { status: 200, body: { data: preferencesDTO(row) } };
    if (row) canAdvance(row.version);
    const changed = row
      ? await tx.notificationPreference.update({ where: { userId: context.actorId }, data: { ...flags, version: row.version + 1 }, select: preferenceSelection })
      : await tx.notificationPreference.create({ data: { userId: context.actorId, ...flags, version: 1 }, select: preferenceSelection });
    return { status: 200, body: { data: preferencesDTO(changed) } };
  });
}
