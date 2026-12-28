import type { AdminUserModerationInput, AdminUserMutationReceipt } from "@marketplace/shared";
import { db } from "../db.js";
import { ApiError } from "../errors.js";
import { runIdempotentOperation } from "../common/idempotency.js";
import { canAdvance, dbNow, lockIds, type OperationContext } from "../checkout/locks.js";
import { adminIdentity } from "./context.js";

export async function moderateUser(context: OperationContext, userId: string, action: "BLOCK" | "UNBLOCK", input: AdminUserModerationInput) {
  await adminIdentity(db, context);
  return runIdempotentOperation({ actorUserId: context.actorId, key: context.key, requestId: context.requestId,
    scope: `admin.users.${action.toLowerCase()}`, payload: { userId, ...input }, execute: async tx => {
      // Same sorted NO KEY UPDATE User locks as checkout capture serialize commerce with blocking.
      await lockIds(tx, "User", [context.actorId, userId], "NO KEY UPDATE");
      await adminIdentity(tx, context);
      const target = await tx.user.findUnique({ where: { id: userId }, select: { id: true, role: true, status: true, moderationVersion: true } });
      if (!target) throw new ApiError(404, "RESOURCE_NOT_FOUND", "Користувача не знайдено.");
      if (userId === context.actorId || target.role === "ADMIN") throw new ApiError(403, "FORBIDDEN", "Модерація адміністратора недоступна.");
      if (target.moderationVersion !== input.expectedVersion) throw new ApiError(409, "VERSION_CONFLICT", "Користувача вже змінено. Оновіть сторінку.");
      const status = action === "BLOCK" ? "BLOCKED" : "ACTIVE";
      if (target.status === status) throw new ApiError(409, "STATUS_CONFLICT", "Користувач уже має цей стан.");
      canAdvance(target.moderationVersion);
      const now = await dbNow(tx), version = target.moderationVersion + 1, event = action === "BLOCK" ? "USER_BLOCKED" : "USER_UNBLOCKED";
      await tx.user.update({ where: { id: userId }, data: { status, moderationVersion: version,
        blockedAt: action === "BLOCK" ? now : null, blockedReason: action === "BLOCK" ? input.reason : null,
        blockedByAdminId: action === "BLOCK" ? context.actorId : null } });
      await tx.adminAuditLog.create({ data: { adminId: context.actorId, action: event, entityType: "USER", entityId: userId,
        reason: input.reason, requestId: context.requestId, createdAt: now,
        metadata: { schemaVersion: 1, before: { status: target.status, version: target.moderationVersion }, after: { status, version } } } });
      await tx.notification.create({ data: { recipientUserId: userId, type: event, context: "SYSTEM", entityType: "USER", entityId: userId,
        title: action === "BLOCK" ? "Обліковий запис заблоковано" : "Обліковий запис розблоковано", body: input.reason,
        actionUrl: "/account", metadata: { schemaVersion: 1, status, version }, deduplicationKey: `${event}:${userId}:${version}`, createdAt: now } });
      const data: AdminUserMutationReceipt = { id: userId, status, version, action, changed: true, occurredAt: now.toISOString() };
      return { status: 200, body: { data } };
    } });
}
