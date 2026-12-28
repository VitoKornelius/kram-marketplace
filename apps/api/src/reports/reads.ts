import type { AdminReport, AdminReportDetail, OwnReport, ReportList } from "@marketplace/shared";
import { Prisma } from "../generated/prisma/client.js";
import { db } from "../db.js";
import { dbNow, type IdentityContext, type Tx } from "../checkout/locks.js";
import { reviewIdentity } from "../reviews/locks.js";
import { loadReport, ownReport, supportedTargets, targetId, type ReportRow } from "./data.js";
import { canModerate, loadTarget, missing, targetColumn, type TargetReference } from "./targets.js";
import type { ReportListInput } from "./validation.js";

const snapshot = <T>(run: (tx: Tx) => Promise<T>) => db.$transaction(async tx => {
  await tx.$executeRaw`SET TRANSACTION READ ONLY`;
  return run(tx);
}, { isolationLevel: "RepeatableRead", maxWait: 5000, timeout: 30000 });
async function adminReport(tx: Tx, row: ReportRow, ref: TargetReference | null): Promise<AdminReport> {
  const reporter = await tx.user.findUniqueOrThrow({ where: { id: row.reporterUserId }, select: { id: true, displayName: true, firstName: true } });
  const actions: AdminReport["actions"] = [];
  if (row.status === "OPEN") actions.push("TAKE");
  if (row.status === "OPEN" || row.status === "UNDER_REVIEW") {
    actions.push("REJECT"); if (canModerate(ref)) actions.push("RESOLVE");
  }
  return { ...ownReport(row, ref, true), reporter: { id: reporter.id, name: reporter.displayName?.trim() || reporter.firstName?.trim() || "Користувач" },
    assignedAdminId: row.assignedAdminId, targetState: ref ? { status: ref.status, version: ref.version } : null, actions };
}
export function listOwnReports(context: IdentityContext, input: ReportListInput): Promise<ReportList<OwnReport>> {
  return list(context, input, false) as Promise<ReportList<OwnReport>>;
}
export function listAdminReports(context: IdentityContext, input: ReportListInput): Promise<ReportList<AdminReport>> {
  return list(context, input, true) as Promise<ReportList<AdminReport>>;
}
function list(context: IdentityContext, input: ReportListInput, admin: boolean) {
  return snapshot(async tx => {
    await reviewIdentity(tx, context, admin ? "ADMIN" : "BUYER", admin);
    const filters: Prisma.Sql[] = [Prisma.sql`"targetType"::text IN (${supportedTargets})`];
    if (!admin) filters.push(Prisma.sql`"reporterUserId" = ${context.actorId}::uuid`);
    if (input.status) filters.push(Prisma.sql`"status" = ${input.status}::"ReportStatus"`);
    if (input.targetType) filters.push(Prisma.sql`"targetType" = ${input.targetType}::"ReportTargetType"`);
    if (admin) {
      if (input.reason) filters.push(Prisma.sql`"reason" = ${input.reason}::"ReportReason"`);
      if (input.reporterUserId) filters.push(Prisma.sql`"reporterUserId" = ${input.reporterUserId}::uuid`);
      if (input.assignedAdminId) filters.push(Prisma.sql`"assignedAdminId" = ${input.assignedAdminId}::uuid`);
      if (input.publicNumber) filters.push(Prisma.sql`"publicNumber" = ${input.publicNumber}`);
      if (input.targetId && input.targetType) filters.push(Prisma.sql`${Prisma.raw(`"${targetColumn[input.targetType]}"`)} = ${input.targetId}::uuid`);
    }
    const where = Prisma.join(filters, " AND "), asOf = (await dbNow(tx)).toISOString();
    const count = (await tx.$queryRaw<{ total: bigint }[]>(Prisma.sql`SELECT count(*) AS total FROM "ModerationReport" WHERE ${where}`))[0]!.total;
    if (count > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("Report count exceeds exact integer range");
    const rows = await tx.$queryRaw<ReportRow[]>(Prisma.sql`SELECT * FROM "ModerationReport" WHERE ${where}
      ORDER BY "createdAt" DESC, "id" DESC LIMIT ${input.pageSize} OFFSET ${(input.page - 1) * input.pageSize}`);
    const items = [];
    for (const row of rows) {
      const ref = await loadTarget(tx, row.targetType, targetId(row), context.actorId);
      items.push(admin ? await adminReport(tx, row, ref) : ownReport(row, ref));
    }
    return { items, page: input.page, pageSize: input.pageSize, total: Number(count), asOf };
  });
}
export function getOwnReport(context: IdentityContext, id: string): Promise<OwnReport> {
  return snapshot(async tx => {
    await reviewIdentity(tx, context, "BUYER", false);
    const row = await loadReport(tx, id);
    if (!row || row.reporterUserId !== context.actorId) throw missing();
    return ownReport(row, await loadTarget(tx, row.targetType, targetId(row), context.actorId));
  });
}
export function getAdminReport(context: IdentityContext, id: string): Promise<AdminReportDetail> {
  return snapshot(async tx => {
    await reviewIdentity(tx, context, "ADMIN");
    const row = await loadReport(tx, id);
    if (!row) throw missing();
    const ref = await loadTarget(tx, row.targetType, targetId(row), context.actorId);
    const history = await tx.adminAuditLog.findMany({ where: { entityType: row.targetType, entityId: targetId(row) },
      select: { id: true, action: true, reason: true, adminId: true, createdAt: true },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: 50 });
    return { ...await adminReport(tx, row, ref), moderationHistory: history.map(item => ({ ...item, createdAt: item.createdAt.toISOString() })) };
  });
}
