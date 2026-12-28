import type { CartDTO } from "@marketplace/shared";

/** Only the refreshed, owned cart can supply the checkout source identity. */
export function buyNowCheckoutHref(cart: CartDTO | null, productId: string, variantId: string | null) {
  const item = cart?.groups.flatMap(group => group.items).find(row => row.productId === productId && row.variantId === variantId);
  return item?.eligible ? `/checkout?${new URLSearchParams({ cartItemId: item.id })}` : null;
}
