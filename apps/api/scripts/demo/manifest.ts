export const DEMO_VERSION = "kram-demo-v1-block22";
export const DEMO_DATABASE = "marketplace_demo";
export const DEMO_ROLE = "marketplace_demo_runtime";
export const DEMO_OWNER = "marketplace_demo_owner";
export const DEMO_PROJECT = "marketplace-demo";
export const DEMO_UPLOAD_DIR = "/app/data/uploads";
export const DEMO_STATE_DIR = "/app/data/demo-state";

/** Independently specified business controls, not computed from seed writes. */
export const EXPECTED = {
  users: 11, stores: 4, products: 80, simpleProducts: 64, variantProducts: 16, variants: 48,
  initialStock: 2088, finalStock: 2080,
  checkouts: 9, payments: 9, storeOrders: 12, successfulPayments: 7, allocations: 10,
  grossMinor: "100000", refundedMinor: "20000", netMinor: "80000",
  heldAllocations: 3, disputedAllocations: 1, releasedAllocations: 4, refundedAllocations: 2,
  earnedFeeMinor: "2000", releasedSellerMinor: "38000",
  saleMovements: 10, restockMovements: 2,
  storeViews: 24, productViews: 48, cartAdds: 12, checkoutStarts: 12,
} as const;

export const STORE_SEEDS = [
  { key: "svitlo", name: "Світло і дім", slug: "demo-svitlo", template: "CLASSIC", color: "#b76839" },
  { key: "forma", name: "Форма щодня", slug: "demo-forma", template: "MODERN", color: "#426f76" },
  { key: "papir", name: "Папір і сенс", slug: "demo-papir", template: "CLASSIC", color: "#81759a" },
  { key: "obriy", name: "Обрій речей", slug: "demo-obriy", template: "MODERN", color: "#64825d" },
] as const;
