import { z } from "zod";
export { uuidInput, keyInput, noBody, noQuery } from "../cart/validation.js";

const expectedVersion = z.number().int().min(0).max(2147483647);
export const versionInput = z.object({ expectedVersion }).strict();
export const shipInput = z.object({ expectedVersion, carrier: z.string().trim().min(1).max(80),
  trackingNumber: z.string().trim().min(1).max(120) }).strict();
export const receiptInput = z.object({ expectedVersion, acknowledged: z.literal(true) }).strict();
const positiveQuery = z.string().regex(/^[1-9][0-9]*$/).transform(Number).pipe(z.number().int().max(2147483647));
const paging = { page: positiveQuery.default(1), pageSize: positiveQuery.pipe(z.number().max(100)).default(20) };
const boundedOffset = (input: { page: number; pageSize: number }) => (input.page - 1) * input.pageSize <= 2147483647;
export const sellerOrdersInput = z.object({ ...paging,
  status: z.enum(["PAID", "CONFIRMED", "PROCESSING", "SHIPPED", "COMPLETED", "CANCELLED", "DISPUTED", "REFUNDED"]).optional(),
}).strict().refine(boundedOffset);
export const attentionInput = z.object(paging).strict().refine(boundedOffset);
export type SellerOrdersInput = z.infer<typeof sellerOrdersInput>;
export type AttentionInput = z.infer<typeof attentionInput>;
