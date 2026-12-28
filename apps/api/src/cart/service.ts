import { randomUUID } from "node:crypto";
import type { CartAddInput, CartAddReceipt, CartMutationReceipt, CartQuantityInput, CartRemoveInput, CartSelectionInput } from "@marketplace/shared";
import { Prisma, type Cart, type CartItem } from "../generated/prisma/client.js";
import { db } from "../db.js";
import { ApiError } from "../errors.js";
import { runIdempotentOperation } from "../common/idempotency.js";
import { writeCartAdd } from "../analytics-events/writers.js";
import { assertCommerceAvailable, lockCommerceAdmission } from "../platform-settings/maintenance.js";
import { cartDTO, displaySnapshot, productInclude, variantInclude, targetState, type Catalog, type Target } from "./dto.js";

type Tx = Prisma.TransactionClient;
export type IdentityContext = { actorId: string; sessionId: string };
export type OperationContext = IdentityContext & { key: string; requestId: string };
const missing = () => new ApiError(404, "RESOURCE_NOT_FOUND", "Ресурс кошика не знайдено.");
function conflict(code: string, message: string): never { throw new ApiError(409, code, message); }
function version(cart: Cart, expected: number) {
  if (cart.version !== expected) conflict("VERSION_CONFLICT", "Кошик уже змінено. Оновіть його та повторіть дію.");
}
function canAdvance(cart: Cart) {
  if (cart.version >= 2147483647) conflict("CART_VERSION_LIMIT_REACHED", "Досягнуто межі змін цього кошика.");
}

async function identity(client: Pick<Tx, "user" | "authSession">, context: IdentityContext) {
  const actor = await client.user.findUnique({ where: { id: context.actorId }, select: { status: true } });
  if (!actor) throw new ApiError(401, "AUTH_REQUIRED", "Увійдіть до облікового запису.");
  if (actor.status !== "ACTIVE") throw new ApiError(403, "ACCOUNT_BLOCKED", "Обліковий запис заблоковано.");
  const session = await client.authSession.findFirst({ where: { id: context.sessionId, userId: context.actorId,
    revokedAt: null, expiresAt: { gt: new Date() } }, select: { id: true } });
  if (!session) throw new ApiError(401, "SESSION_EXPIRED", "Сесія завершилась. Увійдіть знову.");
}

async function lockIds(tx: Tx, table: "User" | "Store" | "Product" | "ProductVariant" | "CartItem", ids: string[], mode: "SHARE" | "NO KEY UPDATE" | "UPDATE") {
  const sorted = [...new Set(ids)].sort();
  if (!sorted.length) return;
  // Table and lock mode are closed server-only unions; all values stay SQL parameters.
  await tx.$queryRaw(Prisma.sql`SELECT "id" FROM ${Prisma.raw(`"${table}"`)}
    WHERE "id" IN (${Prisma.join(sorted.map(id => Prisma.sql`${id}::uuid`))}) ORDER BY "id" FOR ${Prisma.raw(mode)}`);
}

async function ensureCart(tx: Tx, actorId: string): Promise<Cart> {
  let cart = await tx.cart.findUnique({ where: { userId: actorId } });
  if (!cart) {
    await tx.$executeRaw`INSERT INTO "Cart" ("id", "userId", "version", "createdAt", "updatedAt")
      VALUES (${randomUUID()}::uuid, ${actorId}::uuid, 1, clock_timestamp(), clock_timestamp())
      ON CONFLICT ("userId") DO NOTHING`;
    cart = await tx.cart.findUnique({ where: { userId: actorId } });
  }
  if (!cart) throw new Error("Cart identity was not established");
  return cart;
}

async function lockedCart(tx: Tx, context: IdentityContext, itemIds: string[] = []) {
  const found = await ensureCart(tx, context.actorId);
  await tx.$queryRaw`SELECT "id" FROM "Cart" WHERE "id" = ${found.id}::uuid FOR UPDATE`;
  if (itemIds.length) {
    const owned = await tx.cartItem.findMany({ where: { id: { in: itemIds }, cartId: found.id }, select: { id: true } });
    await lockIds(tx, "CartItem", owned.map(row => row.id), "UPDATE");
  }
  // Session expiry can occur while queued on catalog/cart locks.
  await identity(tx, context);
  return tx.cart.findUniqueOrThrow({ where: { id: found.id } });
}

