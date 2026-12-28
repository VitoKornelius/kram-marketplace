/** Stable handoff between demo builders; UUIDs and timestamps are runtime values. */
export type DemoActor = { actorId: string; sessionId: string; email: string };
export type DemoProduct = {
  id: string;
  key: string;
  index: number;
  variantIds: string[];
  /** Actual purchasable target; absent for simple products. */
  defaultVariantId: string | null;
};
export type DemoStore = {
  id: string;
  slug: string;
  name: string;
  owner: DemoActor;
  products: DemoProduct[];
  template: "CLASSIC" | "MODERN";
};
export type DemoCatalog = { admin: DemoActor; buyers: DemoActor[]; stores: DemoStore[] };
export type DemoScenario = {
  key: string;
  checkoutId: string;
  storeOrderIds: string[];
  buyerId: string;
  expectedStatuses: string[];
};
export type DemoScenarioResult = { scenarios: DemoScenario[]; conversationIds: string[]; reviewIds: string[] };
