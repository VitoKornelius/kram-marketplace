import { z } from "zod";
export { uuidInput, keyInput } from "../cart/validation.js";
export const empty = z.object({}).strict();
const filter = z.enum(["ALL", "BUYER", "SELLER", "SYSTEM"]);
const positive = (max: number) => z.string().regex(/^[1-9][0-9]*$/).transform(Number).pipe(z.number().int().max(max));
export const adminListInput = z.object({ page: positive(100000).default(1), pageSize: positive(100).default(20),
  unreadOnly: z.enum(["false", "true"]).transform(value => value === "true").default(false) }).strict();
export const listInput = adminListInput.extend({ context: filter.default("ALL") }).strict();
export const readAllInput = z.object({ context: filter }).strict();
export const preferencesInput = z.object({ expectedVersion: z.number().int().min(0).max(2147483647),
  emailOrderUpdates: z.boolean(), emailDisputeReturnUpdates: z.boolean(), emailStoreModeration: z.boolean(),
  emailReviewUpdates: z.boolean(), emailLowStock: z.boolean(), marketingEmail: z.boolean() }).strict();

// Inspect the original URL: Express may discard dangerous or duplicate keys.
export function query(url: string): Record<string, string> {
  const result: Record<string, string> = Object.create(null);
  const raw = url.split("?", 2)[1];
  const invalid = () => new z.ZodError([{ code: "custom", path: [], message: "Некоректні параметри запиту." }]);
  if (raw === undefined) return result;
  if (!raw || raw.split("&").some(part => !part || !part.includes("="))) throw invalid();
  try { decodeURIComponent(raw); } catch { throw invalid(); }
  for (const [key, value] of new URLSearchParams(raw)) {
    if (Object.hasOwn(result, key) || ["__proto__", "constructor", "prototype"].includes(key)) throw invalid();
    result[key] = value;
  }
  return result;
}
