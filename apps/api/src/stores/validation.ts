import { z } from "zod";

const reservedSlugs = new Set([
  "admin", "api", "auth", "seller", "catalog", "search", "login", "register",
  "profile", "cart", "checkout", "orders", "store", "stores",
]);

export const storeIdInput = z.string().uuid().transform(value => value.toLowerCase());
export const slugInput = z.string().trim().toLowerCase().min(3).max(80)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "Використовуйте латинські літери, цифри й одиночні дефіси.")
  .refine(value => !reservedSlugs.has(value), "Ця адреса зарезервована. Оберіть іншу.");
const editableFields = {
  name: z.string().trim().min(1).max(100),
  slug: slugInput,
  shortDescription: z.string().trim().min(1).max(240),
  description: z.string().trim().max(10_000).nullable(),
  primaryCategoryId: storeIdInput.nullable(),
};
const expectedVersion = z.number().int().positive().max(2_147_483_647);

export const createStoreInput = z.object({
  ...editableFields,
  description: editableFields.description.default(null),
  primaryCategoryId: editableFields.primaryCategoryId.default(null),
}).strict();

export const patchStoreInput = z.object(editableFields).partial().extend({ expectedVersion }).strict()
  .refine(value => Object.keys(value).some(key => key !== "expectedVersion"), "Передайте поля, які потрібно змінити.");
export const submitStoreInput = z.object({ expectedVersion }).strict();
export const moderateStoreInput = z.object({
  expectedVersion,
  reason: z.string().trim().min(1).max(2000),
}).strict();
export const idempotencyKeyInput = z.string().min(1).max(128)
  .refine(value => value.trim().length > 0, "Ключ повтору не може бути порожнім.");

const queryInteger = z.string().regex(/^[1-9][0-9]*$/).transform(Number).pipe(z.number().int().max(2_147_483_647));
export const storeListInput = z.object({
  page: queryInteger.default(1),
  pageSize: queryInteger.pipe(z.number().max(100)).default(20),
  status: z.enum(["DRAFT", "PENDING_REVIEW", "ACTIVE", "REJECTED", "BLOCKED"]).optional(),
  search: z.string().trim().max(100).optional(),
}).strict().refine(value => (value.page - 1) * value.pageSize <= 2_147_483_647, "Номер сторінки завеликий.");

export type CreateStoreInput = z.infer<typeof createStoreInput>;
export type PatchStoreInput = z.infer<typeof patchStoreInput>;
export type SubmitStoreInput = z.infer<typeof submitStoreInput>;
export type ModerateStoreInput = z.infer<typeof moderateStoreInput>;
export type StoreListInput = z.infer<typeof storeListInput>;
export type ModerationAction = "approve" | "reject" | "block" | "unblock";
