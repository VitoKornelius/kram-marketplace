import { z } from "zod";

export const uuidInput = z.string().uuid().transform(value => value.toLowerCase());
export const keyInput = z.string().refine(value => value.trim().length > 0 && [...value].length <= 128);
const quantity = z.number().int().min(1).max(2147483647);
const expectedVersion = z.number().int().min(1).max(2147483647);
export const noQuery = z.object({}).strict();
export const noBody = z.undefined();
export const addInput = z.object({ productId: uuidInput, variantId: uuidInput.nullable(), quantity }).strict();
export const quantityInput = z.object({ expectedVersion, quantity }).strict();
export const removeInput = z.object({ expectedVersion }).strict();
export const selectionInput = z.object({ expectedVersion,
  cartItemIds: z.array(uuidInput).min(1).max(200)
    .refine(ids => new Set(ids).size === ids.length, "Кожен рядок має бути вказаний лише один раз.")
    .transform(ids => [...ids].sort()),
  isSelected: z.boolean(),
}).strict();
