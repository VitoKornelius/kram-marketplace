import { randomUUID } from "node:crypto";
import type { CreateReportInput, ReportActionInput, ReportAdminAction, ReportMutationReceipt, ReportResolutionAction,
  ReportTargetType, ResolveReportInput } from "@marketplace/shared";
import { Prisma } from "../generated/prisma/client.js";
import { db } from "../db.js";
import { ApiError } from "../errors.js";
import { runIdempotentOperation } from "../common/idempotency.js";
import { canAdvance, dbNow, lockIds, type OperationContext, type Tx } from "../checkout/locks.js";
import { reviewIdentity } from "../reviews/locks.js";
import { loadReport, reportReceipt, targetId, type ReportRow } from "./data.js";
import { loadTarget, lockCreationTarget, lockModerationTarget, missing, targetColumn } from "./targets.js";

const conflict = (code: string, message: string): never => { throw new ApiError(409, code, message); };
const resolution: Record<ReportTargetType, ReportResolutionAction> = { PRODUCT: "PRODUCT_BLOCKED", STORE: "STORE_BLOCKED",
  PRODUCT_REVIEW: "REVIEW_HIDDEN", STORE_REVIEW: "REVIEW_HIDDEN", REVIEW_REPLY: "REVIEW_REPLY_HIDDEN", MESSAGE: "MESSAGE_VIOLATION_RECORDED" };
