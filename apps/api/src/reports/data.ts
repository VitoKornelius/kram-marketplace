import type { OwnReport, ReportReceipt, ReportReason, ReportResolutionAction, ReportStatus, ReportTargetType } from "@marketplace/shared";
import { Prisma } from "../generated/prisma/client.js";
import type { Tx } from "../checkout/locks.js";
import { targetColumn, targetDTO, type TargetReference } from "./targets.js";

export type ReportRow = { id: string; publicNumber: string; reporterUserId: string; targetType: ReportTargetType;
  productId: string | null; storeId: string | null; productReviewId: string | null; storeReviewId: string | null; reviewReplyId: string | null; messageId: string | null;
  reason: ReportReason; description: string; status: ReportStatus; version: number; assignedAdminId: string | null;
  resolutionAction: ReportResolutionAction | null; resolutionReason: string | null; resolvedAt: Date | null; createdAt: Date; updatedAt: Date };
export const targetId = (row: ReportRow): string => row[targetColumn[row.targetType]]!;
export const supportedTargets = Prisma.sql`'PRODUCT', 'STORE', 'PRODUCT_REVIEW', 'STORE_REVIEW', 'REVIEW_REPLY', 'MESSAGE'`;
export async function loadReport(tx: Pick<Tx, "$queryRaw">, id: string, lock = false) {
  return (await tx.$queryRaw<ReportRow[]>(Prisma.sql`SELECT * FROM "ModerationReport" WHERE "id" = ${id}::uuid
    AND "targetType"::text IN (${supportedTargets}) ${lock ? Prisma.sql`FOR UPDATE` : Prisma.empty}`))[0];
}
export function reportReceipt(row: ReportRow): ReportReceipt {
  return { id: row.id, publicNumber: row.publicNumber, status: row.status, version: row.version, createdAt: row.createdAt.toISOString() };
}
export function ownReport(row: ReportRow, ref: TargetReference | null, admin = false): OwnReport {
  return { ...reportReceipt(row), target: targetDTO(row.targetType, targetId(row), ref, admin, row.id), reason: row.reason,
    description: row.description, resolutionAction: row.resolutionAction, resolutionReason: row.resolutionReason, resolvedAt: row.resolvedAt?.toISOString() ?? null };
}
