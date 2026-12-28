import type { ComparisonAttribute, ComparisonCategory, ComparisonCell, ComparisonDetail, ComparisonIndex, ComparisonItem, ComparisonMutationResult, ComparisonSummary, ComparisonVariant } from "@marketplace/shared";
import { Prisma } from "../generated/prisma/client.js";
import { db } from "../db.js";
import { ApiError } from "../errors.js";
import { identity, discover, lockUsers, lockCatalog, type IdentityContext, type Tx } from "../checkout/locks.js";
import { activeAncestors } from "../categories/tree.js";
import { productVisibilityReason } from "../products/visibility.js";
import { variantPrices } from "../products/pricing.js";
import { variantInclude, type CartVariant } from "../cart/dto.js";
import { projectCatalogInTx } from "../catalog/service.js";
import type { CatalogQuery } from "../catalog/types.js";

const readOptions = { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, maxWait: 5000, timeout: 30000 };
const writeOptions = { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, maxWait: 5000, timeout: 30000 };
const publicQuery: CatalogQuery = { q: null, categoryId: null, storeId: null, collectionId: null,
  priceFromMinor: null, priceToMinor: null, inStock: false, sale: false, productRatingMin: null,
  storeRatingMin: null, sort: "newest", page: 1, attributes: [] };
const missing = () => new ApiError(404, "RESOURCE_NOT_FOUND", "Ресурс порівняння не знайдено.");
function conflict(code: string, message: string): never { throw new ApiError(409, code, message); }
const categorySelect = { id: true, name: true, path: true, parentId: true, status: true } as const;
type CategoryRow = Prisma.CategoryGetPayload<{ select: typeof categorySelect }>;
function publicCategory(categoryId: string, rows: CategoryRow[]): ComparisonCategory | null {
  const row = rows.find(category => category.id === categoryId);
  return row && row.status === "ACTIVE" && activeAncestors(row, rows) && !rows.some(child => child.parentId === row.id)
    ? { id: row.id, name: row.name, path: row.path } : null;
}
function count(tx: Tx, actorId: string) { return tx.comparisonItem.count({ where: { comparisonList: { userId: actorId } } }); }

export async function comparisonIndex(context: IdentityContext): Promise<ComparisonIndex> {
  return db.$transaction(async tx => {
    await identity(tx, context);
    const rows = await tx.comparisonList.findMany({ where: { userId: context.actorId, items: { some: {} } },
      select: { categoryId: true, _count: { select: { items: true } } } });
    const categories = await tx.category.findMany({ select: categorySelect });
    const lists = rows.map(row => {
      const category = publicCategory(row.categoryId, categories);
      return { categoryId: row.categoryId, category, unavailable: !category, count: row._count.items };
    }).sort((a, b) => (a.category?.name ?? "").localeCompare(b.category?.name ?? "") || a.categoryId.localeCompare(b.categoryId));
    return { lists, count: lists.reduce((total, row) => total + row.count, 0) };
  }, readOptions);
}
export async function comparisonSummary(context: IdentityContext, productIds: string[]): Promise<ComparisonSummary> {
  return db.$transaction(async tx => {
    await identity(tx, context);
    const total = await count(tx, context.actorId);
    const rows = productIds.length ? await tx.comparisonItem.findMany({
      where: { comparisonList: { userId: context.actorId }, productId: { in: productIds } },
      select: { productId: true, selectedVariantId: true, comparisonList: { select: { categoryId: true } } },
      orderBy: [{ productId: "asc" }, { id: "asc" }],
    }) : [];
    return { count: total, items: rows.map(row => ({ productId: row.productId, selectedVariantId: row.selectedVariantId, categoryId: row.comparisonList.categoryId })) };
  }, readOptions);
}
function variantProjection(product: { priceMinor: bigint; salePriceMinor: bigint | null }, variant: CartVariant): ComparisonVariant {
  const prices = variantPrices(product, variant);
  const options = [...variant.optionValues].sort((a, b) => a.productOption.position - b.productOption.position || a.productOptionId.localeCompare(b.productOptionId))
    .map(value => ({ name: value.productOption.name, value: value.optionValue.label }));
  return { id: variant.id, sku: variant.skuRegistration?.sku ?? "", label: options.map(value => `${value.name}: ${value.value}`).join(" · "), options,
    ...prices, salePriceMinor: prices.effectivePriceMinor !== prices.regularPriceMinor ? prices.effectivePriceMinor : null,
    stockQuantity: variant.stockQuantity, availability: variant.stockQuantity > 0 ? "IN_STOCK" : "OUT_OF_STOCK" };
}
const valueInclude = { selections: { include: { option: true } } } satisfies Prisma.ProductAttributeValueInclude;
type AttributeValue = Prisma.ProductAttributeValueGetPayload<{ include: typeof valueInclude }>;
function cell(type: ComparisonAttribute["type"], row: AttributeValue | undefined): ComparisonCell {
  if (!row) return { value: null, displayValue: null };
  if (type === "TEXT") return { value: row.textValue, displayValue: row.textValue };
  if (type === "NUMBER") { const value = row.numberValue?.toFixed() ?? null; return { value, displayValue: value }; }
  if (type === "BOOLEAN") return { value: row.booleanValue, displayValue: row.booleanValue === null ? null : row.booleanValue ? "Так" : "Ні" };
  const selections = row.selections.filter(value => value.option.isActive && value.option.attributeId === row.attributeId)
    .sort((a, b) => a.optionId.localeCompare(b.optionId));
  if (!selections.length) return { value: null, displayValue: null };
  return { value: type === "SELECT" ? selections[0]!.optionId : selections.map(value => value.optionId),
    displayValue: (type === "SELECT" ? selections.slice(0, 1) : selections).map(value => value.option.label).join(", ") };
}

