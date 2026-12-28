import type { AdminAuditChange, SafeAuditValue } from "@marketplace/shared";
import { uuidInput } from "../cart/validation.js";
import { settingKeyInput, valueInputs } from "../platform-settings/validation.js";

type ObjectValue = Record<string, unknown>;
function object(value: unknown): ObjectValue | null { return value !== null && typeof value === "object" && !Array.isArray(value) ? value as ObjectValue : null; }
const unavailable = (): AdminAuditChange => ({ available: false, before: null, after: null, references: {} });
const statuses = new Set(["ACTIVE", "BLOCKED", "DRAFT", "PENDING_REVIEW", "REJECTED", "ARCHIVED", "PUBLISHED", "HIDDEN", "USER_DELETED", "INACTIVE",
  "OPEN", "UNDER_REVIEW", "RESOLVED", "PAID", "CONFIRMED", "PROCESSING", "SHIPPED", "COMPLETED", "CANCELLED", "REFUNDED", "DISPUTED", "HELD", "RELEASED",
  "REQUESTED", "APPROVED", "RETURN_SHIPPED", "RETURN_RECEIVED"]);
const resolutions = new Set(["NO_ACTION", "PRODUCT_BLOCKED", "STORE_BLOCKED", "REVIEW_HIDDEN", "REVIEW_REPLY_HIDDEN", "MESSAGE_VIOLATION_RECORDED"]);
const validVersion = (value: unknown) => typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 2147483647;
function scalarState(value: unknown): Record<string, SafeAuditValue> | null {
  const source = object(value); if (!source) return null;
  const result: Record<string, SafeAuditValue> = {};
  for (const field of ["status", "publicationStatus"]) if (typeof source[field] === "string" && statuses.has(source[field])) result[field] = source[field];
  if (validVersion(source.version)) result.version = source.version as number;
  if (typeof source.isActive === "boolean") result.isActive = source.isActive;
  if (source.resolutionAction === null || (typeof source.resolutionAction === "string" && resolutions.has(source.resolutionAction))) result.resolutionAction = source.resolutionAction;
  if (source.assignedAdminId === null || uuidInput.safeParse(source.assignedAdminId).success) result.assignedAdminId = source.assignedAdminId as string | null;
  return Object.keys(result).length ? result : null;
}
function references(source: ObjectValue, fields: string[]) {
  const result: Record<string, string> = {};
  for (const key of fields) { const parsed = uuidInput.safeParse(source[key]); if (parsed.success) result[key] = parsed.data; }
  return result;
}
const nestedActions: Record<string, string> = {
  USER_BLOCKED: "USER", USER_UNBLOCKED: "USER", STORE_APPROVE: "STORE", STORE_REJECT: "STORE", STORE_BLOCK: "STORE", STORE_UNBLOCK: "STORE",
  PRODUCT_BLOCK: "PRODUCT", PRODUCT_UNBLOCK: "PRODUCT", PRODUCT_REVIEW_HIDE: "PRODUCT_REVIEW", PRODUCT_REVIEW_RESTORE: "PRODUCT_REVIEW",
  STORE_REVIEW_HIDE: "STORE_REVIEW", STORE_REVIEW_RESTORE: "STORE_REVIEW", REVIEW_REPLY_HIDE: "REVIEW_REPLY", REVIEW_REPLY_RESTORE: "REVIEW_REPLY",
  REPORT_TAKEN: "MODERATION_REPORT", REPORT_REJECTED: "MODERATION_REPORT", REPORT_RESOLVED: "MODERATION_REPORT",
  ...Object.fromEntries(["CREATE", "UPDATE", "ACTIVATE", "DEACTIVATE", "DELETE"].flatMap(action => [
    [`CATEGORY_${action}`, "CATEGORY"], [`ATTRIBUTE_${action}`, "CATEGORY_ATTRIBUTE"], [`ATTRIBUTE_OPTION_${action}`, "CATEGORY_ATTRIBUTE_OPTION"],
  ])),
};
const flatActions: Record<string, string> = { ORDER_CANCEL: "STORE_ORDER", DISPUTE_TAKE: "DISPUTE", DISPUTE_RESOLVE: "DISPUTE",
  RETURN_RECEIVE_AND_REFUND: "RETURN_REQUEST", RETURN_DENY_RECEIPT_AND_RELEASE: "RETURN_REQUEST" };
