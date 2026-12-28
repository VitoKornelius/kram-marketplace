import { Prisma } from "../generated/prisma/client.js";
import { ApiError } from "../errors.js";
import { productInclude, variantInclude, type Catalog, type Target } from "../cart/dto.js";
import { reject } from "./snapshot.js";

export type Tx = Prisma.TransactionClient;
export type IdentityContext = { actorId: string; sessionId: string };
export type OperationContext = IdentityContext & { key: string; requestId: string };
export const missing = () => new ApiError(404, "RESOURCE_NOT_FOUND", "Замовлення або платіж не знайдено.");
export async function dbNow(tx: Pick<Tx, "$queryRaw">): Promise<Date> {
  return (await tx.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() AS "now"`)[0]!.now;
}
export async function identity(tx: Pick<Tx, "user" | "authSession" | "$queryRaw">, context: IdentityContext, active = true) {
  const now = await dbNow(tx);
  const user = await tx.user.findUnique({ where: { id: context.actorId }, select: { status: true } });
  if (!user) throw new ApiError(401, "AUTH_REQUIRED", "Увійдіть до облікового запису.");
  const session = await tx.authSession.findFirst({ where: { id: context.sessionId, userId: context.actorId,
    revokedAt: null, expiresAt: { gt: now } }, select: { id: true } });
  if (!session) throw new ApiError(401, "SESSION_EXPIRED", "Сесія завершилась. Увійдіть знову.");
  if (active && user.status !== "ACTIVE") throw new ApiError(403, "ACCOUNT_BLOCKED", "Обліковий запис заблоковано.");
  return user;
}
type LockTable = "User" | "Store" | "Product" | "ProductVariant" | "CartItem" | "Payment" | "StoreOrder" | "PaymentAllocation";
export async function lockIds(tx: Tx, table: LockTable, ids: string[], mode: "SHARE" | "NO KEY UPDATE" | "UPDATE" = "UPDATE") {
  const sorted = [...new Set(ids)].sort();
  if (!sorted.length) return;
  await tx.$queryRaw(Prisma.sql`SELECT "id" FROM ${Prisma.raw(`"${table}"`)} WHERE "id" IN
    (${Prisma.join(sorted.map(id => Prisma.sql`${id}::uuid`))}) ORDER BY "id" FOR ${Prisma.raw(mode)}`);
}
export async function discover(tx: Tx, targets: Target[]) {
  return tx.product.findMany({ where: { id: { in: [...new Set(targets.map(row => row.productId))] } },
    select: { id: true, storeId: true, store: { select: { ownerId: true } } } });
}
export type Discovery = Awaited<ReturnType<typeof discover>>;
export async function lockUsers(tx: Tx, context: IdentityContext, refs: Discovery = []) {
  await lockIds(tx, "User", [context.actorId, ...refs.map(row => row.store.ownerId)], "NO KEY UPDATE");
  await identity(tx, context);
}
export async function catalog(tx: Tx, targets: Target[]): Promise<Catalog> {
  const products = await tx.product.findMany({ where: { id: { in: [...new Set(targets.map(row => row.productId))] } }, include: productInclude });
  const variants = await tx.productVariant.findMany({ where: { id: { in: targets.flatMap(row => row.variantId ? [row.variantId] : []) } }, include: variantInclude });
  const categories = await tx.category.findMany({ select: { id: true, parentId: true, status: true } });
  return { products: new Map(products.map(row => [row.id, row])), variants: new Map(variants.map(row => [row.id, row])), categories };
}
export async function lockCatalog(tx: Tx, refs: Discovery, targets: Target[], capture = false): Promise<Catalog> {
  await lockIds(tx, "Store", refs.map(row => row.storeId), "SHARE");
  await tx.$queryRaw`SELECT "id" FROM "Category" ORDER BY "id" FOR SHARE`;
  await lockIds(tx, "Product", targets.map(row => row.productId), capture ? "UPDATE" : "SHARE");
  await lockIds(tx, "ProductVariant", targets.flatMap(row => row.variantId ? [row.variantId] : []), capture ? "UPDATE" : "SHARE");
  const result = await catalog(tx, targets);
  if (result.products.size !== refs.length || refs.some(ref => {
    const product = result.products.get(ref.id);
    return !product || product.storeId !== ref.storeId || product.store.ownerId !== ref.store.ownerId;
  })) reject("CHECKOUT_QUOTE_STALE", "Склад замовлення змінився. Перегляньте його знову.");
  return result;
}
export async function lockCart(tx: Tx, context: IdentityContext, cartId: string, itemIds: string[]) {
  await tx.$queryRaw`SELECT "id" FROM "Cart" WHERE "id" = ${cartId}::uuid AND "userId" = ${context.actorId}::uuid FOR UPDATE`;
  const cart = await tx.cart.findFirst({ where: { id: cartId, userId: context.actorId } });
  if (!cart) reject("CHECKOUT_QUOTE_STALE", "Потрібно ще раз переглянути кошик.");
  const owned = await tx.cartItem.findMany({ where: { cartId, id: { in: itemIds } }, select: { id: true } });
  await lockIds(tx, "CartItem", owned.map(row => row.id));
  await identity(tx, context);
  return cart;
}
export function canAdvance(version: number, cart = false) {
  if (version >= 2147483647) reject(cart ? "CART_VERSION_LIMIT_REACHED" : "VERSION_LIMIT_REACHED", "Досягнуто межі змін цього запису.");
}
export async function commission(tx: Tx) {
  await tx.$queryRaw`SELECT "id" FROM "PlatformSetting" WHERE "key" = 'commissionRateBps' FOR SHARE`;
  const setting = await tx.platformSetting.findUnique({ where: { key: "commissionRateBps" } });
  if (!setting || typeof setting.value !== "number" || !Number.isInteger(setting.value) || setting.value < 0 || setting.value > 10000)
    throw new ApiError(503, "COMMISSION_NOT_CONFIGURED", "Оформлення тимчасово недоступне: комісію не налаштовано.");
  return { settingId: setting.id, version: setting.version, rateBps: setting.value };
}
