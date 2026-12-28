import type { CartDTO, CartDisplaySnapshot, CartGroupDTO, CartItemDTO, CartUnavailabilityReason } from "@marketplace/shared";
import type { Cart, CartItem, Prisma } from "../generated/prisma/client.js";
import { variantPrices } from "../products/pricing.js";
import { productVisibilityReason, type VisibilityCategory } from "../products/visibility.js";

export const INT64_MAX = 9223372036854775807n;
export const productInclude = {
  store: { include: { owner: { select: { id: true, status: true } } } },
  skuRegistration: true,
  images: { include: { uploadedFile: true }, orderBy: [{ isPrimary: "desc" }, { position: "asc" }, { id: "asc" }] },
} satisfies Prisma.ProductInclude;
export const variantInclude = {
  skuRegistration: true,
  optionValues: { include: { productOption: true, optionValue: true } },
} satisfies Prisma.ProductVariantInclude;
export type CartProduct = Prisma.ProductGetPayload<{ include: typeof productInclude }>;
export type CartVariant = Prisma.ProductVariantGetPayload<{ include: typeof variantInclude }>;
export type Catalog = { products: Map<string, CartProduct>; variants: Map<string, CartVariant>; categories: VisibilityCategory[] };
export type Target = { productId: string; variantId: string | null };

/** Accept only the versioned, public plain-text fields; malformed legacy JSON is never rendered. */
export function savedDisplay(value: unknown): CartDisplaySnapshot | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  const text = (item: unknown): item is string => typeof item === "string" && item.trim().length > 0;
  const nullableText = (item: unknown) => item === null || text(item);
  if (row.version !== 1 || !text(row.productName) || !nullableText(row.variantLabel) || !nullableText(row.sku)
    || !text(row.storeName) || !text(row.storeSlug)) return null;
  return { version: 1, productName: row.productName, variantLabel: row.variantLabel as string | null,
    sku: row.sku as string | null, storeName: row.storeName, storeSlug: row.storeSlug };
}

export function variantLabel(variant: CartVariant | undefined): string | null {
  if (!variant) return null;
  return [...variant.optionValues].sort((a, b) => a.productOption.position - b.productOption.position
    || a.productOptionId.localeCompare(b.productOptionId))
    .map(row => `${row.productOption.name}: ${row.optionValue.label}`).join(" · ") || null;
}

export function targetState(target: Target, quantity: number, catalog: Catalog) {
  const product = catalog.products.get(target.productId);
  const variant = target.variantId ? catalog.variants.get(target.variantId) : undefined;
  let reason: CartUnavailabilityReason | null = null;
  if (!product) reason = "PRODUCT_UNAVAILABLE";
  else {
    const hidden = productVisibilityReason(product, catalog.categories);
    if (hidden) reason = hidden.startsWith("CATEGORY_") ? "CATEGORY_UNAVAILABLE"
      : hidden === "OWNER_BLOCKED" || hidden === "STORE_NOT_ACTIVE" ? "STORE_UNAVAILABLE" : "PRODUCT_UNAVAILABLE";
    else if (product.hasVariants !== (target.variantId !== null)
      || (target.variantId !== null && (!variant || variant.productId !== product.id || !variant.isActive))) reason = "VARIANT_UNAVAILABLE";
  }
  // No current fields from a nonpublic product or inactive/missing variant reach a DTO.
  if (reason || !product) return { product, variant, reason, current: false as const,
    regular: null, effective: null, subtotal: null, stock: null, maxQuantity: null };
  const prices = variant ? variantPrices(product, variant) : null;
  const regular = prices ? BigInt(prices.regularPriceMinor) : product.priceMinor;
  const effective = prices ? BigInt(prices.effectivePriceMinor) : product.salePriceMinor ?? product.priceMinor;
  const stock = variant ? variant.stockQuantity : product.stockQuantity ?? 0;
  const subtotal = effective * BigInt(quantity);
  const maxByAmount = effective === 0n ? BigInt(stock) : INT64_MAX / effective;
  const maxQuantity = Number(maxByAmount < BigInt(stock) ? maxByAmount : BigInt(stock));
  if (subtotal > INT64_MAX) reason = "AMOUNT_LIMIT_EXCEEDED";
  else if (stock === 0) reason = "OUT_OF_STOCK";
  else if (quantity > stock) reason = "INSUFFICIENT_STOCK";
  return { product, variant, reason, current: true as const, regular, effective, subtotal, stock, maxQuantity };
}

export function displaySnapshot(product: CartProduct, variant: CartVariant | undefined): CartDisplaySnapshot {
  return { version: 1, productName: product.name, variantLabel: variantLabel(variant),
    sku: (variant ? variant.skuRegistration : product.skuRegistration)?.sku ?? null,
    storeName: product.store.name, storeSlug: product.store.slug };
}