export async function comparisonDetail(context: IdentityContext, categoryId: string): Promise<ComparisonDetail> {
  return db.$transaction(async tx => {
    await identity(tx, context);
    const list = await tx.comparisonList.findUnique({ where: { userId_categoryId: { userId: context.actorId, categoryId } },
      include: { items: { orderBy: [{ position: "asc" }, { id: "asc" }] } } });
    const categories = await tx.category.findMany({ select: categorySelect });
    const category = publicCategory(categoryId, categories);
    if (!category && !list) throw missing();
    const rows = list?.items ?? [], totalCount = await count(tx, context.actorId);
    const cards = category && rows.length ? await projectCatalogInTx(tx, publicQuery, { productIds: rows.map(row => row.productId) }) : [];
    const byId = new Map(cards.filter(card => card.category.id === categoryId).map(card => [card.id, card]));
    const publicIds = [...byId.keys()];
    // Hydrate only visible columns, in batches; ratings and safe media stay canonical in Catalog.
    const products = publicIds.length ? await tx.product.findMany({ where: { id: { in: publicIds } }, include: { skuRegistration: true } }) : [];
    const variants = publicIds.length ? await tx.productVariant.findMany({ where: { productId: { in: publicIds }, isActive: true },
      include: variantInclude, orderBy: [{ createdAt: "asc" }, { id: "asc" }] }) : [];
    const items: ComparisonItem[] = rows.map(row => {
      const base = { productId: row.productId, selectedVariantId: row.selectedVariantId, position: row.position, addedAt: row.createdAt.toISOString() };
      const card = byId.get(row.productId), product = products.find(product => product.id === row.productId);
      if (!card || !product) return { ...base, state: "UNAVAILABLE", product: null };
      const choices = product.hasVariants ? variants.filter(variant => variant.productId === product.id).map(variant => variantProjection(product, variant)) : [];
      const selectedVariant = choices.find(variant => variant.id === row.selectedVariantId) ?? null;
      const unavailable = product.hasVariants ? selectedVariant === null : row.selectedVariantId !== null;
      const simple = variantPrices(product, { priceOverrideMinor: null, salePriceOverrideMinor: null });
      const offer = product.hasVariants ? selectedVariant : { ...simple, salePriceMinor: product.salePriceMinor?.toString() ?? null,
        sku: product.skuRegistration?.sku ?? null, stockQuantity: product.stockQuantity,
        availability: (product.stockQuantity ?? 0) > 0 ? "IN_STOCK" as const : "OUT_OF_STOCK" as const };
      return { ...base, state: unavailable ? "VARIANT_UNAVAILABLE" : "PUBLIC", product: {
        id: product.id, categoryId, name: card.name, slug: card.slug, hasVariants: product.hasVariants,
        image: card.image ? { url: card.image.url, altText: card.image.altText } : null,
        store: card.store, rating: card.rating, reviewCount: card.reviewCount, currency: card.currency,
        sku: unavailable ? null : offer?.sku ?? null, regularPriceMinor: unavailable ? null : offer?.regularPriceMinor ?? null,
        salePriceMinor: unavailable ? null : offer?.salePriceMinor ?? null, effectivePriceMinor: unavailable ? null : offer?.effectivePriceMinor ?? null,
        discountPercent: unavailable ? null : offer?.discountPercent ?? null, stockQuantity: unavailable ? null : offer?.stockQuantity ?? null,
        availability: unavailable ? "UNAVAILABLE" : offer!.availability, selectedVariant, variants: choices,
      } };
    });
    const schema = category ? await tx.categoryAttribute.findMany({ where: { categoryId, status: "ACTIVE", comparable: true },
      orderBy: [{ displayOrder: "asc" }, { name: "asc" }, { id: "asc" }] }) : [];
    const values = publicIds.length && schema.length ? await tx.productAttributeValue.findMany({
      where: { productId: { in: publicIds }, attributeId: { in: schema.map(attribute => attribute.id) } }, include: valueInclude }) : [];
    const valuesByKey = new Map(values.map(value => [`${value.productId}:${value.attributeId}`, value]));
    const attributes = schema.map(attribute => ({ id: attribute.id, name: attribute.name, type: attribute.type,
      unit: attribute.unit, displayOrder: attribute.displayOrder,
      values: Object.fromEntries(items.map(item => [item.productId, cell(attribute.type, item.product ? valuesByKey.get(`${item.productId}:${attribute.id}`) : undefined)])),
    }));
    return { categoryId, category, unavailable: !category, count: rows.length, items, attributes, totalCount };
  }, readOptions);
}

