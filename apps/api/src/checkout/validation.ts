import { z } from "zod";
export { uuidInput, keyInput, noBody, noQuery } from "../cart/validation.js";
import { uuidInput } from "../cart/validation.js";

const text = (max: number) => z.string().trim().min(1).max(max);
const optionalText = (max: number) => text(max).nullable().optional().transform(value => value ?? null);
export const deliveryInput = z.object({
  recipientFirstName: text(80), recipientLastName: text(80),
  recipientPhone: z.string().trim().regex(/^\+[1-9][0-9]{7,14}$/),
  recipientEmail: z.string().trim().toLowerCase().email().max(254),
  city: text(120), deliveryMethod: z.enum(["BRANCH", "COURIER"]), requestedCarrier: text(80),
  branchNumber: optionalText(120), addressLine: optionalText(500),
  postalCode: optionalText(20), deliveryNote: optionalText(1000),
}).strict().superRefine((value, ctx) => {
  const branch = value.deliveryMethod === "BRANCH";
  if (branch ? value.branchNumber === null : value.addressLine === null)
    ctx.addIssue({ code: "custom", path: [branch ? "branchNumber" : "addressLine"], message: "Вкажіть адресу доставки." });
  if (branch ? value.addressLine !== null : value.branchNumber !== null)
    ctx.addIssue({ code: "custom", path: [branch ? "addressLine" : "branchNumber"], message: "Поле не відповідає способу доставки." });
});
export const sourceCartItemIdsInput = z.array(uuidInput).min(1).max(200)
  .refine(ids => new Set(ids).size === ids.length, "Кожен рядок має бути вказаний лише один раз.")
  .transform(ids => [...ids].sort());
export const previewInput = z.object({ expectedCartVersion: z.number().int().min(1).max(2147483647), delivery: deliveryInput,
  sourceCartItemIds: sourceCartItemIdsInput.optional(),
}).strict();
export const createInput = z.object({ quoteId: uuidInput,
  quoteToken: z.string().regex(/^[A-Za-z0-9_-]{43}$/).refine(value => Buffer.from(value, "base64url").toString("base64url") === value),
}).strict();
export const attemptInput = z.object({}).strict();
export const confirmInput = z.object({ outcome: z.enum(["SUCCESS", "FAILURE"]) }).strict();
const positiveQuery = z.string().regex(/^[1-9][0-9]*$/).transform(Number).pipe(z.number().int().max(2147483647));
export const ordersInput = z.object({ page: positiveQuery.default(1), pageSize: positiveQuery.pipe(z.number().max(100)).default(20),
  status: z.enum(["PENDING_PAYMENT", "PAID", "CONFIRMED", "PROCESSING", "SHIPPED", "COMPLETED", "CANCELLED", "DISPUTED", "REFUNDED", "EXPIRED"]).optional(),
}).strict().refine(value => (value.page - 1) * value.pageSize <= 2147483647);
export type OrdersInput = z.infer<typeof ordersInput>;
