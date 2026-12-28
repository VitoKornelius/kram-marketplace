import type { PatchStoreSettingsInput, StoreSettingsDTO } from "@marketplace/shared";
import { validateStore } from "./store-client";

export type StoreSettingsDraft = Pick<StoreSettingsDTO, "name" | "slug" | "shortDescription" | "description" | "primaryCategoryId" | "logoMediaId"> & { lowStockThreshold: string; expectedVersion: number };
export const storeSettingsDraft = (store: StoreSettingsDTO): StoreSettingsDraft => ({ name: store.name, slug: store.slug, shortDescription: store.shortDescription, description: store.description, primaryCategoryId: store.primaryCategoryId, logoMediaId: store.logoMediaId, lowStockThreshold: String(store.lowStockThreshold), expectedVersion: store.version });
export function storeSettingsInput(draft: StoreSettingsDraft): PatchStoreSettingsInput {
  if (!/^(?:0|[1-9]\d*)$/.test(draft.lowStockThreshold) || !Number.isSafeInteger(Number(draft.lowStockThreshold)) || Number(draft.lowStockThreshold) > 2147483647) throw new Error("Поріг залишку має бути цілим числом від 0 до 2 147 483 647.");
  const input = validateStore({ name: draft.name, slug: draft.slug, shortDescription: draft.shortDescription, description: draft.description, primaryCategoryId: draft.primaryCategoryId });
  return { ...input, lowStockThreshold: Number(draft.lowStockThreshold), logoMediaId: draft.logoMediaId, expectedVersion: draft.expectedVersion };
}