async function catalog(tx: Tx, targets: Target[]): Promise<Catalog> {
  const productIds = [...new Set(targets.map(row => row.productId))];
  const variantIds = [...new Set(targets.flatMap(row => row.variantId ? [row.variantId] : []))];
  const products = await tx.product.findMany({ where: { id: { in: productIds } }, include: productInclude });
  const variants = await tx.productVariant.findMany({ where: { id: { in: variantIds } }, include: variantInclude });
  const categories = await tx.category.findMany({ select: { id: true, parentId: true, status: true } });
  return { products: new Map(products.map(row => [row.id, row])), variants: new Map(variants.map(row => [row.id, row])), categories };
}

/** Read discovery is not eligibility. Acquire the complete parent order before rereading any commercial fields. */
async function lockCatalog(tx: Tx, context: IdentityContext, targets: Target[]): Promise<Catalog> {
  const productIds = [...new Set(targets.map(row => row.productId))].sort();
  const refs = await tx.product.findMany({ where: { id: { in: productIds } },
    select: { id: true, storeId: true, store: { select: { ownerId: true } } } });
  await lockIds(tx, "User", [context.actorId, ...refs.map(row => row.store.ownerId)], "NO KEY UPDATE");
  const maintenanceMode = await lockCommerceAdmission(tx);
  await identity(tx, context);
  assertCommerceAvailable(maintenanceMode);
  await lockIds(tx, "Store", refs.map(row => row.storeId), "SHARE");
  const currentRefs = await tx.product.findMany({ where: { id: { in: productIds } },
    select: { id: true, storeId: true, categoryId: true, store: { select: { ownerId: true } } } });
  if (refs.length !== currentRefs.length || currentRefs.some(row => {
    const old = refs.find(value => value.id === row.id);
    return !old || row.storeId !== old.storeId || row.store.ownerId !== old.store.ownerId;
  })) conflict("VERSION_CONFLICT", "Товар змінено. Оновіть кошик.");
  await tx.$queryRaw`SELECT "id" FROM "Category" ORDER BY "id" FOR SHARE`;
  await lockIds(tx, "Product", productIds, "SHARE");
  await lockIds(tx, "ProductVariant", targets.flatMap(row => row.variantId ? [row.variantId] : []), "SHARE");
  const result = await catalog(tx, targets);
  if (result.products.size !== currentRefs.length) conflict("VERSION_CONFLICT", "Товар змінено. Оновіть кошик.");
  for (const ref of currentRefs) {
    const product = result.products.get(ref.id);
    if (!product || product.storeId !== ref.storeId || product.categoryId !== ref.categoryId
      || product.store.ownerId !== ref.store.ownerId) conflict("VERSION_CONFLICT", "Товар змінено. Оновіть кошик.");
  }
  return result;
}

async function actorLock(tx: Tx, context: IdentityContext) {
  await lockIds(tx, "User", [context.actorId], "NO KEY UPDATE");
  await identity(tx, context);
}

async function preflight(context: OperationContext, ids: string[]) {
  await identity(db, context);
  if (!ids.length) return;
  const existing = await db.cartItem.findMany({ where: { id: { in: ids } }, select: { cart: { select: { userId: true } } } });
  if (existing.some(row => row.cart.userId !== context.actorId)) throw missing();
  // Missing rows stay eligible for an actor-scoped receipt replay (notably DELETE).
}

function operation(context: OperationContext, scope: string, payload: unknown,
  execute: (tx: Tx, claim: { recordId: string }) => Promise<{ status: number; body: { data: CartMutationReceipt } }>) {
  return runIdempotentOperation({ actorUserId: context.actorId, scope, key: context.key,
    requestId: context.requestId, payload, execute });
}

