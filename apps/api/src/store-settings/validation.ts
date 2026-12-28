import { z } from "zod";
import { uuidInput } from "../cart/validation.js";
import { patchStoreInput } from "../stores/validation.js";

// Preserve the onboarding text/slug contract without its draft-only state machine.
export const storeSettingsInput = z.object({ ...patchStoreInput.shape,
  lowStockThreshold: z.number().int().min(0).max(2147483647).optional(),
  logoMediaId: uuidInput.nullable().optional(),
}).strict().refine(value => Object.keys(value).some(key => key !== "expectedVersion"), "Передайте поля, які потрібно змінити.");
