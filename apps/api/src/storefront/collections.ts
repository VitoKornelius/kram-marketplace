import type { SellerCollection, SellerCollectionSummary, PublicCollection } from "@marketplace/shared";
import { z } from "zod";
import type { Collection } from "../generated/prisma/client.js";
import { Prisma } from "../generated/prisma/client.js";
import { collectionVisibilityInTx, visibleProductIdsInTx } from "../catalog/service.js";
import { conflict, expected, missing, operation, ownMedia, sellerStore, snapshot, type OperationContext, type Tx } from "./access.js";
import { collectionListInput, createCollectionInput, patchCollectionInput, collectionProductsInput, collectionActionInput } from "./validation.js";

type Visibility = Awaited<ReturnType<typeof collectionVisibilityInTx>>;
type CollectionWithMedia = Collection & { imageMedia: { id: string; deletedAt: Date | null } | null };
function collectionImage(row: CollectionWithMedia, metadata: Visibility, privateMedia: boolean) {
  if (row.imageMedia && row.imageMedia.deletedAt === null) return { url: `/api/v1/store-media/${row.imageMedia.id}${privateMedia ? "/private" : ""}`, altText: row.name };
  const fallback = metadata.get(row.id)?.image;
  return fallback ? { ...fallback, altText: fallback.altText ?? row.name } : null;
}
function summary(row: CollectionWithMedia, metadata: Visibility): SellerCollectionSummary {
  return { id: row.id, storeId: row.storeId, name: row.name, slug: row.slug, description: row.description,
    imageMediaId: row.imageMediaId, image: collectionImage(row, metadata, true), status: row.status, type: "MANUAL", version: row.version,
    visibleProductCount: metadata.get(row.id)?.visibleProductCount ?? 0, createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString() };
}
export function publicCollection(row: CollectionWithMedia, metadata: Visibility, privateMedia = false): PublicCollection {
  return { id: row.id, storeId: row.storeId, name: row.name, slug: row.slug, description: row.description,
    image: collectionImage(row, metadata, privateMedia), type: "MANUAL", visibleProductCount: metadata.get(row.id)?.visibleProductCount ?? 0,
    suggestedCategoryId: metadata.get(row.id)?.suggestedCategoryId ?? null };
}
async function load(tx: Tx, storeId: string, id: string, lock = false) {
  if (lock) await tx.$queryRaw`SELECT "id" FROM "Collection" WHERE "id" = ${id}::uuid AND "storeId" = ${storeId}::uuid FOR UPDATE`;
  const row = await tx.collection.findFirst({ where: { id, storeId }, include: { imageMedia: true } });
  if (!row) throw missing();
  return row;
}
async function dto(tx: Tx, row: CollectionWithMedia): Promise<SellerCollection> {
  const members = await tx.collectionProduct.findMany({ where: { collectionId: row.id }, orderBy: [{ position: "asc" }, { productId: "asc" }], include: { product: { select: { name: true } } } });
  const ids = members.map(item => item.productId);
  const metadata = await collectionVisibilityInTx(tx, row.storeId, [row.id]);
  const visible = await visibleProductIdsInTx(tx, row.storeId, ids);
  return { ...summary(row, metadata), productIds: ids, warnings: members.filter(item => !visible.has(item.productId)).map(item => ({
    productId: item.productId, productName: item.product.name, reason: "Товар зараз недоступний у публічному каталозі." })) };
}
async function uniqueSlug(tx: Tx, storeId: string, slug: string, id?: string) {
  if (await tx.collection.findFirst({ where: { storeId, slug, ...(id ? { id: { not: id } } : {}) }, select: { id: true } }))
    conflict("COLLECTION_SLUG_EXISTS", "Ця адреса добірки вже використовується у вашому магазині.");
}
export function listCollections(actorId: string, input: z.infer<typeof collectionListInput>) {
  return snapshot(async tx => {
    const store = await sellerStore(tx, actorId);
    const where: Prisma.CollectionWhereInput = { storeId: store.id, ...(input.status ? { status: input.status } : {}),
      ...(input.q ? { name: { contains: input.q.trim(), mode: "insensitive" } } : {}) };
    const total = await tx.collection.count({ where });
    const rows = await tx.collection.findMany({ where, orderBy: [{ updatedAt: "desc" }, { id: "asc" }],
      skip: (input.page - 1) * input.pageSize, take: input.pageSize, include: { imageMedia: true } });
    const metadata = await collectionVisibilityInTx(tx, store.id, rows.map(row => row.id));
    return { items: rows.map(row => summary(row, metadata)), pagination: { ...inputPagination(input), total, totalPages: Math.ceil(total / input.pageSize) } };
  });
}
export function inputPagination(input: { page: number; pageSize: number }) { return { page: input.page, pageSize: input.pageSize }; }
export function getCollection(actorId: string, id: string) {
  return snapshot(async tx => { const store = await sellerStore(tx, actorId); return dto(tx, await load(tx, store.id, id)); });
}
export function createCollection(context: OperationContext, input: z.infer<typeof createCollectionInput>) {
  return operation(context, "COLLECTION_CREATE", null, input, async (tx, store) => {
    await uniqueSlug(tx, store.id, input.slug);
    await ownMedia(tx, store.id, input.imageMediaId ? [input.imageMediaId] : [], true);
    const row = await tx.collection.create({ data: { ...input, storeId: store.id, type: "MANUAL", status: "INACTIVE", version: 1 }, include: { imageMedia: true } });
    return dto(tx, row);
  }, 201);
}
export function patchCollection(context: OperationContext, id: string, input: z.infer<typeof patchCollectionInput>) {
  return operation(context, "COLLECTION_PATCH", id, input, async (tx, store) => {
    const current = await load(tx, store.id, id, true); expected(current.version, input.expectedVersion);
    if (input.slug) await uniqueSlug(tx, store.id, input.slug, id);
    if (input.imageMediaId) await ownMedia(tx, store.id, [input.imageMediaId], true);
    const { expectedVersion: _, ...fields } = input;
    return dto(tx, await tx.collection.update({ where: { id }, data: { ...fields, version: { increment: 1 } }, include: { imageMedia: true } }));
  });
}
export function replaceCollectionProducts(context: OperationContext, id: string, input: z.infer<typeof collectionProductsInput>) {
  return operation(context, "COLLECTION_PRODUCTS", id, input, async (tx, store) => {
    const current = await load(tx, store.id, id, true); expected(current.version, input.expectedVersion);
    if (input.productIds.length) {
      await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "Product" WHERE "storeId" = ${store.id}::uuid AND "id" IN (${Prisma.join([...input.productIds].sort().map(id => Prisma.sql`${id}::uuid`))}) ORDER BY "id" FOR SHARE`);
      const count = await tx.product.count({ where: { id: { in: input.productIds }, storeId: store.id } });
      if (count !== input.productIds.length) throw missing();
    }
    await tx.collectionProduct.deleteMany({ where: { collectionId: id } });
    if (input.productIds.length) await tx.collectionProduct.createMany({ data: input.productIds.map((productId, position) => ({ collectionId: id, productId, position })) });
    return dto(tx, await tx.collection.update({ where: { id }, data: { version: { increment: 1 } }, include: { imageMedia: true } }));
  });
}
export function collectionAction(context: OperationContext, id: string, active: boolean, input: z.infer<typeof collectionActionInput>) {
  return operation(context, active ? "COLLECTION_ACTIVATE" : "COLLECTION_DEACTIVATE", id, input, async (tx, store) => {
    const current = await load(tx, store.id, id, true); expected(current.version, input.expectedVersion);
    if ((current.status === "ACTIVE") === active) conflict("STATUS_CONFLICT", "Добірка вже перебуває в цьому стані.");
    return dto(tx, await tx.collection.update({ where: { id }, data: { status: active ? "ACTIVE" : "INACTIVE", version: { increment: 1 } }, include: { imageMedia: true } }));
  });
}
