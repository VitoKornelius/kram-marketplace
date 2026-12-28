import type { Category, Prisma } from "../generated/prisma/client.js";
import { productVisibilityReason } from "./visibility.js";
import { sanitizeDescription } from "./rich-text.js";
import { variantPrices } from "./pricing.js";

export const detailInclude = {
  store: { include: { owner: { select: { id: true, status: true } } } },
  skuRegistration: true,
  images: { include: { uploadedFile: true }, orderBy: [{ position: "asc" }, { id: "asc" }] },
  attributeValues: { include: { attribute: true, selections: { include: { option: true } } } },
  statusHistory: { orderBy: [{ createdAt: "asc" }, { id: "asc" }] },
  options: { include: { categoryAttribute: true,
    values: { include: { categoryAttributeOption: true }, orderBy: [{ position: "asc" }, { id: "asc" }] } },
    orderBy: [{ position: "asc" }, { id: "asc" }] },
  variants: { include: { skuRegistration: true, optionValues: true }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] },
  _count: { select: { cartItems: true, orderItems: true, comparisonItems: true, inventoryMovements: true } },
  inventoryMovements: { select: { reason: true, quantityBefore: true, quantityDelta: true, quantityAfter: true }, take: 1 },
} satisfies Prisma.ProductInclude;
export type DetailedProduct = Prisma.ProductGetPayload<{ include: typeof detailInclude }>;

export function variantDTO(product: DetailedProduct, variant: DetailedProduct["variants"][number], privateFields = true) {
  return { id: variant.id, productId: variant.productId, sku: variant.skuRegistration!.sku,
    optionValueIds: variant.optionValues.map(value => value.optionValueId).sort(),
    priceOverrideMinor: variant.priceOverrideMinor?.toString() ?? null,
    salePriceOverrideMinor: variant.salePriceOverrideMinor?.toString() ?? null, ...variantPrices(product, variant),
    stockQuantity: variant.stockQuantity, isActive: variant.isActive,
    availability: variant.isActive && variant.stockQuantity > 0 ? "IN_STOCK" : "OUT_OF_STOCK",
    createdAt: variant.createdAt.toISOString(), updatedAt: variant.updatedAt.toISOString(),
    ...(privateFields ? { combinationKey: variant.combinationKey } : {}) };
}

export function variantSummary(product: DetailedProduct) {
  const active = product.variants.filter(variant => variant.isActive);
  const prices = active.map(variant => BigInt(variantPrices(product, variant).effectivePriceMinor));
  return { activeVariantCount: active.length, inStockVariantCount: active.filter(variant => variant.stockQuantity > 0).length,
    minEffectivePriceMinor: prices.length ? prices.reduce((a, b) => a < b ? a : b).toString() : null,
    maxEffectivePriceMinor: prices.length ? prices.reduce((a, b) => a > b ? a : b).toString() : null };
}

export function optionDTO(option: DetailedProduct["options"][number]) {
  const canonicalAvailable = option.categoryAttributeId === null ||
    (option.categoryAttribute?.status === "ACTIVE" && option.categoryAttribute.variantable);
  return { id: option.id, productId: option.productId, name: option.name, position: option.position,
    categoryAttributeId: option.categoryAttributeId, canonicalAvailable,
    values: option.values.map(value => ({ id: value.id, productOptionId: value.productOptionId, label: value.label,
      value: value.value, position: value.position, categoryAttributeOptionId: value.categoryAttributeOptionId,
      canonicalAvailable: canonicalAvailable && (value.categoryAttributeOptionId === null || value.categoryAttributeOption?.isActive === true) })) };
}

