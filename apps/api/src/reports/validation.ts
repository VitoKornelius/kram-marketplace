import { z } from "zod";
import { REPORT_TARGET_TYPES, REPORT_STATUSES, REPORT_REASONS, REPORT_REASONS_BY_TARGET } from "@marketplace/shared";
import { uuidInput } from "../cart/validation.js";
export { uuidInput, keyInput, noBody, noQuery } from "../cart/validation.js";

const text = z.string().refine(value => !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u.test(value))
  .transform(value => value.trim()).refine(value => [...value].length >= 1 && [...value].length <= 2000);
const expectedVersion = z.number().int().min(0).max(2147483647);
const targetType = z.enum(REPORT_TARGET_TYPES), status = z.enum(REPORT_STATUSES), reason = z.enum(REPORT_REASONS);
export const createInput = z.object({ targetType, targetId: uuidInput, reason, description: text }).strict()
  .refine(value => REPORT_REASONS_BY_TARGET[value.targetType].includes(value.reason), { path: ["reason"], message: "Причина не відповідає типу скарги." });
export const actionInput = z.object({ expectedVersion, reason: text }).strict();
export const resolveInput = z.object({ expectedVersion, expectedTargetVersion: expectedVersion, reason: text }).strict();
const positiveQuery = z.string().regex(/^[1-9][0-9]*$/).transform(Number).pipe(z.number().int().max(100000));
const pages = { page: positiveQuery.default(1), pageSize: positiveQuery.pipe(z.number().max(100)).default(20) };
export const mineInput = z.object({ ...pages, status: status.optional(), targetType: targetType.optional() }).strict();
export const adminInput = z.object({ ...pages, status: status.optional(), targetType: targetType.optional(), reason: reason.optional(),
  reporterUserId: uuidInput.optional(), assignedAdminId: uuidInput.optional(), targetId: uuidInput.optional(),
  publicNumber: z.string().regex(/^R-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/).optional(),
}).strict().refine(value => !value.targetId || !!value.targetType, { path: ["targetType"], message: "Вкажіть тип цілі." })
  .refine(value => !value.reason || !value.targetType || REPORT_REASONS_BY_TARGET[value.targetType].includes(value.reason),
    { path: ["reason"], message: "Причина не відповідає типу скарги." });
export type ReportListInput = z.infer<typeof adminInput>;
