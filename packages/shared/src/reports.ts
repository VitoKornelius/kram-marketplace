export const REPORT_TARGET_TYPES = ["PRODUCT", "STORE", "PRODUCT_REVIEW", "STORE_REVIEW", "REVIEW_REPLY", "MESSAGE"] as const;
export type ReportTargetType = (typeof REPORT_TARGET_TYPES)[number];
export const REPORT_STATUSES = ["OPEN", "UNDER_REVIEW", "RESOLVED", "REJECTED"] as const;
export type ReportStatus = (typeof REPORT_STATUSES)[number];
export const REPORT_REASONS = ["FRAUD", "PROHIBITED_ITEM", "WRONG_CATEGORY", "MISLEADING_DESCRIPTION", "ABUSIVE_CONTENT",
  "SPAM", "PERSONAL_DATA", "IRRELEVANT_CONTENT", "POLICY_VIOLATION", "OTHER"] as const;
export type ReportReason = (typeof REPORT_REASONS)[number];
export const REPORT_REASONS_BY_TARGET: Record<ReportTargetType, readonly ReportReason[]> = {
  PRODUCT: ["FRAUD", "PROHIBITED_ITEM", "WRONG_CATEGORY", "MISLEADING_DESCRIPTION", "POLICY_VIOLATION", "OTHER"],
  STORE: ["FRAUD", "ABUSIVE_CONTENT", "SPAM", "PERSONAL_DATA", "POLICY_VIOLATION", "OTHER"],
  PRODUCT_REVIEW: ["ABUSIVE_CONTENT", "SPAM", "PERSONAL_DATA", "IRRELEVANT_CONTENT", "POLICY_VIOLATION", "OTHER"],
  STORE_REVIEW: ["ABUSIVE_CONTENT", "SPAM", "PERSONAL_DATA", "IRRELEVANT_CONTENT", "POLICY_VIOLATION", "OTHER"],
  REVIEW_REPLY: ["ABUSIVE_CONTENT", "SPAM", "PERSONAL_DATA", "IRRELEVANT_CONTENT", "POLICY_VIOLATION", "OTHER"],
  MESSAGE: ["ABUSIVE_CONTENT", "SPAM", "PERSONAL_DATA", "POLICY_VIOLATION", "OTHER"],
};
export type ReportResolutionAction = "NO_ACTION" | "PRODUCT_BLOCKED" | "STORE_BLOCKED" | "REVIEW_HIDDEN" | "REVIEW_REPLY_HIDDEN" | "MESSAGE_VIOLATION_RECORDED";
export type CreateReportInput = { targetType: ReportTargetType; targetId: string; reason: ReportReason; description: string };
export type ReportActionInput = { expectedVersion: number; reason: string };
export type ResolveReportInput = ReportActionInput & { expectedTargetVersion: number };
export type ReportAlreadyOpenDetails = { reportId: string };
export type ReportReceipt = { id: string; publicNumber: string; status: ReportStatus; version: number; createdAt: string };
export type ReportTarget = { type: ReportTargetType; id: string; label: string; available: boolean; url: string | null };
export type OwnReport = ReportReceipt & { target: ReportTarget; reason: ReportReason; description: string;
  resolutionAction: ReportResolutionAction | null; resolutionReason: string | null; resolvedAt: string | null };
export type ReportList<T> = { items: T[]; page: number; pageSize: number; total: number; asOf: string };
export type ReportAdminAction = "TAKE" | "REJECT" | "RESOLVE";
export type AdminReport = OwnReport & { reporter: { id: string; name: string }; assignedAdminId: string | null;
  targetState: { status: string; version: number } | null; actions: ReportAdminAction[] };
export type AdminReportDetail = AdminReport & { moderationHistory: { id: string; action: string; reason: string;
  adminId: string; createdAt: string }[] };
export type ReportMutationReceipt = ReportReceipt & { action: ReportAdminAction; resolutionAction: ReportResolutionAction | null;
  targetVersion: number | null; occurredAt: string };
