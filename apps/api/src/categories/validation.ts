import { z } from "zod";

export const uuidInput = z.string().uuid().transform(value => value.toLowerCase());
const name = z.string().trim().min(1).max(120);
const slug = z.string().trim().toLowerCase().min(1).max(80)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "Використовуйте латинські літери, цифри й одиночні дефіси.");
const order = z.number().int().min(0).max(2_147_483_647);
const expectedVersion = z.number().int().positive().max(2_147_483_647);
const reason = z.string().trim().min(1).max(2000);
const versioned = { expectedVersion, reason };
export const actionInput = z.object(versioned).strict();
export const idempotencyKeyInput = z.string().min(1).max(128).refine(value => value.trim().length > 0,
  "Ключ повтору не може бути порожнім.");
export const emptyQueryInput = z.object({}).strict();

const categoryFields = { name, slug, parentId: uuidInput.nullable(), sortOrder: order };
export const createCategoryInput = z.object({ ...categoryFields, reason,
  parentId: categoryFields.parentId.default(null), sortOrder: order.default(0) }).strict();
export const patchCategoryInput = z.object(categoryFields).partial().extend(versioned).strict()
  .refine(value => Object.keys(value).some(key => key !== "expectedVersion" && key !== "reason"), "Передайте поля, які потрібно змінити.");

const attributeFields = {
  name,
  type: z.enum(["TEXT", "NUMBER", "BOOLEAN", "SELECT", "MULTISELECT"]),
  required: z.boolean(), filterable: z.boolean(), comparable: z.boolean(), variantable: z.boolean(),
  unit: z.string().trim().min(1).max(40).nullable(), displayOrder: order,
};
export const createAttributeInput = z.object({ ...attributeFields, ...versioned, slug,
  required: attributeFields.required.default(false), filterable: attributeFields.filterable.default(false),
  comparable: attributeFields.comparable.default(false), variantable: attributeFields.variantable.default(false),
  unit: attributeFields.unit.default(null), displayOrder: order.default(0),
}).strict().superRefine((value, ctx) => {
  if (value.variantable && value.type !== "SELECT" && value.type !== "MULTISELECT") {
    ctx.addIssue({ code: "custom", path: ["variantable"], message: "Варіанти доступні лише для характеристик зі списком значень." });
  }
});
export const patchAttributeInput = z.object(attributeFields).partial().extend(versioned).strict()
  .refine(value => Object.keys(value).some(key => key !== "expectedVersion" && key !== "reason"), "Передайте поля, які потрібно змінити.");
export const createOptionInput = z.object({ ...versioned, label: name, value: name, sortOrder: order.default(0) }).strict();
export const patchOptionInput = z.object({ label: name, sortOrder: order }).partial().extend(versioned).strict()
  .refine(value => Object.keys(value).some(key => key !== "expectedVersion" && key !== "reason"), "Передайте поля, які потрібно змінити.");

export type ActionInput = z.infer<typeof actionInput>;
export type CreateCategoryInput = z.infer<typeof createCategoryInput>;
export type PatchCategoryInput = z.infer<typeof patchCategoryInput>;
export type CreateAttributeInput = z.infer<typeof createAttributeInput>;
export type PatchAttributeInput = z.infer<typeof patchAttributeInput>;
export type CreateOptionInput = z.infer<typeof createOptionInput>;
export type PatchOptionInput = z.infer<typeof patchOptionInput>;
export type StatusAction = "activate" | "deactivate";
