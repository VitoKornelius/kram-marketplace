import { z } from "zod";
import { sanitizeDescription } from "./rich-text.js";

export const uuidInput = z.string().uuid().transform(value => value.toLowerCase());
export const keyInput = z.string().min(1).max(128).refine(value => value.trim().length > 0);
const name = z.string().trim().min(1).max(200);
const slug = z.string().trim().toLowerCase().min(1).max(120).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
const description = z.string().max(50000).transform(sanitizeDescription).refine(value => value.length <= 50000);
const sku = z.string().trim().toUpperCase().min(1).max(100);
export const moneyInput = z.string().regex(/^(?:0|[1-9]\d*)$/).max(19)
  .refine(value => /^(?:0|[1-9]\d*)$/.test(value) && value.length <= 19 && BigInt(value) <= 9223372036854775807n);
const stock = z.number().int().min(0).max(2147483647);
const expectedVersion = z.number().int().min(1).max(2147483647);
const attributes = z.array(z.object({ attributeId: uuidInput, value: z.unknown() }).strict()).max(256);
const fields = { categoryId: uuidInput, name, slug, description, priceMinor: moneyInput,
  salePriceMinor: moneyInput.nullable(), sku, attributes };
export const createInput = z.union([
  z.object({ ...fields, mode: z.literal("SIMPLE").optional(), initialStockQuantity: stock }).strict(),
  z.object({ categoryId: uuidInput, name, slug, description, priceMinor: moneyInput,
    salePriceMinor: moneyInput.nullable(), attributes, mode: z.literal("VARIANTS") }).strict(),
])
  .refine(value => value.salePriceMinor === null || !moneyInput.safeParse(value.priceMinor).success
    || !moneyInput.safeParse(value.salePriceMinor).success || BigInt(value.salePriceMinor) < BigInt(value.priceMinor),
    { message: "Акційна ціна має бути нижчою за звичайну.", path: ["salePriceMinor"] });
export const patchInput = z.object(fields).partial().extend({ expectedVersion }).strict()
  .refine(value => Object.keys(value).some(key => key !== "expectedVersion"), { message: "Передайте зміни товару." });
export const actionInput = z.object({ expectedVersion }).strict();
export const moderationInput = actionInput.extend({ reason: z.string().trim().min(3).max(1000) }).strict();
export const adjustmentInput = z.object({ productId: uuidInput.optional(), variantId: uuidInput.optional(), expectedVersion,
  quantityDelta: z.number().int().min(-2147483647).max(2147483647).refine(value => value !== 0),
  reason: z.string().trim().min(3).max(1000) }).strict()
  .refine(value => Number(value.productId !== undefined) + Number(value.variantId !== undefined) === 1,
    { message: "Передайте рівно одну ціль залишку: productId або variantId." });
const altText = z.string().trim().max(300).nullable();
export const attachInput = z.object({ uploadId: uuidInput, altText: altText.optional(), expectedVersion }).strict();
export const orderInput = z.object({ imageIds: z.array(uuidInput).max(10), primaryImageId: uuidInput.nullable(), expectedVersion }).strict();
export const imagePatchInput = z.object({ altText, expectedVersion }).strict();
export const paginationInput = z.object({
  page: z.string().regex(/^[1-9]\d*$/).transform(Number).pipe(z.number().int().max(100000)).default(1),
  pageSize: z.string().regex(/^[1-9]\d*$/).transform(Number).pipe(z.number().int().max(100)).default(20),
}).strict();
export const listInput = paginationInput.extend({ search: z.string().trim().max(200).optional(),
  status: z.enum(["DRAFT", "ACTIVE", "ARCHIVED", "BLOCKED"]).optional() }).strict();
export const adminListInput = listInput.extend({ storeId: uuidInput.optional() }).strict();
const optionText = z.string().trim().min(1).max(100);
export const optionsInput = z.object({ expectedVersion, replaceAttributeIds: z.array(uuidInput).max(3).optional(),
  options: z.array(z.object({ id: uuidInput.optional(), name: optionText, categoryAttributeId: uuidInput.nullable(),
    values: z.array(z.object({ id: uuidInput.optional(), label: optionText, value: optionText,
      categoryAttributeOptionId: uuidInput.nullable() }).strict()).min(1).max(50) }).strict()).max(3),
}).strict();
export const variantCreateInput = z.object({ expectedVersion, optionValueIds: z.array(uuidInput).min(1).max(3), sku,
  priceOverrideMinor: moneyInput.nullable(), salePriceOverrideMinor: moneyInput.nullable(), initialStockQuantity: stock }).strict();
export const variantPatchInput = z.object({ expectedVersion, sku: sku.optional(), priceOverrideMinor: moneyInput.nullable().optional(),
  salePriceOverrideMinor: moneyInput.nullable().optional() }).strict()
  .refine(value => Object.keys(value).some(key => key !== "expectedVersion"), { message: "Передайте зміни варіанта." });
export const modeInput = z.object({ expectedVersion, mode: z.enum(["SIMPLE", "VARIANTS"]), sku: sku.optional() }).strict()
  .refine(value => value.mode === "SIMPLE" ? value.sku !== undefined : value.sku === undefined,
    { message: "SKU потрібен тільки для переходу до простого товару." });
export const selectionInput = z.object({ optionValueIds: z.string().min(1).transform(value => value.split(","))
  .pipe(z.array(uuidInput).min(1).max(3)) }).strict();
export const inventoryHistoryInput = paginationInput.extend({ variantId: uuidInput.optional() }).strict();
export const inventoryListInput = paginationInput.extend({ search: z.string().trim().max(200).optional(),
  stockState: z.enum(["ALL", "LOW", "OUT"]).default("ALL"),
  includeInactive: z.enum(["true", "false"]).transform(value => value === "true").default(false) }).strict();
export type OptionsInput = z.infer<typeof optionsInput>;
export type VariantCreateInput = z.infer<typeof variantCreateInput>;
export type VariantPatchInput = z.infer<typeof variantPatchInput>;
export type ModeInput = z.infer<typeof modeInput>;
export type InventoryHistoryInput = z.infer<typeof inventoryHistoryInput>;
export type InventoryListInput = z.infer<typeof inventoryListInput>;
export type CreateInput = z.infer<typeof createInput>;
export type PatchInput = z.infer<typeof patchInput>;
export type ActionInput = z.infer<typeof actionInput>;
export type ModerationInput = z.infer<typeof moderationInput>;
export type AdjustmentInput = z.infer<typeof adjustmentInput>;
export type AttachInput = z.infer<typeof attachInput>;
export type OrderInput = z.infer<typeof orderInput>;
export type ImagePatchInput = z.infer<typeof imagePatchInput>;
export type ListInput = z.infer<typeof adminListInput>;
export type PaginationInput = z.infer<typeof paginationInput>;
