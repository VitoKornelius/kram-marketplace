import type { Category } from "../generated/prisma/client.js";
import { ApiError } from "../errors.js";

type TreeRow = Pick<Category, "id" | "parentId" | "status">;
export const missingCategory = () => new ApiError(404, "RESOURCE_NOT_FOUND", "Категорію або елемент її схеми не знайдено.");
export function conflict(code: string, message: string): never { throw new ApiError(409, code, message); }

export function activeAncestors(row: TreeRow, rows: readonly TreeRow[]): boolean {
  const byId = new Map(rows.map(item => [item.id, item]));
  const seen = new Set<string>([row.id]);
  let parentId = row.parentId;
  while (parentId) {
    if (seen.has(parentId)) return false;
    seen.add(parentId);
    const parent = byId.get(parentId);
    if (!parent || parent.status !== "ACTIVE") return false;
    parentId = parent.parentId;
  }
  return true;
}

export function requireVisibleLeaf<T extends TreeRow>(categoryId: string, rows: readonly T[]): T {
  const row = rows.find(item => item.id === categoryId);
  if (!row || row.status !== "ACTIVE" || !activeAncestors(row, rows)) throw missingCategory();
  if (rows.some(item => item.parentId === categoryId)) conflict("CATEGORY_NOT_LEAF", "Оберіть кінцеву категорію без підкатегорій.");
  return row;
}

export function subtree<T extends TreeRow>(rootId: string, rows: readonly T[]): T[] {
  const byParent = new Map<string, T[]>();
  for (const row of rows) if (row.parentId) {
    const children = byParent.get(row.parentId) ?? [];
    children.push(row);
    byParent.set(row.parentId, children);
  }
  const root = rows.find(row => row.id === rootId);
  if (!root) throw missingCategory();
  const result = [root], visited = new Set([root.id]);
  for (let index = 0; index < result.length; index++) {
    for (const child of byParent.get(result[index]!.id) ?? []) {
      if (visited.has(child.id)) conflict("CATEGORY_CYCLE", "Категорія не може бути власним предком.");
      visited.add(child.id);
      result.push(child);
    }
  }
  return result;
}