function operation(context: OperationContext, action: string, payload: unknown, execute: (tx: Tx) => Promise<{ status: number; body: unknown }>) {
  return runIdempotentOperation({ actorUserId: context.actorId, key: context.key, requestId: context.requestId,
    scope: `reports.${action}`, payload, execute });
}
async function duplicate(tx: Tx, actorId: string, type: ReportTargetType, id: string) {
  const row = (await tx.$queryRaw<{ id: string }[]>(Prisma.sql`SELECT "id" FROM "ModerationReport"
    WHERE "reporterUserId" = ${actorId}::uuid AND "targetType" = ${type}::"ReportTargetType"
      AND ${Prisma.raw(`"${targetColumn[type]}"`)} = ${id}::uuid AND "status" IN ('OPEN', 'UNDER_REVIEW')`))[0];
  if (row) throw new ApiError(409, "REPORT_ALREADY_OPEN", "Ви вже маєте відкриту скаргу на цей об’єкт.", { reportId: row.id });
}
export async function createReport(context: OperationContext, input: CreateReportInput) {
  // Current auth is required even for replay. Mutable target facts belong inside execution only.
  await reviewIdentity(db, context, "BUYER");
  return operation(context, "create", input, async tx => {
    const ref = await lockCreationTarget(tx, context, input.targetType, input.targetId);
    await duplicate(tx, context.actorId, input.targetType, input.targetId);
    if ((!ref.publicVisible && !ref.sellerVisible && !ref.privateVisible) || ref.authorId === context.actorId) throw missing();
    const now = await dbNow(tx), id = randomUUID(), publicNumber = `R-${id}`;
    // Partial unique indexes remain the final arbiter. DO NOTHING keeps rejection cacheable.
    const rows = await tx.$queryRaw<ReportRow[]>(Prisma.sql`INSERT INTO "ModerationReport"
      ("id", "publicNumber", "reporterUserId", "targetType", ${Prisma.raw(`"${targetColumn[input.targetType]}"`)},
        "reason", "description", "status", "version", "createdAt", "updatedAt")
      VALUES (${id}::uuid, ${publicNumber}, ${context.actorId}::uuid, ${input.targetType}::"ReportTargetType", ${input.targetId}::uuid,
        ${input.reason}::"ReportReason", ${input.description}, 'OPEN', 0, ${now}, ${now})
      ON CONFLICT DO NOTHING RETURNING *`);
    if (!rows[0]) {
      await duplicate(tx, context.actorId, input.targetType, input.targetId);
      throw new Error("Unexpected report identity collision");
    }
    const admins = await tx.user.findMany({ where: { role: "ADMIN", status: "ACTIVE" }, select: { id: true } });
    if (admins.length) await tx.notification.createMany({ data: admins.map(admin => ({ recipientUserId: admin.id,
      type: "REPORT_CREATED", context: "ADMIN" as const, entityType: "MODERATION_REPORT" as const, entityId: id,
      title: "Нова скарга", body: `Скарга ${publicNumber} очікує розгляду.`, actionUrl: `/admin/reports/${id}`,
      metadata: { schemaVersion: 1, reportId: id, status: "OPEN", version: 0 },
      deduplicationKey: `REPORT_CREATED:${id}:${admin.id}`, createdAt: now })) });
    return { status: 201, body: { data: reportReceipt(rows[0]) } };
  });
}
function checkVersion(row: ReportRow, expectedVersion: number) {
  if (row.version !== expectedVersion) conflict("VERSION_CONFLICT", "Скаргу вже змінено. Оновіть сторінку.");
  canAdvance(row.version);
}
async function finish(tx: Tx, context: OperationContext, before: ReportRow, action: ReportAdminAction, reason: string,
  now: Date, targetAuditId: string | null = null, targetVersion: number | null = null) {
  const status = action === "TAKE" ? "UNDER_REVIEW" : action === "REJECT" ? "REJECTED" : "RESOLVED";
  const resolutionAction = action === "TAKE" ? null : action === "REJECT" ? "NO_ACTION" : resolution[before.targetType];
  const assignedAdminId = action === "TAKE" ? context.actorId : before.assignedAdminId ?? context.actorId;
  const rows = await tx.$queryRaw<ReportRow[]>`UPDATE "ModerationReport"
    SET "status" = ${status}::"ReportStatus", "version" = "version" + 1, "assignedAdminId" = ${assignedAdminId}::uuid,
      "resolutionAction" = ${resolutionAction}::"ReportResolutionAction", "resolutionReason" = ${action === "TAKE" ? null : reason},
      "resolvedAt" = ${action === "TAKE" ? null : now}, "updatedAt" = ${now} WHERE "id" = ${before.id}::uuid RETURNING *`;
  const row = rows[0]!;
  await tx.adminAuditLog.create({ data: { adminId: context.actorId, entityType: "MODERATION_REPORT", entityId: row.id,
    action: action === "TAKE" ? "REPORT_TAKEN" : action === "REJECT" ? "REPORT_REJECTED" : "REPORT_RESOLVED", reason,
    requestId: context.requestId, createdAt: now, metadata: { schemaVersion: 1, targetType: row.targetType, targetId: targetId(row), targetAuditId,
      before: { status: before.status, version: before.version, assignedAdminId: before.assignedAdminId },
      after: { status: row.status, version: row.version, assignedAdminId: row.assignedAdminId, resolutionAction } } } });
  if (action !== "TAKE") await tx.notification.create({ data: { recipientUserId: row.reporterUserId, context: "BUYER",
    type: status === "RESOLVED" ? "REPORT_RESOLVED" : "REPORT_REJECTED", entityType: "MODERATION_REPORT", entityId: row.id,
    title: "Скаргу розглянуто", body: reason, actionUrl: `/account/reports/${row.id}`,
    metadata: { schemaVersion: 1, reportId: row.id, status, version: row.version, resolutionAction },
    deduplicationKey: `REPORT_TERMINAL:${row.id}:${row.version}:${row.reporterUserId}`, createdAt: now } });
  const data: ReportMutationReceipt = { ...reportReceipt(row), action, resolutionAction, targetVersion, occurredAt: now.toISOString() };
  return { status: 200, body: { data } };
}
export async function changeReport(context: OperationContext, id: string, action: "TAKE" | "REJECT", input: ReportActionInput) {
  await reviewIdentity(db, context, "ADMIN");
  return operation(context, action.toLowerCase(), { id, ...input }, async tx => {
    const ref = await loadReport(tx, id);
    if (!ref) throw missing();
    await lockIds(tx, "User", [context.actorId, ref.reporterUserId], "NO KEY UPDATE");
    await reviewIdentity(tx, context, "ADMIN");
    const row = await loadReport(tx, id, true);
    if (!row) throw missing();
    await reviewIdentity(tx, context, "ADMIN");
    checkVersion(row, input.expectedVersion);
    if (action === "TAKE" ? row.status !== "OPEN" : !["OPEN", "UNDER_REVIEW"].includes(row.status))
      conflict("STATUS_CONFLICT", "Скарга вже не очікує цієї дії.");
    return finish(tx, context, row, action, input.reason, await dbNow(tx));
  });
}
export async function resolveReport(context: OperationContext, id: string, input: ResolveReportInput) {
  await reviewIdentity(db, context, "ADMIN");
  return operation(context, "resolve", { id, ...input }, async tx => {
    const ref = await loadReport(tx, id);
    if (!ref) throw missing();
    const target = await loadTarget(tx, ref.targetType, targetId(ref), context.actorId);
    if (!target) throw missing();
    // Include reporter plus complete target user set before any Store/Product/Review locks.
    await lockIds(tx, "User", [context.actorId, ref.reporterUserId, ...target.users], "NO KEY UPDATE");
    await reviewIdentity(tx, context, "ADMIN");
    const apply = await lockModerationTarget(tx, context, target);
    const row = await loadReport(tx, id, true);
    if (!row) throw missing();
    // The legacy Store/Product contexts have no sessionId; report context supplies this recheck.
    await reviewIdentity(tx, context, "ADMIN");
    if (row.targetType !== ref.targetType || targetId(row) !== targetId(ref)) throw new Error("Report immutable identity changed");
    checkVersion(row, input.expectedVersion);
    if (!["OPEN", "UNDER_REVIEW"].includes(row.status)) conflict("STATUS_CONFLICT", "Скарга вже завершена.");
    const current = await loadTarget(tx, row.targetType, targetId(row), context.actorId);
    if (!current) throw missing();
    if (row.targetType === "MESSAGE" && (current.storeId !== target.storeId || current.ownerId !== target.ownerId
      || current.authorId !== target.authorId || current.conversationId !== target.conversationId)) throw missing();
    if (current.version !== input.expectedTargetVersion) conflict("VERSION_CONFLICT", "Об’єкт скарги вже змінено. Оновіть сторінку.");
    canAdvance(current.version);
    const result = await apply({ expectedVersion: input.expectedTargetVersion, reason: input.reason });
    return finish(tx, context, row, "RESOLVE", input.reason, await dbNow(tx), result.auditId, result.version);
  });
}