/** Fail closed on unknown action/schema. No generic recursive sanitizer or raw JSON fallback. */
export function projectAuditChange(action: string, entityType: string, metadata: unknown): AdminAuditChange {
  const source = object(metadata);
  if (!source || (source.schemaVersion !== undefined && source.schemaVersion !== 1)) return unavailable();
  if (action === "PLATFORM_SETTING_UPDATED" && entityType === "PLATFORM_SETTING" && source.schemaVersion === 1) {
    const key = settingKeyInput.safeParse(source.key), before = object(source.before), after = object(source.after);
    if (!key.success || !before || !after || !validVersion(after.version) || (before.version !== null && !validVersion(before.version))) return unavailable();
    const next = valueInputs[key.data].safeParse(after.value), previous = before.value === null ? null : valueInputs[key.data].safeParse(before.value);
    if (!next.success || (previous && !previous.success)) return unavailable();
    return { available: true, before: { key: key.data, value: previous?.success ? previous.data : null, version: before.version as number | null,
      invalid: before.invalid === true }, after: { key: key.data, value: next.data, version: after.version as number, invalid: false }, references: {} };
  }
  if (Object.hasOwn(nestedActions, action) && nestedActions[action] === entityType) {
    if ((action.startsWith("USER_") || action.startsWith("REPORT_") || action.includes("REVIEW")) && source.schemaVersion !== 1) return unavailable();
    const before = scalarState(source.before), after = scalarState(source.after);
    if (["USER", "STORE", "PRODUCT", "PRODUCT_REVIEW", "STORE_REVIEW", "REVIEW_REPLY", "MODERATION_REPORT"].includes(entityType)) {
      const statusField = entityType === "PRODUCT" ? "publicationStatus" : "status";
      if (!before || !after || !validVersion(before.version) || !validVersion(after.version)
        || typeof before[statusField] !== "string" || typeof after[statusField] !== "string") return unavailable();
    }
    if (!before && !after) return unavailable();
    return { available: true, before, after, references: references(source, ["transitionId", "categoryId", "attributeId", "parentId", "storeId", "productId", "targetId", "targetAuditId"]) };
  }
  if (Object.hasOwn(flatActions, action) && flatActions[action] === entityType) {
    const before: Record<string, SafeAuditValue> = {}, after: Record<string, SafeAuditValue> = {};
    for (const [prefix, result] of [["previous", before], ["next", after]] as const) {
      for (const field of ["Version", "OrderVersion", "DisputeVersion", "ReturnVersion", "AllocationVersion"])
        if (validVersion(source[`${prefix}${field}`])) result[field[0]!.toLowerCase() + field.slice(1)] = source[`${prefix}${field}`] as number;
      for (const field of ["Status", "OrderStatus", "AllocationStatus"]) {
        const value = source[`${prefix}${field}`]; if (typeof value === "string" && statuses.has(value)) result[field[0]!.toLowerCase() + field.slice(1)] = value;
      }
      const decision = source[`${prefix}Decision`]; if (decision === null || decision === "BUYER" || decision === "STORE") result.decision = decision;
    }
    if (typeof source.returnRequired === "boolean") after.returnRequired = source.returnRequired;
    if (!Object.keys(before).length && !Object.keys(after).length) return unavailable();
    return { available: true, before: Object.keys(before).length ? before : null, after: Object.keys(after).length ? after : null,
      references: references(source, ["storeOrderId", "disputeId", "returnId", "returnEventId", "orderHistoryId", "paymentAllocationId", "cancellationId"]) };
  }
  return unavailable();
}
