import { z } from "zod";
export { uuidInput, keyInput, noBody, noQuery } from "../cart/validation.js";
import { uuidInput } from "../cart/validation.js";
import { returnDescription } from "../returns/validation.js";

const expectedVersion = z.number().int().min(0).max(2147483647);
const reasonText = z.string().trim().min(1).max(2000);
export const cancelCheckoutInput = z.object({ expectedVersion }).strict();
const commentRequired = (input: { reason: string; comment?: string }) => input.reason !== "OTHER" || !!input.comment;
export const buyerCancelInput = z.object({ expectedVersion,
  reason: z.enum(["BUYER_CHANGED_MIND", "BUYER_ORDER_MISTAKE", "OTHER"]), comment: reasonText.optional(),
}).strict().refine(commentRequired);
export const sellerCancelInput = z.object({ expectedVersion,
  reason: z.enum(["SELLER_OUT_OF_STOCK", "SELLER_ITEM_DAMAGED", "SELLER_CANNOT_FULFILL", "OTHER"]), comment: reasonText.optional(),
}).strict().refine(commentRequired);
export const adminCancelInput = z.object({ expectedVersion, reason: z.literal("ADMIN_DECISION"), comment: reasonText }).strict();
export const openDisputeInput = z.object({ expectedVersion,
  reason: z.enum(["NOT_RECEIVED", "WRONG_ITEM", "DAMAGED", "NOT_AS_DESCRIBED", "MISSING_ITEMS", "OTHER"]),
  description: z.string().trim().min(1).max(5000), expectedReturnVersion: expectedVersion.optional(),
}).strict();
export const evidenceInput = z.object({ expectedVersion, description: reasonText.optional(), uploadId: uuidInput.optional(),
}).strict().refine(input => !!input.description || !!input.uploadId);
export const takeInput = z.object({ expectedVersion, reason: reasonText }).strict();
const resolveBase = { expectedVersion, decisionReason: reasonText };
export const resolveInput = z.union([
  z.object({ ...resolveBase, decision: z.enum(["BUYER", "STORE"]), returnRequired: z.literal(false) }).strict(),
  // No inserted defaults: this exact shape preserves Block12's stored payload hash.
  z.object({ ...resolveBase, decision: z.literal("BUYER"), returnRequired: z.literal(true) }).strict(),
  z.object({ ...resolveBase, decision: z.literal("BUYER"), returnRequired: z.literal(true), expectedReturnVersion: z.null(), returnRequest: returnDescription }).strict(),
  z.object({ ...resolveBase, decision: z.literal("BUYER"), returnRequired: z.literal(true), expectedReturnVersion: expectedVersion }).strict(),
]);
const positiveQuery = z.string().regex(/^[1-9][0-9]*$/).transform(Number).pipe(z.number().int().max(2147483647));
export const disputeListInput = z.object({ page: positiveQuery.default(1),
  pageSize: positiveQuery.pipe(z.number().max(100)).default(20), status: z.enum(["OPEN", "UNDER_REVIEW", "RESOLVED"]).optional(),
}).strict().refine(input => (input.page - 1) * input.pageSize <= 2147483647);
// StoreOrder uses an exact compound string; deliberately neither coerce nor trim it.
export const adminOrdersInput = z.object({ publicNumber: z.string().min(1).max(64) }).strict();
export type DisputeListInput = z.infer<typeof disputeListInput>;
