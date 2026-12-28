import { z } from "zod";
export { uuidInput, keyInput, noBody, noQuery } from "../cart/validation.js";
import { uuidInput } from "../cart/validation.js";
export const expectedVersion = z.number().int().min(0).max(2147483647);
const text = z.string().trim().min(1).max(2000);
export const returnReason = z.enum(["WRONG_ITEM", "DAMAGED", "NOT_AS_DESCRIBED", "MISSING_ITEMS", "OTHER"]);
export const returnDescription = z.object({ reason: returnReason, comment: text.optional() }).strict()
  .refine(input => input.reason !== "OTHER" || !!input.comment);
export const requestInput = z.object({ expectedVersion, reason: returnReason, comment: text.optional() }).strict()
  .refine(input => input.reason !== "OTHER" || !!input.comment);
export const decideInput = z.object({ expectedVersion, decisionReason: text }).strict();
export const cancelInput = z.object({ expectedVersion, reason: text }).strict();
export const shipInput = z.object({ expectedVersion, returnCarrier: z.string().trim().min(1).max(80),
  returnTrackingNumber: z.string().trim().min(1).max(120) }).strict();
export const receiveInput = z.object({ expectedVersion, restockDecision: z.enum(["RESTOCK", "DO_NOT_RESTOCK"]), reason: text }).strict();
const evidenceIds = z.array(uuidInput).max(100).refine(ids => new Set(ids).size === ids.length);
export const adminReceiveInput = z.object({ expectedVersion, expectedDisputeVersion: expectedVersion,
  restockDecision: z.literal("DO_NOT_RESTOCK"), reason: text, evidenceIds: evidenceIds.refine(ids => ids.length >= 1), evidenceReviewed: z.literal(true) }).strict();
export const denyInput = z.object({ expectedVersion, expectedDisputeVersion: expectedVersion,
  finding: z.enum(["NOT_RECEIVED", "RECEIPT_NOT_PROVEN", "INVALID_TRACKING"]), reason: text, evidenceIds, evidenceReviewed: z.literal(true) }).strict();
const positive = z.string().regex(/^[1-9][0-9]*$/).transform(Number).pipe(z.number().int().max(2147483647));
export const listInput = z.object({ page: positive.default(1), pageSize: positive.pipe(z.number().max(100)).default(20),
  status: z.enum(["REQUESTED", "APPROVED", "REJECTED", "CANCELLED", "RETURN_SHIPPED", "RETURN_RECEIVED", "REFUNDED"]).optional() }).strict()
  .refine(input => (input.page - 1) * input.pageSize <= 2147483647);
export type ReturnListInput = z.infer<typeof listInput>;