function eligible(target: Target, quantity: number, source: Catalog, newTarget = false) {
  const state = targetState(target, quantity, source);
  if (!state.current) {
    if (newTarget) throw missing();
    conflict("CART_ITEM_UNAVAILABLE", "Товар зараз недоступний. Його можна зняти з вибору або видалити.");
  }
  if (state.reason === "AMOUNT_LIMIT_EXCEEDED") conflict("CART_AMOUNT_LIMIT_EXCEEDED", "Сума рядка перевищує допустиму межу. Зменште кількість.");
  if (state.reason === "OUT_OF_STOCK") conflict("CART_ITEM_UNAVAILABLE", "Товару зараз немає в наявності.");
  if (state.reason === "INSUFFICIENT_STOCK") conflict("INSUFFICIENT_STOCK", "Недостатньо товару для цієї кількості.");
  return state;
}

async function ownedItems(tx: Tx, cartId: string, ids: string[]): Promise<CartItem[]> {
  const rows = await tx.cartItem.findMany({ where: { cartId, id: { in: ids } }, orderBy: { id: "asc" } });
  if (rows.length !== ids.length) throw missing();
  return rows;
}

function sameTargets(rows: CartItem[], discovered: CartItem[]) {
  if (rows.some(row => {
    const previous = discovered.find(value => value.id === row.id);
    return !previous || previous.productId !== row.productId || previous.variantId !== row.variantId || previous.cartId !== row.cartId;
  })) conflict("VERSION_CONFLICT", "Рядок кошика змінено. Оновіть кошик.");
}

async function finish(tx: Tx, cart: Cart, changed: boolean, affectedItemIds: string[]): Promise<CartMutationReceipt> {
  const updated = changed ? await tx.cart.update({ where: { id: cart.id }, data: { version: { increment: 1 } } }) : cart;
  return { cartId: cart.id, version: updated.version, changed, affectedItemIds: [...affectedItemIds].sort() };
}

export async function getCart(context: IdentityContext) {
  // Finish the ReadCommitted insert before taking a RepeatableRead snapshot: a concurrent
  // ON CONFLICT winner must be visible even if another first GET/add created it.
  const cartId = await db.$transaction(async tx => {
    await identity(tx, context);
    const existing = await tx.cart.findUnique({ where: { userId: context.actorId }, select: { id: true } });
    if (existing) return existing.id;
    await actorLock(tx, context);
    return (await ensureCart(tx, context.actorId)).id;
  }, { isolationLevel: "ReadCommitted", maxWait: 2_000, timeout: 5_000 });
  return db.$transaction(async tx => {
    await tx.$executeRaw`SET TRANSACTION READ ONLY`;
    await identity(tx, context);
    const cart = await tx.cart.findUniqueOrThrow({ where: { id: cartId } });
    const items = await tx.cartItem.findMany({ where: { cartId }, orderBy: [{ addedAt: "asc" }, { id: "asc" }], take: 200 });
    return cartDTO(cart, items, await catalog(tx, items), new Date());
  }, { isolationLevel: "RepeatableRead", maxWait: 2_000, timeout: 10_000 });
}

export async function addItem(context: OperationContext, input: CartAddInput) {
  await preflight(context, []);
  return operation(context, "CART_ADD", input, async (tx, claim) => {
    const source = await lockCatalog(tx, context, [input]);
    // Validate target identity/visibility before acquiring Cart; quantity is checked after merge.
    const initial = targetState(input, input.quantity, source);
    if (!initial.current) throw missing();
    const cart = await lockedCart(tx, context);
    const itemKey = input.variantId ? `variant:${input.variantId}` : `product:${input.productId}`;
    const existing = await tx.cartItem.findUnique({ where: { cartId_itemKey: { cartId: cart.id, itemKey } } });
    if (existing) await lockIds(tx, "CartItem", [existing.id], "UPDATE");
    const quantity = (existing?.quantity ?? 0) + input.quantity;
    if (quantity > 2147483647) conflict("INSUFFICIENT_STOCK", "Недостатньо товару для цієї кількості.");
    const state = eligible(input, quantity, source, true);
    if (!existing && await tx.cartItem.count({ where: { cartId: cart.id } }) >= 200)
      conflict("CART_LIMIT_REACHED", "У кошику може бути не більше 200 різних товарів або варіантів.");
    canAdvance(cart);
    const item = existing ? await tx.cartItem.update({ where: { id: existing.id }, data: { quantity } })
      : await tx.cartItem.create({ data: { cartId: cart.id, productId: input.productId, variantId: input.variantId,
        itemKey, quantity, isSelected: true, addedUnitPriceMinor: state.effective!,
        displaySnapshot: displaySnapshot(state.product!, state.variant) } });
    const receipt: CartAddReceipt = { ...await finish(tx, cart, true, [item.id]), itemId: item.id,
      quantity: item.quantity, isSelected: item.isSelected, created: !existing };
    await writeCartAdd(tx, context, { operationId: claim.recordId, storeId: state.product!.storeId,
      productId: item.productId, variantId: item.variantId, cartItemId: item.id, quantity: input.quantity });
    return { status: existing ? 200 : 201, body: { data: receipt } };
  });
}

