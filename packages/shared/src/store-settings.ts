export type StoreSettingsDTO = {
  id: string; name: string; slug: string; shortDescription: string; description: string | null;
  primaryCategoryId: string | null; lowStockThreshold: number; logoMediaId: string | null; logoUrl: string | null;
  status: "ACTIVE"; version: number; updatedAt: string;
};
export type StoreSettingsRead = { store: StoreSettingsDTO };
export type PatchStoreSettingsInput = {
  expectedVersion: number;
  name?: string; slug?: string; shortDescription?: string; description?: string | null;
  primaryCategoryId?: string | null; lowStockThreshold?: number; logoMediaId?: string | null;
};
export type StoreSettingsReceipt = { store: StoreSettingsDTO; changed: boolean; occurredAt: string };