export function modeTransition(product: DetailedProduct) {
  let reason: string | null = null;
  if (product.store.owner.status !== "ACTIVE" || product.store.status !== "ACTIVE") reason = "Потрібні активні власник і магазин.";
  else if (product.publicationStatus !== "DRAFT" || product.publishedAt !== null) reason = "Режим можна змінити тільки в чернетки, яка ще не публікувалася.";
  else if (product._count.cartItems || product._count.orderItems || product._count.comparisonItems) reason = "Товар уже має пов’язані кошики, замовлення або порівняння.";
  else if (product.variants.length) reason = "Товар уже має історію варіантів; їхню ідентичність потрібно зберегти.";
  else {
    const initial = product.inventoryMovements[0];
    if ((!product.hasVariants && (product.stockQuantity !== 0 || product._count.inventoryMovements !== 1)) ||
      product._count.inventoryMovements > 1 || (initial && (initial.reason !== "INITIAL_STOCK" || initial.quantityBefore !== 0 ||
        initial.quantityDelta !== 0 || initial.quantityAfter !== 0))) reason = "Зміна режиму потребує нульового початкового залишку без подальших рухів.";
  }
  return { to: product.hasVariants ? "SIMPLE" : "VARIANTS", allowed: reason === null, reason };
}

function availability(product: DetailedProduct) {
  return (product.hasVariants ? product.variants.some(variant => variant.isActive && variant.stockQuantity > 0) : (product.stockQuantity ?? 0) > 0)
    ? "IN_STOCK" : "OUT_OF_STOCK";
}

export function breadcrumbs(category: Category, categories: readonly Category[]) {
  const result: { id: string; name: string; path: string }[] = [];
  const byId = new Map(categories.map(row => [row.id, row]));
  const seen = new Set<string>();
  let current: Category | undefined = category;
  while (current && !seen.has(current.id)) {
    seen.add(current.id); result.unshift({ id: current.id, name: current.name, path: current.path });
    current = current.parentId ? byId.get(current.parentId) : undefined;
  }
  return result;
}

export function productDTO(product: DetailedProduct, categories: readonly Category[]) {
  const visibilityReason = productVisibilityReason(product, categories);
  return {
    id: product.id, storeId: product.storeId, categoryId: product.categoryId, name: product.name, slug: product.slug,
    description: sanitizeDescription(product.description), publicationStatus: product.publicationStatus,
    hasVariants: product.hasVariants, version: product.version, sku: product.skuRegistration?.sku ?? null,
    priceMinor: product.priceMinor.toString(), salePriceMinor: product.salePriceMinor?.toString() ?? null,
    effectivePriceMinor: (product.salePriceMinor ?? product.priceMinor).toString(), currency: product.currency,
    stockQuantity: product.stockQuantity, availability: availability(product),
    publiclyVisible: visibilityReason === null, visibilityReason,
    publishedAt: product.publishedAt?.toISOString() ?? null, blockedAt: product.blockedAt?.toISOString() ?? null,
    blockedReason: product.blockedReason, createdAt: product.createdAt.toISOString(), updatedAt: product.updatedAt.toISOString(),
  };
}

export function imageDTO(image: DetailedProduct["images"][number]) {
  const file = image.uploadedFile;
  const available = file && !file.deletedAt;
  return { id: image.id, url: available ? `/api/v1/media/${file.id}` : null,
    previewPath: available ? `/media/${file.id}/private` : null,
    altText: image.altText, position: image.position, isPrimary: image.isPrimary };
}

export function attributeValue(value: DetailedProduct["attributeValues"][number]): string | boolean | string[] {
  switch (value.attribute.type) {
    case "TEXT": return value.textValue ?? "";
    case "NUMBER": return value.numberValue?.toFixed() ?? "";
    case "BOOLEAN": return value.booleanValue ?? false;
    case "SELECT": return value.selections[0]?.optionId ?? "";
    case "MULTISELECT": return value.selections.map(selection => selection.optionId).sort();
  }
}

