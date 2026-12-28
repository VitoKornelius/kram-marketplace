import type { FavoriteItem, FavoriteList, FavoriteMutationResult, FavoriteSummary } from "@marketplace/shared";
import { Prisma } from "../generated/prisma/client.js";
import { db } from "../db.js";
import { ApiError } from "../errors.js";
import { identity, lockUsers, type IdentityContext } from "../checkout/locks.js";
import { productVisibilityReason } from "../products/visibility.js";
import { projectCatalogInTx, projectFavoritePageInTx } from "../catalog/service.js";
import type { CatalogCard, CatalogQuery } from "../catalog/types.js";
import type { FavoriteQuery } from "./validation.js";

const publicQuery: CatalogQuery = { q: null, categoryId: null, storeId: null, collectionId: null,
  priceFromMinor: null, priceToMinor: null, inStock: false, sale: false, productRatingMin: null,
  storeRatingMin: null, sort: "newest", page: 1, attributes: [] };
const readOptions = { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, maxWait: 5000, timeout: 30000 };

export async function listFavorites(context: IdentityContext, query: FavoriteQuery): Promise<FavoriteList<CatalogCard>> {
  return db.$transaction(async tx => {
    await identity(tx, context);
    const count = await tx.favorite.count({ where: { userId: context.actorId } });
    let items: FavoriteItem<CatalogCard>[];
    if (query.sort === "recent") {
      // OFFSET stays bigint rather than Prisma's int32 skip; epoch avoids raw
      // timestamptz decoding changing the instant under a non-UTC DB session.
      const rows = await tx.$queryRaw<{ productId: string; addedAtMillis: number }[]>(Prisma.sql`
        SELECT "productId", (EXTRACT(EPOCH FROM "createdAt") * 1000)::double precision AS "addedAtMillis"
        FROM "Favorite" WHERE "userId" = ${context.actorId}::uuid
        ORDER BY "createdAt" DESC, "productId" ASC LIMIT 24 OFFSET ${(query.page - 1) * 24}::bigint`);
      const cards = rows.length ? await projectCatalogInTx(tx, publicQuery, { productIds: rows.map(row => row.productId) }) : [];
      const byId = new Map(cards.map(card => [card.id, card]));
      // Catalog intentionally groups stock first. Favorite recent order is its own timestamp order.
      items = rows.map(row => {
        const product = byId.get(row.productId);
        const membership = { productId: row.productId, addedAt: new Date(row.addedAtMillis).toISOString() };
        return product ? { ...membership, state: "PUBLIC", product } : { ...membership, state: "UNAVAILABLE", product: null };
      });
    } else {
      items = await projectFavoritePageInTx(tx, publicQuery, { actorId: context.actorId, ...query, sort: query.sort });
    }
    return { items, pagination: { page: query.page, pageSize: 24, total: count, totalPages: Math.ceil(count / 24) }, count, sort: query.sort };
  }, readOptions);
}

export async function favoriteSummary(context: IdentityContext, productIds: string[]): Promise<FavoriteSummary> {
  return db.$transaction(async tx => {
    await identity(tx, context);
    const count = await tx.favorite.count({ where: { userId: context.actorId } });
    const rows = productIds.length ? await tx.favorite.findMany({ where: { userId: context.actorId, productId: { in: productIds } },
      select: { productId: true } }) : [];
    const saved = new Set(rows.map(row => row.productId));
    return { count, savedProductIds: productIds.filter(id => saved.has(id)) };
  }, readOptions);
}

export async function setFavorite(context: IdentityContext, productId: string, present: boolean): Promise<FavoriteMutationResult> {
  return db.$transaction(async tx => {
    // A per-actor lock orders opposite operations and makes the returned count consistent.
    // lockUsers rechecks ACTIVE status and session expiry/revocation using database time after waiting.
    await lockUsers(tx, context);
    if (present) {
      const existing = await tx.favorite.findUnique({ where: { userId_productId: { userId: context.actorId, productId } }, select: { id: true } });
      if (!existing) {
        const product = await tx.product.findUnique({ where: { id: productId }, select: { publicationStatus: true, categoryId: true,
          store: { select: { status: true, owner: { select: { status: true } } } } } });
        const categories = product ? await tx.category.findMany({ select: { id: true, parentId: true, status: true } }) : [];
        if (!product || productVisibilityReason(product, categories))
          throw new ApiError(404, "RESOURCE_NOT_FOUND", "Товар не знайдено.");
        await tx.favorite.createMany({ data: [{ userId: context.actorId, productId }], skipDuplicates: true });
      }
    } else {
      await tx.favorite.deleteMany({ where: { userId: context.actorId, productId } });
    }
    return { productId, isFavorite: present, count: await tx.favorite.count({ where: { userId: context.actorId } }) };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, maxWait: 5000, timeout: 10000 });
}
