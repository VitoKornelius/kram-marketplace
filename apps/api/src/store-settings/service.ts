import type { PatchStoreSettingsInput, StoreSettingsDTO, StoreSettingsRead, StoreSettingsReceipt } from "@marketplace/shared";
import { Prisma, type Store } from "../generated/prisma/client.js";
import { db } from "../db.js";
import { ApiError } from "../errors.js";
import { activeAncestors } from "../categories/tree.js";
import { canAdvance, dbNow, identity, lockIds, type IdentityContext, type OperationContext, type Tx } from "../checkout/locks.js";
import { runIdempotentOperation } from "../common/idempotency.js";

const missing = () => new ApiError(404, "RESOURCE_NOT_FOUND", "Магазин або зображення не знайдено.");
const inactive = () => new ApiError(403, "STORE_NOT_ACTIVE", "Налаштування доступні власнику активного магазину.");
const logoPath = (id: string) => `/api/v1/store-media/${id}`;
function logoId(url: string | null): string | null {
  return url?.match(/^\/api\/v1\/store-media\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/)?.[1] ?? null;
}
async function currentStore(tx: Pick<Tx, "user" | "authSession" | "$queryRaw" | "store">, context: IdentityContext) {
  await identity(tx, context);
  const store = await tx.store.findUnique({ where: { ownerId: context.actorId } });
  if (!store) throw missing();
  if (store.status !== "ACTIVE") throw inactive();
  return store;
}
async function storeSettingsDTO(tx: Pick<Tx, "storefrontMedia">, store: Store): Promise<StoreSettingsDTO> {
  const mediaId = logoId(store.logoUrl);
  const asset = mediaId ? await tx.storefrontMedia.findFirst({ where: { id: mediaId, storeId: store.id,
    ownerUserId: store.ownerId, deletedAt: null }, select: { id: true } }) : null;
  return { id: store.id, name: store.name, slug: store.slug, shortDescription: store.shortDescription,
    description: store.description, primaryCategoryId: store.primaryCategoryId, lowStockThreshold: store.lowStockThreshold,
    logoMediaId: asset?.id ?? null, logoUrl: asset ? logoPath(asset.id) : null,
    status: "ACTIVE", version: store.version, updatedAt: store.updatedAt.toISOString() };
}
export function getStoreSettings(context: IdentityContext): Promise<StoreSettingsRead> {
  return db.$transaction(async tx => {
    await tx.$executeRaw`SET TRANSACTION READ ONLY`;
    return { store: await storeSettingsDTO(tx, await currentStore(tx, context)) };
  }, { isolationLevel: "RepeatableRead", maxWait: 2000, timeout: 10000 });
}
async function requireCategory(tx: Tx, categoryId: string | null | undefined) {
  if (categoryId == null) return;
  // The public category tree also requires active ancestors. Lock the same complete
  // category order used by catalog writers before checking this visible identity.
  await tx.$queryRaw`SELECT id FROM "Category" ORDER BY id FOR SHARE`;
  const categories = await tx.category.findMany({ select: { id: true, parentId: true, status: true } });
  const category = categories.find(row => row.id === categoryId);
  if (!category || category.status !== "ACTIVE" || !activeAncestors(category, categories))
    throw new ApiError(400, "CATEGORY_UNAVAILABLE", "Оберіть доступну категорію або залиште поле порожнім.");
}
async function requireLogo(tx: Tx, store: Store, mediaId: string | null | undefined) {
  if (mediaId == null) return;
  await tx.$queryRaw`SELECT id FROM "StorefrontMedia" WHERE id = ${mediaId}::uuid AND "storeId" = ${store.id}::uuid FOR SHARE`;
  const asset = await tx.storefrontMedia.findFirst({ where: { id: mediaId, storeId: store.id,
    ownerUserId: store.ownerId, deletedAt: null }, select: { id: true } });
  if (!asset) throw missing();
}
export async function patchStoreSettings(context: OperationContext, input: PatchStoreSettingsInput) {
  // Current authorization applies to replay too; optimistic state checks apply only
  // to a new execution so a valid receipt survives later edits of the same store.
  const target = await currentStore(db, context);
  return runIdempotentOperation({ actorUserId: context.actorId, scope: "STORE_SETTINGS_UPDATE", key: context.key,
    requestId: context.requestId, payload: { storeId: target.id, ...input }, execute: async tx => {
      await lockIds(tx, "User", [context.actorId], "NO KEY UPDATE");
      await tx.$queryRaw`SELECT id FROM "Store" WHERE id = ${target.id}::uuid FOR UPDATE`;
      const store = await currentStore(tx, context);
      if (store.id !== target.id || store.ownerId !== context.actorId) throw missing();
      if (store.version !== input.expectedVersion) throw new ApiError(409, "VERSION_CONFLICT", "Налаштування магазину вже змінено. Оновіть сторінку.");
      await requireCategory(tx, input.primaryCategoryId);
      await requireLogo(tx, store, input.logoMediaId);
      await identity(tx, context);
      const { expectedVersion: _, logoMediaId, ...editable } = input;
      const fields = { ...editable, ...(logoMediaId !== undefined ? { logoUrl: logoMediaId === null ? null : logoPath(logoMediaId) } : {}) };
      const changed = Object.entries(fields).some(([key, value]) => store[key as keyof Store] !== value);
      const now = await dbNow(tx);
      let updated = store;
      if (changed) {
        canAdvance(store.version);
        try {
          updated = await tx.store.update({ where: { id: store.id }, data: { ...fields, version: { increment: 1 } } });
        } catch (error) {
          // The outer business savepoint rolls back an aborted unique-key statement
          // before recording this stable refusal, preserving key/hash semantics.
          if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002")
            throw new ApiError(409, "SLUG_ALREADY_EXISTS", "Ця адреса магазину вже зайнята. Оберіть іншу.");
          throw error;
        }
      }
      const data: StoreSettingsReceipt = { store: await storeSettingsDTO(tx, updated), changed, occurredAt: now.toISOString() };
      return { status: 200, body: { data } };
    } });
}
