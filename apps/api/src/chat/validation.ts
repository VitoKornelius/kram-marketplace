import { z } from "zod";
export const uuid = z.uuid().transform(value => value.toLowerCase());
export const empty = z.object({}).strict();
export const keyInput = z.string().trim().min(1).max(128);
export const startInput = z.object({ storeId: uuid.optional(), storeOrderId: uuid.optional() }).strict().refine(v => !!v.storeId || !!v.storeOrderId);
export const sendInput = z.object({ text: z.string().trim().min(1).max(4000).refine(v => !v.includes("\0")).nullable(), productId: uuid.nullable(), storeOrderId: uuid.nullable(), uploadIds: z.array(uuid).max(5) }).strict()
  .refine(v => !!v.text || v.uploadIds.length > 0).refine(v => new Set(v.uploadIds).size === v.uploadIds.length);
export const readInput = z.object({ lastReadMessageId: uuid }).strict();
export const adminInput = z.object({ reportId: uuid.optional(), disputeId: uuid.optional() }).strict().refine(v => !!v.reportId !== !!v.disputeId);
const integer = (max: number) => z.string().regex(/^[1-9][0-9]*$/).transform(Number).pipe(z.number().int().max(max));
export const listInput = z.object({ scope: z.enum(["BUYER", "STORE"]), page: integer(100000).default(1), pageSize: integer(100).default(20), search: z.string().trim().max(100).default("") }).strict();
export const pageInput = z.object({ before: z.string().min(1).max(512).optional(), after: z.string().min(1).max(512).optional(), limit: integer(100).default(50) }).strict().refine(v => !(v.before && v.after));
// Parse the original URL so duplicate and prototype-looking keys cannot disappear in Express's parser.
export function query(url: string): Record<string, string> {
  const result: Record<string, string> = Object.create(null);
  try { decodeURIComponent(url.split("?", 2)[1] ?? ""); }
  catch { throw new z.ZodError([{ code: "custom", path: [], message: "Некоректне кодування запиту." }]); }
  for (const [key, value] of new URL(url, "http://chat.invalid").searchParams) {
    if (Object.hasOwn(result, key) || ["__proto__", "constructor", "prototype"].includes(key)) throw new z.ZodError([{ code: "custom", path: [], message: "Некоректні параметри запиту." }]);
    result[key] = value;
  }
  return result;
}