export async function setQuantity(context: OperationContext, itemId: string, input: CartQuantityInput) {
  await preflight(context, [itemId]);
  return operation(context, "CART_SET_QUANTITY", { itemId, ...input }, async tx => {
    const discovered = await tx.cartItem.findMany({ where: { id: itemId, cart: { userId: context.actorId } } });
    const source = await lockCatalog(tx, context, discovered);
    const cart = await lockedCart(tx, context, [itemId]);
    version(cart, input.expectedVersion);
    const rows = await ownedItems(tx, cart.id, [itemId]); sameTargets(rows, discovered);
    const item = rows[0]!;
    eligible(item, input.quantity, source);
    const changed = item.quantity !== input.quantity;
    if (changed) { canAdvance(cart); await tx.cartItem.update({ where: { id: itemId }, data: { quantity: input.quantity } }); }
    return { status: 200, body: { data: await finish(tx, cart, changed, [itemId]) } };
  });
}

export async function removeItem(context: OperationContext, itemId: string, input: CartRemoveInput) {
  await preflight(context, [itemId]);
  return operation(context, "CART_REMOVE", { itemId, ...input }, async tx => {
    await actorLock(tx, context);
    const maintenanceMode = await lockCommerceAdmission(tx);
    await identity(tx, context);
    assertCommerceAvailable(maintenanceMode);
    const cart = await lockedCart(tx, context, [itemId]);
    version(cart, input.expectedVersion);
    await ownedItems(tx, cart.id, [itemId]);
    canAdvance(cart);
    await tx.cartItem.delete({ where: { id: itemId } });
    return { status: 200, body: { data: await finish(tx, cart, true, [itemId]) } };
  });
}

export async function setSelection(context: OperationContext, input: CartSelectionInput) {
  await preflight(context, input.cartItemIds);
  return operation(context, "CART_SELECTION", input, async tx => {
    let source: Catalog | undefined, discovered: CartItem[] = [];
    if (input.isSelected) {
      discovered = await tx.cartItem.findMany({ where: { id: { in: input.cartItemIds }, cart: { userId: context.actorId } } });
      source = await lockCatalog(tx, context, discovered);
    } else {
      await actorLock(tx, context);
      const maintenanceMode = await lockCommerceAdmission(tx);
      await identity(tx, context);
      assertCommerceAvailable(maintenanceMode);
    }
    const cart = await lockedCart(tx, context, input.cartItemIds);
    version(cart, input.expectedVersion);
    const rows = await ownedItems(tx, cart.id, input.cartItemIds);
    if (source) { sameTargets(rows, discovered); for (const row of rows) eligible(row, row.quantity, source); }
    const changed = rows.some(row => row.isSelected !== input.isSelected);
    if (changed) {
      canAdvance(cart);
      await tx.cartItem.updateMany({ where: { id: { in: rows.filter(row => row.isSelected !== input.isSelected).map(row => row.id) }, cartId: cart.id },
        data: { isSelected: input.isSelected } });
    }
    return { status: 200, body: { data: await finish(tx, cart, changed, input.cartItemIds) } };
  });
}
