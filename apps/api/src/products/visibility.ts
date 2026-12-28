import { activeAncestors } from "../categories/tree.js";
import type { Category } from "../generated/prisma/client.js";

export type VisibilityCategory = Pick<Category, "id" | "parentId" | "status">;
type VisibilityProduct = { publicationStatus: string; categoryId: string;
  store: { status: string; owner: { status: string } } };

export function productVisibilityReason(product: VisibilityProduct, categories: readonly VisibilityCategory[]): string | null {
  if (product.publicationStatus !== "ACTIVE") return `PRODUCT_${product.publicationStatus}`;
  if (product.store.owner.status !== "ACTIVE") return "OWNER_BLOCKED";
  if (product.store.status !== "ACTIVE") return "STORE_NOT_ACTIVE";
  const category = categories.find(row => row.id === product.categoryId);
  if (!category || category.status !== "ACTIVE" || !activeAncestors(category, categories)) return "CATEGORY_UNAVAILABLE";
  if (categories.some(row => row.parentId === product.categoryId)) return "CATEGORY_NOT_LEAF";
  return null;
}
