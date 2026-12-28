import { z } from "zod";
import { uuidInput } from "../cart/validation.js";
import { paging } from "../admin-users/validation.js";
const exactToken = z.string().min(1).max(100).regex(/^[A-Z][A-Z0-9_]*$/);
const utcInstant = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/)
  .refine(value => Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === (value.includes(".") ? value : value.replace("Z", ".000Z")));
export const listInput = z.object({ ...paging, adminId: uuidInput.optional(), action: exactToken.optional(), entityType: exactToken.optional(),
  entityId: uuidInput.optional(), requestId: uuidInput.optional(), from: utcInstant.optional(), to: utcInstant.optional() }).strict()
  .refine(value => (value.from === undefined) === (value.to === undefined), "Вкажіть обидві межі часу.")
  .refine(value => !value.from || !value.to || Date.parse(value.from) <= Date.parse(value.to), "Початок має передувати кінцю.");
export type AuditListInput = z.infer<typeof listInput>;