async function result(tx: Tx, context: IdentityContext, categoryId: string, productId: string | null, changed: boolean): Promise<ComparisonMutationResult> {
  return { categoryId, productId, changed, count: await count(tx, context.actorId) };
}
async function setSelection(context: IdentityContext, categoryId: string, productId: string, selectedVariantId: string | null,
  replacement: { expectedSelectedVariantId: string | null } | null): Promise<ComparisonMutationResult> {
  return db.$transaction(async tx => {
    const targets = [{ productId, variantId: selectedVariantId }];
    const refs = await discover(tx, targets);
    // Sorted actor + owner locks serialize user membership operations without owner/actor inversion.
    await lockUsers(tx, context, refs);
    let list = await tx.comparisonList.findUnique({ where: { userId_categoryId: { userId: context.actorId, categoryId } } });
    const existing = list ? await tx.comparisonItem.findUnique({ where: { comparisonListId_productId: { comparisonListId: list.id, productId } } }) : null;
    if (replacement && !existing) throw missing();
    if (existing) {
      if (existing.selectedVariantId === selectedVariantId) return result(tx, context, categoryId, productId, false);
      if (!replacement) conflict("COMPARISON_VARIANT_CONFLICT", "Товар уже додано з іншим варіантом. Змініть варіант у порівнянні.");
      if (existing.selectedVariantId !== replacement.expectedSelectedVariantId)
        conflict("COMPARISON_SELECTION_CHANGED", "Вибраний варіант уже змінено. Оновіть порівняння.");
    }
    const catalog = await lockCatalog(tx, refs, targets);
    await identity(tx, context);
    const product = catalog.products.get(productId);
    if (!product || productVisibilityReason(product, catalog.categories)) throw missing();
    if (product.categoryId !== categoryId) conflict("COMPARISON_CATEGORY_MISMATCH", "Товар належить до іншої категорії.");
    const variant = selectedVariantId ? catalog.variants.get(selectedVariantId) : undefined;
    if (product.hasVariants && selectedVariantId === null) conflict("COMPARISON_VARIANT_REQUIRED", "Оберіть варіант товару.");
    if ((!product.hasVariants && selectedVariantId !== null) || (selectedVariantId !== null && (!variant || variant.productId !== productId || !variant.isActive)))
      conflict("COMPARISON_VARIANT_UNAVAILABLE", "Обраний варіант недоступний.");
    if (existing) await tx.comparisonItem.update({ where: { id: existing.id }, data: { selectedVariantId } });
    else {
      const occupied = list ? await tx.comparisonItem.findMany({ where: { comparisonListId: list.id }, select: { position: true } }) : [];
      const position = [0, 1, 2, 3].find(slot => !occupied.some(item => item.position === slot));
      if (position === undefined) conflict("COMPARISON_LIMIT_REACHED", "У категорії можна порівняти щонайбільше чотири товари.");
      list ??= await tx.comparisonList.create({ data: { userId: context.actorId, categoryId } });
      await tx.comparisonItem.create({ data: { comparisonListId: list.id, productId, selectedVariantId, position } });
    }
    return result(tx, context, categoryId, productId, true);
  }, writeOptions);
}
export function addComparison(context: IdentityContext, categoryId: string, productId: string, selectedVariantId: string | null) {
  return setSelection(context, categoryId, productId, selectedVariantId, null);
}
export function replaceComparison(context: IdentityContext, categoryId: string, productId: string, selectedVariantId: string | null, expectedSelectedVariantId: string | null) {
  return setSelection(context, categoryId, productId, selectedVariantId, { expectedSelectedVariantId });
}
export async function removeComparison(context: IdentityContext, categoryId: string, productId: string | null): Promise<ComparisonMutationResult> {
  return db.$transaction(async tx => {
    await lockUsers(tx, context);
    const removed = await tx.comparisonItem.deleteMany({ where: { comparisonList: { userId: context.actorId, categoryId }, ...(productId ? { productId } : {}) } });
    await tx.comparisonList.deleteMany({ where: { userId: context.actorId, categoryId, items: { none: {} } } });
    return result(tx, context, categoryId, productId, removed.count > 0);
  }, writeOptions);
}