export function detailDTO(product: DetailedProduct, categories: readonly Category[], admin = false) {
  const category = categories.find(row => row.id === product.categoryId)!;
  return {
    product: productDTO(product, categories),
    store: { id: product.store.id, name: product.store.name, slug: product.store.slug,
      status: product.store.status, ownerStatus: product.store.owner.status },
    category: { id: category.id, name: category.name, path: category.path, status: category.status,
      isLeaf: !categories.some(row => row.parentId === category.id), breadcrumbs: breadcrumbs(category, categories) },
    images: product.images.map(imageDTO),
    options: product.options.map(optionDTO), variants: product.variants.map(variant => variantDTO(product, variant)),
    variantSummary: variantSummary(product), modeTransition: modeTransition(product),
    attributes: [...product.attributeValues].sort((a, b) => a.attribute.displayOrder - b.attribute.displayOrder || a.attributeId.localeCompare(b.attributeId)).map(value => ({
      attributeId: value.attributeId, name: value.attribute.name, type: value.attribute.type, unit: value.attribute.unit,
      value: attributeValue(value), isAvailable: value.attribute.status === "ACTIVE" && value.selections.every(s => s.option.isActive),
      selectedOptions: value.selections.map(({ option }) => ({ id: option.id, label: option.label,
        value: option.value, isAvailable: option.isActive && value.attribute.status === "ACTIVE" })),
    })),
    history: product.statusHistory.map(event => ({ id: event.id, fromStatus: event.fromStatus, toStatus: event.toStatus,
      actorType: event.actorType, reason: event.reason, createdAt: event.createdAt.toISOString() })),
    ...(admin ? { owner: { id: product.store.owner.id, status: product.store.owner.status } } : {}),
  };
}

export function publicDTO(product: DetailedProduct, categories: readonly Category[]) {
  const category = categories.find(row => row.id === product.categoryId)!;
  const variants = product.variants.filter(variant => variant.isActive);
  const usedValues = new Set(variants.flatMap(variant => variant.optionValues.map(value => value.optionValueId)));
  const discountPercent = product.salePriceMinor === null || product.priceMinor === 0n ? null
    : Number((product.priceMinor - product.salePriceMinor) * 100n / product.priceMinor);
  return {
    product: { id: product.id, name: product.name, slug: product.slug, description: sanitizeDescription(product.description),
      hasVariants: product.hasVariants, sku: product.skuRegistration?.sku ?? null, priceMinor: product.priceMinor.toString(),
      salePriceMinor: product.salePriceMinor?.toString() ?? null, effectivePriceMinor: (product.salePriceMinor ?? product.priceMinor).toString(),
      currency: product.currency, discountPercent, stockQuantity: product.stockQuantity,
      availability: availability(product) },
    variants: variants.map(variant => variantDTO(product, variant, false)), variantSummary: variantSummary(product),
    options: product.options.filter(option => option.values.some(value => usedValues.has(value.id))).map(option => ({
      id: option.id, name: option.name, position: option.position,
      values: option.values.filter(value => usedValues.has(value.id)).map(value => ({ id: value.id, label: value.label, value: value.value, position: value.position })) })),
    store: { id: product.store.id, name: product.store.name, slug: product.store.slug, logoUrl: product.store.logoUrl },
    category: { id: category.id, name: category.name, path: category.path, breadcrumbs: breadcrumbs(category, categories) },
    images: product.images.filter(image => image.uploadedFile && !image.uploadedFile.deletedAt).map(image => {
      const { previewPath: _private, ...result } = imageDTO(image); return result;
    }),
    attributes: product.attributeValues.filter(value => value.attribute.status === "ACTIVE").flatMap(value => {
      const selectable = value.attribute.type === "SELECT" || value.attribute.type === "MULTISELECT";
      const activeSelections = value.selections.filter(selection => selection.option.isActive);
      if (selectable && !activeSelections.length) return [];
      const displayValue = selectable ? activeSelections.map(selection => selection.option.label).join(", ")
        : value.attribute.type === "BOOLEAN" ? (value.booleanValue ? "Так" : "Ні") : String(attributeValue(value));
      return [{ attributeId: value.attributeId, name: value.attribute.name, type: value.attribute.type,
        unit: value.attribute.unit, displayValue }];
    }),
  };
}
