type BasePrices = { priceMinor: bigint; salePriceMinor: bigint | null };
type Overrides = { priceOverrideMinor: bigint | null; salePriceOverrideMinor: bigint | null };

export function variantPrices(product: BasePrices, variant: Overrides) {
  const regular = variant.priceOverrideMinor ?? product.priceMinor;
  const effective = variant.salePriceOverrideMinor ?? variant.priceOverrideMinor ?? product.salePriceMinor ?? product.priceMinor;
  return { regularPriceMinor: regular.toString(), effectivePriceMinor: effective.toString(),
    discountPercent: effective < regular && regular > 0n ? Number((regular - effective) * 100n / regular) : null };
}

export function validVariantPrices(product: BasePrices, variant: Overrides) {
  const regular = variant.priceOverrideMinor ?? product.priceMinor;
  return (variant.priceOverrideMinor === null || variant.priceOverrideMinor >= 0n) &&
    (variant.salePriceOverrideMinor === null || (variant.salePriceOverrideMinor >= 0n && variant.salePriceOverrideMinor < regular));
}

export function combinationKey(optionValueIds: readonly string[]) {
  return optionValueIds.map(id => id.toLowerCase()).sort().join("|");
}
