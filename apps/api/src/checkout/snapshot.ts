import { z } from "zod";
import type { CheckoutBusinessErrorDetails, CheckoutDeliveryInput, CheckoutLineReference, CheckoutPriceChange, SelectedOptionDTO } from "@marketplace/shared";
import { ApiError } from "../errors.js";
import { INT64_MAX, targetState, type Catalog, type Target } from "../cart/dto.js";
import { deliveryInput, sourceCartItemIdsInput, uuidInput } from "./validation.js";

const bounded = (max: number) => z.string().min(1).max(max);
const money = z.string().refine(value => /^(0|[1-9][0-9]{0,18})$/.test(value) && BigInt(value) <= INT64_MAX);
export const selectedOptionsSchema = z.object({ schemaVersion: z.literal(1),
  options: z.array(z.object({ optionName: bounded(100), valueName: bounded(100) }).strict()).max(3),
}).strict();
export function decodeOptions(value: unknown): SelectedOptionDTO[] {
  const parsed = selectedOptionsSchema.safeParse(value);
  return parsed.success ? parsed.data.options : [];
}
const lineSchema = z.object({ sourceCartItemId: uuidInput, productId: uuidInput, variantId: uuidInput.nullable(),
  productName: bounded(255), productSlug: bounded(255), variantName: bounded(255).nullable(),
  selectedOptions: selectedOptionsSchema.shape.options, sku: bounded(100).nullable(),
  imageUrl: z.string().regex(/^\/api\/v1\/media\/[0-9a-f-]{36}$/).max(100).nullable(),
  quantity: z.number().int().min(1).max(2147483647), regularUnitPriceMinor: money, unitPriceMinor: money,
  discountMinor: money, lineTotalMinor: money, currency: z.literal("UAH"),
}).strict();
export const quoteSnapshotSchema = z.object({ schemaVersion: z.literal(1), delivery: deliveryInput,
  sourceCartItemIds: sourceCartItemIdsInput.optional(),
  commission: z.object({ settingId: uuidInput, version: z.number().int().min(1).max(2147483647), rateBps: z.number().int().min(0).max(10000) }).strict(),
  totalAmountMinor: money,
  stores: z.array(z.object({ storeId: uuidInput, storeName: bounded(100), itemsSubtotalMinor: money,
    platformFeeMinor: money, sellerAmountMinor: money, items: z.array(lineSchema).min(1).max(200),
  }).strict()).min(1).max(200),
}).strict().superRefine((value, ctx) => {
  const lines = value.stores.flatMap(store => store.items);
  // Child refinements may add issues without aborting this callback. Do not parse invalid money.
  if (![value.totalAmountMinor, ...value.stores.flatMap(store => [store.itemsSubtotalMinor, store.platformFeeMinor, store.sellerAmountMinor]),
    ...lines.flatMap(line => [line.regularUnitPriceMinor, line.unitPriceMinor, line.discountMinor, line.lineTotalMinor])]
    .every(amount => money.safeParse(amount).success)) return;
  let valid = lines.length <= 200 && new Set(lines.map(line => line.sourceCartItemId)).size === lines.length
    && new Set(lines.map(line => line.variantId ? `v:${line.variantId}` : `p:${line.productId}`)).size === lines.length
    && new Set(value.stores.map(store => store.storeId)).size === value.stores.length;
  if (value.sourceCartItemIds) {
    const lineIds = lines.map(line => line.sourceCartItemId).sort();
    valid &&= lineIds.length === value.sourceCartItemIds.length
      && lineIds.every((id, index) => id === value.sourceCartItemIds![index]);
  }
  valid &&= value.stores.every((store, index) => index === 0 || value.stores[index - 1]!.storeId < store.storeId);
  for (const store of value.stores) {
    valid &&= store.items.every((line, index) => index === 0 || store.items[index - 1]!.sourceCartItemId < line.sourceCartItemId);
    valid &&= store.items.every(line => BigInt(line.regularUnitPriceMinor) - BigInt(line.unitPriceMinor) === BigInt(line.discountMinor)
      && BigInt(line.unitPriceMinor) * BigInt(line.quantity) === BigInt(line.lineTotalMinor));
    const subtotal = store.items.reduce((sum, line) => sum + BigInt(line.lineTotalMinor), 0n);
    const fee = (subtotal * BigInt(value.commission.rateBps) + 5000n) / 10000n;
    valid &&= subtotal === BigInt(store.itemsSubtotalMinor) && fee === BigInt(store.platformFeeMinor)
      && subtotal - fee === BigInt(store.sellerAmountMinor);
  }
  valid &&= value.stores.reduce((sum, store) => sum + BigInt(store.itemsSubtotalMinor), 0n) === BigInt(value.totalAmountMinor);
  if (!valid) ctx.addIssue({ code: "custom", message: "Invalid immutable checkout agreement" });
});
export type QuoteSnapshot = z.infer<typeof quoteSnapshotSchema>;
export type PurchaseTarget = Target & { quantity: number } & CheckoutLineReference;
export function reject(code: string, message: string, details?: CheckoutBusinessErrorDetails): never {
  throw new ApiError(409, code, message, details);
}
export function readQuoteSnapshot(value: unknown): QuoteSnapshot {
  try {
    const result = quoteSnapshotSchema.safeParse(value);
    if (result.success && canonical(value) === canonical(result.data)) return result.data;
  } catch { /* Malformed persisted money must become a bounded domain error, never a raw parsing error. */ }
  reject("CHECKOUT_QUOTE_STALE", "Потрібно ще раз переглянути оформлення замовлення.");
}
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(",")}}`;
  return JSON.stringify(value);
}
const reference = (line: PurchaseTarget): CheckoutLineReference => line.orderItemId ? { orderItemId: line.orderItemId } : { sourceCartItemId: line.sourceCartItemId! };
/** Availability is checked for every row before any current price or stock is exposed. */
export function eligibleLines(lines: PurchaseTarget[], source: Catalog) {
  const states = lines.map(line => targetState(line, line.quantity, source));
  const unavailable = lines.filter((_line, index) => !states[index]!.current);
  if (unavailable.length) reject("CHECKOUT_ITEMS_UNAVAILABLE", "Деякі вибрані товари зараз недоступні.",
    { unavailableItems: unavailable.map(line => ({ ...reference(line), reason: "UNAVAILABLE" })) });
  const shortages = lines.filter((line, index) => states[index]!.stock! < line.quantity);
  if (shortages.length) reject("INSUFFICIENT_STOCK", "Недостатньо товару для погодженої кількості.",
    { stockChanges: shortages.map(line => ({ ...reference(line), availableQuantity: targetState(line, line.quantity, source).stock! })) });
  if (states.some(state => state.reason === "AMOUNT_LIMIT_EXCEEDED")) reject("CHECKOUT_AMOUNT_LIMIT_EXCEEDED", "Сума замовлення перевищує допустиму межу.");
  return states;
}
export function checkPrices(lines: (PurchaseTarget & { regularUnitPriceMinor: string; unitPriceMinor: string })[], source: Catalog) {
  const states = eligibleLines(lines, source);
  const changes: CheckoutPriceChange[] = lines.flatMap((line, index) => {
    const state = states[index]!;
    return line.regularUnitPriceMinor === state.regular!.toString() && line.unitPriceMinor === state.effective!.toString() ? []
      : [{ ...reference(line), oldRegularUnitPriceMinor: line.regularUnitPriceMinor, newRegularUnitPriceMinor: state.regular!.toString(),
        oldUnitPriceMinor: line.unitPriceMinor, newUnitPriceMinor: state.effective!.toString() }];
  });
  if (changes.length) reject("PRICE_CHANGED", "Ціни змінилися. Перегляньте суму й підтвердьте нове замовлення.", { priceChanges: changes });
}
export function buildSnapshot(lines: (Target & { id: string; quantity: number })[], source: Catalog,
  delivery: CheckoutDeliveryInput, commission: QuoteSnapshot["commission"], sourceCartItemIds?: string[]): QuoteSnapshot {
  const sorted = [...lines].sort((a, b) => a.id.localeCompare(b.id));
  const states = eligibleLines(sorted.map(line => ({ ...line, sourceCartItemId: line.id })), source);
  const grouped = new Map<string, QuoteSnapshot["stores"][number]>();
  for (const [index, line] of sorted.entries()) {
    const state = states[index]!, product = state.product!, variant = state.variant;
    const options = [...(variant?.optionValues ?? [])].sort((a, b) => a.productOptionId.localeCompare(b.productOptionId) || a.optionValueId.localeCompare(b.optionValueId))
      .map(option => ({ optionName: option.productOption.name, valueName: option.optionValue.label }));
    const image = product.images.find(row => row.uploadedFile && !row.uploadedFile.deletedAt);
    const group = grouped.get(product.storeId) ?? { storeId: product.storeId, storeName: product.store.name,
      itemsSubtotalMinor: "0", platformFeeMinor: "0", sellerAmountMinor: "0", items: [] };
    group.items.push({ sourceCartItemId: line.id, productId: product.id, variantId: variant?.id ?? null,
      productName: product.name, productSlug: product.slug, variantName: options.length ? options.map(option => `${option.optionName}: ${option.valueName}`).join(" · ").slice(0, 255) : null,
      selectedOptions: options, sku: (variant ? variant.skuRegistration : product.skuRegistration)?.sku ?? null,
      imageUrl: image?.uploadedFile ? `/api/v1/media/${image.uploadedFile.id}` : null, quantity: line.quantity,
      regularUnitPriceMinor: state.regular!.toString(), unitPriceMinor: state.effective!.toString(),
      discountMinor: (state.regular! - state.effective!).toString(), lineTotalMinor: state.subtotal!.toString(), currency: "UAH" });
    grouped.set(product.storeId, group);
  }
  const stores = [...grouped.values()].sort((a, b) => a.storeId.localeCompare(b.storeId));
  let total = 0n;
  for (const group of stores) {
    const subtotal = group.items.reduce((sum, line) => sum + BigInt(line.lineTotalMinor), 0n);
    const fee = (subtotal * BigInt(commission.rateBps) + 5000n) / 10000n;
    total += subtotal;
    if (subtotal > INT64_MAX || total > INT64_MAX) reject("CHECKOUT_AMOUNT_LIMIT_EXCEEDED", "Сума замовлення перевищує допустиму межу.");
    group.itemsSubtotalMinor = subtotal.toString(); group.platformFeeMinor = fee.toString(); group.sellerAmountMinor = (subtotal - fee).toString();
  }
  return readQuoteSnapshot({ schemaVersion: 1, delivery, commission, totalAmountMinor: total.toString(), stores,
    ...(sourceCartItemIds ? { sourceCartItemIds: [...sourceCartItemIds].sort() } : {}) });
}