export function cartItemDTO(item: CartItem, catalog: Catalog): CartItemDTO {
  const state = targetState(item, item.quantity, catalog), snapshot = savedDisplay(item.displaySnapshot);
  const current = state.current && state.product ? displaySnapshot(state.product, state.variant) : null;
  const display = current ?? snapshot;
  const image = state.current ? state.product?.images.find(row => row.uploadedFile && !row.uploadedFile.deletedAt) : undefined;
  return { id: item.id, productId: item.productId, variantId: item.variantId, quantity: item.quantity,
    isSelected: item.isSelected, addedAt: item.addedAt.toISOString(), updatedAt: item.updatedAt.toISOString(),
    product: { name: display?.productName ?? "Товар недоступний", href: current ? `/products/${item.productId}` : null },
    variantLabel: display?.variantLabel ?? null, sku: display?.sku ?? null,
    image: image?.uploadedFile ? { url: `/api/v1/media/${image.uploadedFile.id}`, altText: image.altText ?? current!.productName } : null,
    displaySource: current ? "CURRENT" : snapshot ? "ADDED_SNAPSHOT" : "UNAVAILABLE",
    availableQuantity: state.stock, maxQuantity: state.maxQuantity,
    regularUnitPriceMinor: state.regular?.toString() ?? null, effectiveUnitPriceMinor: state.effective?.toString() ?? null,
    lineSubtotalMinor: state.subtotal !== null && state.subtotal <= INT64_MAX ? state.subtotal.toString() : null,
    addedUnitPriceMinor: item.addedUnitPriceMinor?.toString() ?? null,
    priceChanged: state.effective !== null && item.addedUnitPriceMinor !== null ? state.effective !== item.addedUnitPriceMinor : null,
    eligible: state.reason === null, unavailabilityReason: state.reason };
}

export function cartDTO(cart: Cart, items: CartItem[], catalog: Catalog, pricedAt: Date): CartDTO {
  const ordered = [...items].sort((a, b) => a.addedAt.getTime() - b.addedAt.getTime() || a.id.localeCompare(b.id));
  const grouped = new Map<string, { rows: CartItem[]; firstAddedAt: number }>();
  for (const item of ordered) {
    // The Product FK normally makes missing products impossible. Keep damaged legacy rows removable.
    const storeId = catalog.products.get(item.productId)?.storeId ?? `unavailable:${item.productId}`;
    const group = grouped.get(storeId) ?? { rows: [], firstAddedAt: item.addedAt.getTime() };
    group.rows.push(item); grouped.set(storeId, group);
  }
  const groups: CartGroupDTO[] = [...grouped].sort((a, b) => a[1].firstAddedAt - b[1].firstAddedAt || a[0].localeCompare(b[0]))
    .map(([storeId, { rows }]) => {
      const store = catalog.products.get(rows[0]!.productId)?.store;
      const publicStore = store?.status === "ACTIVE" && store.owner.status === "ACTIVE";
      const snapshot = rows.map(row => savedDisplay(row.displaySnapshot)).find(value => value !== null);
      const dtos = rows.map(row => cartItemDTO(row, catalog));
      const eligibleSelected = dtos.filter(row => row.isSelected && row.eligible);
      const sum = eligibleSelected.reduce((total, row) => total + BigInt(row.lineSubtotalMinor!), 0n);
      const overflow = dtos.some(row => row.isSelected && row.unavailabilityReason === "AMOUNT_LIMIT_EXCEEDED") || sum > INT64_MAX;
      return { store: { id: storeId, name: publicStore ? store!.name : snapshot?.storeName ?? "Магазин недоступний",
        slug: publicStore ? store!.slug : null, href: publicStore ? `/store/${store!.slug}` : null }, items: dtos,
        eligibleSelectedSubtotalMinor: overflow ? null : sum.toString(), selectableCount: dtos.filter(row => row.eligible).length,
        selectedSelectableCount: eligibleSelected.length };
    });
  const lines = groups.flatMap(group => group.items), selected = lines.filter(row => row.isSelected);
  const eligibleSelected = selected.filter(row => row.eligible), unavailable = selected.length - eligibleSelected.length;
  const sum = eligibleSelected.reduce((total, row) => total + BigInt(row.lineSubtotalMinor!), 0n);
  const overflow = groups.some(group => group.eligibleSelectedSubtotalMinor === null) || sum > INT64_MAX;
  return { id: cart.id, version: cart.version, currency: "UAH", updatedAt: cart.updatedAt.toISOString(), pricedAt: pricedAt.toISOString(),
    lineCount: lines.length, unitCount: lines.reduce((total, row) => total + row.quantity, 0),
    selectedLineCount: selected.length, selectedUnitCount: selected.reduce((total, row) => total + row.quantity, 0),
    eligibleSelectedLineCount: eligibleSelected.length, eligibleSelectedUnitCount: eligibleSelected.reduce((total, row) => total + row.quantity, 0),
    selectedUnavailableCount: unavailable, groups, eligibleSelectedSubtotalMinor: overflow ? null : sum.toString(),
    selectionReady: eligibleSelected.length > 0 && unavailable === 0 && !overflow,
    issues: [...(unavailable ? ["SELECTED_ITEMS_UNAVAILABLE" as const] : []), ...(overflow ? ["AMOUNT_LIMIT_EXCEEDED" as const] : [])] };
}
