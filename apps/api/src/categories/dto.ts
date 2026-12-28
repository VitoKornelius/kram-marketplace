import type { Prisma } from "../generated/prisma/client.js";

export const categoryInclude = { _count: { select: {
  children: true, attributes: true, products: true, stores: true, comparisonLists: true,
} } } satisfies Prisma.CategoryInclude;
export const optionInclude = { _count: { select: { productSelections: true, productOptionValues: true } } } satisfies Prisma.CategoryAttributeOptionInclude;
export const optionOrder = [{ sortOrder: "asc" }, { label: "asc" }, { id: "asc" }] satisfies Prisma.CategoryAttributeOptionOrderByWithRelationInput[];
export const attributeInclude = {
  _count: { select: { productValues: true, productOptions: true } },
  options: { include: optionInclude, orderBy: optionOrder },
} satisfies Prisma.CategoryAttributeInclude;
export const attributeOrder = [{ displayOrder: "asc" }, { name: "asc" }, { id: "asc" }] satisfies Prisma.CategoryAttributeOrderByWithRelationInput[];
export type CategoryWithUsage = Prisma.CategoryGetPayload<{ include: typeof categoryInclude }>;
export type AttributeWithUsage = Prisma.CategoryAttributeGetPayload<{ include: typeof attributeInclude }>;
export type OptionWithUsage = Prisma.CategoryAttributeOptionGetPayload<{ include: typeof optionInclude }>;

export function publicCategoryDTO(row: CategoryWithUsage) {
  return { id: row.id, parentId: row.parentId, name: row.name, slug: row.slug, path: row.path,
    sortOrder: row.sortOrder, isLeaf: row._count.children === 0 };
}
export function adminCategoryDTO(row: CategoryWithUsage) {
  return { ...publicCategoryDTO(row), status: row.status, version: row.version,
    createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString(),
    usage: { children: row._count.children, attributes: row._count.attributes, products: row._count.products,
      stores: row._count.stores, comparisons: row._count.comparisonLists } };
}
export function publicOptionDTO(row: OptionWithUsage) {
  return { id: row.id, attributeId: row.attributeId, label: row.label, value: row.value, sortOrder: row.sortOrder };
}
export function adminOptionDTO(row: OptionWithUsage) {
  return { ...publicOptionDTO(row), isActive: row.isActive, createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(), usage: { productSelections: row._count.productSelections,
      productOptionValues: row._count.productOptionValues } };
}
function attributeFields(row: AttributeWithUsage) {
  return { id: row.id, categoryId: row.categoryId, name: row.name, slug: row.slug, type: row.type,
    required: row.required, filterable: row.filterable, comparable: row.comparable, variantable: row.variantable,
    unit: row.unit, displayOrder: row.displayOrder };
}
export function publicAttributeDTO(row: AttributeWithUsage) {
  return { ...attributeFields(row), options: row.options.filter(option => option.isActive).map(publicOptionDTO) };
}
export function adminAttributeDTO(row: AttributeWithUsage) {
  return { ...attributeFields(row), status: row.status, firstUsedAt: row.firstUsedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString(),
    usage: { productValues: row._count.productValues, productOptions: row._count.productOptions },
    options: row.options.map(adminOptionDTO) };
}

export type PublicCategoryNode = ReturnType<typeof publicCategoryDTO> & { children: PublicCategoryNode[] };
export type AdminCategoryNode = ReturnType<typeof adminCategoryDTO> & { children: AdminCategoryNode[] };
export function categoryTree(rows: CategoryWithUsage[], admin: false): PublicCategoryNode[];
export function categoryTree(rows: CategoryWithUsage[], admin: true): AdminCategoryNode[];
export function categoryTree(rows: CategoryWithUsage[], admin: boolean): (PublicCategoryNode | AdminCategoryNode)[] {
  const children = new Map<string | null, CategoryWithUsage[]>();
  for (const row of rows) {
    const siblings = children.get(row.parentId) ?? [];
    siblings.push(row);
    children.set(row.parentId, siblings);
  }
  const visit = (parentId: string | null): (PublicCategoryNode | AdminCategoryNode)[] =>
    (children.get(parentId) ?? []).filter(row => admin || row.status === "ACTIVE")
      .sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name, "uk") || a.id.localeCompare(b.id))
      .map(row => ({ ...(admin ? adminCategoryDTO(row) : publicCategoryDTO(row)), children: visit(row.id) }));
  return visit(null);
}
