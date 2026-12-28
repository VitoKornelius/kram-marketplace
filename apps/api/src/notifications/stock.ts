import type { Prisma } from "../generated/prisma/client.js";

const text = (value: string) => value.replace(/<[^>]*>/g, "").replace(/[\u0000-\u001f\u007f]/g, " ").trim();

/** Called immediately after the movement, with the catalog/store locks still held. */
export async function writeStockNotifications(tx: Prisma.TransactionClient, movementId: string) {
  const movement = await tx.inventoryMovement.findUniqueOrThrow({ where: { id: movementId }, include: {
    store: true, product: { include: { skuRegistration: true } }, orderItem: true,
    variant: { include: { product: true, skuRegistration: true,
      optionValues: { include: { productOption: true, optionValue: true }, orderBy: { productOption: { position: "asc" } } } } },
  } });
  if (!["SELLER_ADJUSTMENT", "PAYMENT_CAPTURE"].includes(movement.reason)) return;
  const variant = movement.variant, product = variant?.product ?? movement.product;
  const sku = variant ? variant.skuRegistration : movement.product?.skuRegistration;
  if (!product || Boolean(movement.productId) === Boolean(movement.variantId)
    || product.storeId !== movement.storeId || product.hasVariants !== Boolean(variant)
    || (variant && (variant.storeId !== movement.storeId || variant.productId !== product.id))
    || !sku || sku.storeId !== movement.storeId || sku.productId !== movement.productId || sku.variantId !== movement.variantId
    || (variant ? variant.stockQuantity : product.stockQuantity) !== movement.quantityAfter
    || movement.quantityBefore + movement.quantityDelta !== movement.quantityAfter)
    throw new Error("Stock notification movement association mismatch");
  if (movement.reason === "PAYMENT_CAPTURE" && (!movement.orderItem
    || movement.orderItem.storeId !== movement.storeId || movement.orderItem.productId !== product.id
    || movement.orderItem.variantId !== movement.variantId || movement.orderItem.quantity !== -movement.quantityDelta))
    throw new Error("Stock notification capture association mismatch");
  if (movement.quantityDelta >= 0) return;
  const types: ("LOW_STOCK" | "OUT_OF_STOCK")[] = [];
  if (movement.quantityBefore > movement.store.lowStockThreshold && movement.quantityAfter <= movement.store.lowStockThreshold) types.push("LOW_STOCK");
  if (movement.quantityBefore > 0 && movement.quantityAfter === 0) types.push("OUT_OF_STOCK");
  const label = variant?.optionValues.map(value => `${text(value.productOption.name)}: ${text(value.optionValue.label)}`).join(", ");
  const unit = `${text(product.name)}${label ? ` (${label})` : ""}, SKU: ${text(sku.sku)}`;
  for (const type of types) await tx.notification.create({ data: {
    recipientUserId: movement.store.ownerId, context: "SELLER", type,
    title: type === "LOW_STOCK" ? "Низький залишок товару" : "Товар закінчився",
    body: `${unit}. Залишок: ${movement.quantityAfter}.${type === "LOW_STOCK" ? ` Поріг сповіщення: ${movement.store.lowStockThreshold}.` : ""}`,
    entityType: "PRODUCT", entityId: product.id, actionUrl: `/seller/products/${product.id}`,
    deduplicationKey: `STOCK:${movement.id}:${type}:${movement.store.ownerId}`,
    metadata: { movementId: movement.id, variantId: movement.variantId, skuSnapshot: sku.sku, variantLabel: label ?? null },
  } });
}
