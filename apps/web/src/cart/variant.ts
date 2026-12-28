import { selectedCombination } from "../products/variant-logic";
import type { PublicProductDetail, Variant } from "../products/types";

export type ConfirmedCartVariant = { productId: string; signature: string; variant: Variant };
export function confirmedCartVariant(detail: PublicProductDetail, selection: Record<string, string>, confirmed: ConfirmedCartVariant | null): Variant | null {
  const signature = detail.options.map(option => selection[option.id] || "").join("|");
  const candidate = selectedCombination(detail.options, detail.variants, selection);
  return confirmed && confirmed.productId === detail.product.id && confirmed.signature === signature
    && candidate?.id === confirmed.variant.id && confirmed.variant.productId === detail.product.id && confirmed.variant.isActive
    ? confirmed.variant : null;
}
