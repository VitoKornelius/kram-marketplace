import { z } from "zod";
export { uuidInput, noQuery } from "../cart/validation.js";
import { uuidInput } from "../cart/validation.js";
export const plainText = (min: number, max: number) => z.string()
  .refine(value => !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u.test(value))
  .transform(value => value.trim()).refine(value => [...value].length >= min && [...value].length <= max);
export const reasonInput = plainText(1, 2000);
export const versionInput = z.number().int().min(0).max(2147483647);
export const pageNumber = z.string().regex(/^[1-9][0-9]*$/).transform(Number).pipe(z.number().int().max(100000));
export const paging = { page: pageNumber.default(1), pageSize: pageNumber.pipe(z.number().max(100)).default(20) };
export const listInput = z.object({ ...paging, search: plainText(0, 100).optional(), status: z.enum(["ACTIVE", "BLOCKED"]).optional(), userId: uuidInput.optional() }).strict();
export const moderationInput = z.object({ expectedVersion: versionInput, reason: reasonInput }).strict();
export type UserListInput = z.infer<typeof listInput>;
