import type { AdminAuditEntry, AdminAuditPage } from "@marketplace/shared";
import { Prisma } from "../generated/prisma/client.js";
import { ApiError } from "../errors.js";
import { dbNow, type IdentityContext } from "../checkout/locks.js";
import { adminSnapshot } from "../admin-users/context.js";
import { userName } from "../admin-users/reads.js";
import { projectAuditChange } from "./projection.js";
import type { AuditListInput } from "./validation.js";
const selection = { id: true, action: true, entityType: true, entityId: true, reason: true, requestId: true, createdAt: true, metadata: true,
  admin: { select: { id: true, firstName: true, lastName: true, displayName: true } } } satisfies Prisma.AdminAuditLogSelect;
type Row = Prisma.AdminAuditLogGetPayload<{ select: typeof selection }>;
function dto(row: Row): AdminAuditEntry {
  return { id: row.id, author: { id: row.admin.id, name: userName(row.admin) }, action: row.action, entityType: row.entityType,
    entityId: row.entityId, reason: row.reason, requestId: row.requestId, createdAt: row.createdAt.toISOString(),
    change: projectAuditChange(row.action, row.entityType, row.metadata) };
}
export function getAdminAuditLog(context: IdentityContext, input: AuditListInput): Promise<AdminAuditPage> {
  return adminSnapshot(context, async tx => {
    const where: Prisma.AdminAuditLogWhereInput = { ...(input.adminId ? { adminId: input.adminId } : {}), ...(input.action ? { action: input.action } : {}),
      ...(input.entityType ? { entityType: input.entityType } : {}), ...(input.entityId ? { entityId: input.entityId } : {}),
      ...(input.requestId ? { requestId: input.requestId } : {}), ...(input.from && input.to ? { createdAt: { gte: new Date(input.from), lt: new Date(input.to) } } : {}) };
    const asOf = await dbNow(tx);
    const rows = await tx.adminAuditLog.findMany({ where, select: selection, orderBy: [{ createdAt: "desc" }, { id: "desc" }], skip: (input.page - 1) * input.pageSize, take: input.pageSize });
    return { items: rows.map(dto), page: input.page, pageSize: input.pageSize, total: await tx.adminAuditLog.count({ where }), asOf: asOf.toISOString() };
  });
}
export function getAdminAuditEntry(context: IdentityContext, id: string): Promise<AdminAuditEntry> {
  return adminSnapshot(context, async tx => {
    const row = await tx.adminAuditLog.findUnique({ where: { id }, select: selection });
    if (!row) throw new ApiError(404, "RESOURCE_NOT_FOUND", "Запис аудиту не знайдено.");
    return dto(row);
  });
}
