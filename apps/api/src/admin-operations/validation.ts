import { z } from "zod";
import { uuidInput } from "../cart/validation.js";
export { uuidInput, noBody, noQuery } from "../cart/validation.js";

const digits = z.string().regex(/^[1-9][0-9]*$/);
const page = digits.transform(Number).pipe(z.number().int().max(100000)).default(1);
const pageSize = digits.transform(Number).pipe(z.number().int().max(100)).default(20);
const paymentNumber = digits.max(19).refine(value => /^[1-9][0-9]{0,18}$/.test(value) && BigInt(value) <= 9223372036854775807n);
export const paymentsInput = z.object({ page, pageSize,
  status: z.enum(["PENDING", "PROCESSING", "PAID", "PARTIALLY_REFUNDED", "REFUNDED", "FAILED", "CANCELLED"]).optional(),
  publicNumber: paymentNumber.optional(),
}).strict();
export const orderIndexInput = z.object({ page, pageSize,
  publicNumber: z.string().max(64).regex(/^[1-9][0-9]*-[1-9][0-9]*$/).optional(),
  status: z.enum(["PAID", "CONFIRMED", "PROCESSING", "SHIPPED", "COMPLETED", "CANCELLED", "DISPUTED", "REFUNDED"]).optional(),
  storeId: uuidInput.optional(), buyerId: uuidInput.optional(),
  blockedSeller: z.enum(["true", "false"]).transform(value => value === "true").optional(),
}).strict().refine(value => value.blockedSeller !== true || !value.status
  || ["PAID", "CONFIRMED", "PROCESSING", "SHIPPED", "DISPUTED"].includes(value.status),
  { message: "Черга заблокованих продавців містить лише незавершені зобов’язання." });
export type PaymentsInput = z.infer<typeof paymentsInput>;
export type OrderIndexInput = z.infer<typeof orderIndexInput>;
