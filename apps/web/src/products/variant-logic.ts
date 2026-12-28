import type { SelectionOption, Variant } from "./types";

export function variantPricing(basePrice: string, baseSale: string | null, regularOverride: string | null, saleOverride: string | null) {
  const regularPriceMinor = regularOverride ?? basePrice;
  if (saleOverride !== null && BigInt(saleOverride) >= BigInt(regularPriceMinor)) throw new Error("Акційна ціна варіанта має бути меншою за його звичайну ціну.");
  const effectivePriceMinor = saleOverride ?? regularOverride ?? baseSale ?? basePrice;
  const regular = BigInt(regularPriceMinor); const effective = BigInt(effectivePriceMinor);
  return { regularPriceMinor, effectivePriceMinor, discountPercent: effective < regular && regular > 0n ? Number((regular - effective) * 100n / regular) : null };
}
export function changeSelection(options: SelectionOption[], current: Record<string, string>, optionId: string, valueId: string) {
  const index = options.findIndex(option => option.id === optionId);
  if (index < 0 || valueId && !options[index]!.values.some(value => value.id === valueId)) return current;
  const next: Record<string, string> = {};
  for (const option of options.slice(0, index)) if (current[option.id]) next[option.id] = current[option.id]!;
  if (valueId) next[optionId] = valueId;
  return next;
}
export function valueCanFollow(options: SelectionOption[], variants: Pick<Variant, "isActive" | "optionValueIds">[], selection: Record<string, string>, optionIndex: number, valueId: string) {
  if (options.slice(0, optionIndex).some(option => !selection[option.id])) return false;
  const required = [...options.slice(0, optionIndex).map(option => selection[option.id]!), valueId];
  return variants.some(variant => variant.isActive && required.every(id => variant.optionValueIds.includes(id)));
}
export function selectedCombination(options: SelectionOption[], variants: Pick<Variant, "id" | "isActive" | "optionValueIds">[], selection: Record<string, string>) {
  if (!options.length || Object.keys(selection).length !== options.length) return null;
  const ids = options.map(option => selection[option.id]);
  if (ids.some((id, index) => !id || !options[index]!.values.some(value => value.id === id)) || new Set(ids).size !== ids.length) return null;
  return variants.find(variant => variant.isActive && variant.optionValueIds.length === ids.length && ids.every(id => variant.optionValueIds.includes(id!))) || null;
}
export function variantLabel(options: SelectionOption[], ids: string[]) {
  return options.map(option => option.values.find(value => ids.includes(value.id))?.label).filter(Boolean).join(" / ");
}
