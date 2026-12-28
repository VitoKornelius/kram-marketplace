import { Prisma } from "../generated/prisma/client.js";
import type { FavoriteItem } from "@marketplace/shared";
import { db } from "../db.js";
import { ApiError } from "../errors.js";
import { variantPrices } from "../products/pricing.js";
import { uuidInput } from "../products/validation.js";
import { categoryNavigationStatement, catalogProjectionStatement, catalogStatements, collectionHasVisibleProductsStatement,
  collectionVisibilityStatement, favoriteProjectionStatement, visibleProductIdsStatement } from "./query.js";
import { invalidCatalog } from "./validation.js";
import type { CatalogCard, CatalogProjectionOptions, CatalogQuery, CatalogResult, CategoryLink, CollectionVisibility, FavoriteProjectionQuery } from "./types.js";

type CategoryRow = CategoryLink & { parentId: string | null; status: string; sortOrder: number };
type CardRow = {
  id: string; name: string; slug: string; hasVariants: boolean; currency: "UAH";
  storeId: string; storeName: string; storeSlug: string;
  categoryId: string; categoryName: string; categoryPath: string;
  minMinor: bigint | null; maxMinor: bigint | null; available: boolean;
  matchingVariantCount: number; matchingInStockVariantCount: number;
  representativeVariantId: string | null; representativeRegularMinor: bigint | null; representativeStockQuantity: number | null;
  imageId: string | null; fileId: string | null; altText: string | null; publishedAt: Date | null;
  rating: Prisma.Decimal | null; reviewCount: number; storeRating: Prisma.Decimal | null; storeReviewCount: number;
};
const missing = () => new ApiError(404, "RESOURCE_NOT_FOUND", "Категорію, магазин або добірку не знайдено.");
const link = (row: CategoryRow): CategoryLink => ({ id: row.id, name: row.name, path: row.path });

async function contextAndSchema(tx: Prisma.TransactionClient, query: CatalogQuery): Promise<CatalogResult["context"]> {
  if (query.collectionId && !query.storeId) invalidCatalog("Для добірки потрібно вказати магазин.");
  const categories: CategoryRow[] = await tx.category.findMany({
    select: { id: true, parentId: true, name: true, path: true, status: true, sortOrder: true },
    orderBy: [{ sortOrder: "asc" }, { id: "asc" }],
  });
  const byId = new Map(categories.map(row => [row.id, row]));
  const byParent = new Map<string | null, CategoryRow[]>();
  for (const row of categories) {
    const siblings = byParent.get(row.parentId) ?? [];
    siblings.push(row); byParent.set(row.parentId, siblings);
  }
  // Traverse actual parent relations; paths are public addresses, not ancestry keys.
  const reachable = (byParent.get(null) ?? []).filter(row => row.status === "ACTIVE");
  const visible = new Set(reachable.map(row => row.id));
  for (let index = 0; index < reachable.length; index++) {
    for (const child of byParent.get(reachable[index]!.id) ?? []) {
      if (child.status === "ACTIVE" && !visible.has(child.id)) { visible.add(child.id); reachable.push(child); }
    }
  }
  const selected = query.categoryId ? byId.get(query.categoryId) : undefined;
  if (query.categoryId && (!selected || !visible.has(selected.id))) throw missing();
  const isLeaf = selected ? !byParent.has(selected.id) : false;
  if (query.attributes.length && (!selected || !isLeaf)) invalidCatalog("Характеристики доступні лише для явно обраної кінцевої категорії.");
  const breadcrumbs: CategoryLink[] = [];
  for (let current = selected; current; current = current.parentId ? byId.get(current.parentId) : undefined) breadcrumbs.unshift(link(current));

  const store = query.storeId ? await tx.store.findFirst({
    where: { id: query.storeId, status: "ACTIVE", owner: { status: "ACTIVE" } },
    select: { id: true, name: true, slug: true },
  }) : null;
  if (query.storeId && !store) throw missing();
  const collection = query.collectionId ? await tx.collection.findFirst({
    where: { id: query.collectionId, storeId: query.storeId!, status: "ACTIVE" },
    select: { id: true, name: true, slug: true },
  }) : null;
  if (query.collectionId && !collection) throw missing();
  if (collection) {
    // Scope existence is independent of search, category and offer filters.
    // A nonempty collection with no filtered matches still returns an empty page.
    const rows = await tx.$queryRaw<{ visible: boolean }[]>(collectionHasVisibleProductsStatement(query.storeId!, collection.id));
    if (!rows[0]?.visible) throw missing();
  }

  if (query.attributes.length) {
    const optionIds = query.attributes.flatMap(filter => filter.kind === "options" ? filter.optionIds : []);
    // One SELECT validates all requested fields and active owned option IDs.
    const options = optionIds.length ? Prisma.sql`option."id" IN (${Prisma.join(optionIds.map(id => Prisma.sql`${id}::uuid`))})` : Prisma.sql`FALSE`;
    const rows = await tx.$queryRaw<{ id: string; type: string; optionId: string | null }[]>(Prisma.sql`
      SELECT attribute."id", attribute."type"::text AS "type", option."id" AS "optionId"
      FROM "CategoryAttribute" attribute
      LEFT JOIN "CategoryAttributeOption" option ON option."attributeId" = attribute."id" AND option."isActive" AND ${options}
      WHERE attribute."categoryId" = ${query.categoryId}::uuid AND attribute."status" = 'ACTIVE' AND attribute."filterable"
        AND attribute."id" IN (${Prisma.join(query.attributes.map(filter => Prisma.sql`${filter.attributeId}::uuid`))})`);
    for (const filter of query.attributes) {
      const matching = rows.filter(row => row.id === filter.attributeId), attribute = matching[0];
      if (!attribute) invalidCatalog("Характеристика недоступна, не є фільтром або належить іншій категорії.");
      if (filter.kind === "options") {
        if (attribute.type !== "SELECT" && attribute.type !== "MULTISELECT") invalidCatalog("Ця характеристика не приймає список опцій.");
        const activeOptions = new Set(matching.map(row => row.optionId));
        if (filter.optionIds.some(id => !activeOptions.has(id))) invalidCatalog("Опція недоступна або належить іншій характеристиці.");
      } else if (attribute.type !== (filter.kind === "number" ? "NUMBER" : filter.kind === "text" ? "TEXT" : "BOOLEAN")) invalidCatalog("Тип фільтра не відповідає характеристиці.");
    }
  }
  const navigationCounts = await tx.$queryRaw<{ id: string; count: number }[]>(categoryNavigationStatement(query));
  const countById = new Map(navigationCounts.map(row => [row.id, row.count]));
  return {
    categoryNavigation: reachable.filter(row => (countById.get(row.id) ?? 0) > 0)
      .map(row => ({ ...link(row), count: countById.get(row.id)! })),
    category: selected ? { ...link(selected), isLeaf } : null,
    breadcrumbs,
    children: (byParent.get(selected?.id ?? null) ?? []).filter(row => visible.has(row.id)).map(link),
    store, collection,
  };
}

function card(row: CardRow): CatalogCard {
  const discountPercent = row.minMinor !== null && row.representativeRegularMinor !== null
    ? variantPrices({ priceMinor: row.representativeRegularMinor, salePriceMinor: row.minMinor },
      { priceOverrideMinor: null, salePriceOverrideMinor: null }).discountPercent
    : null;
  return {
    id: row.id, name: row.name, slug: row.slug, hasVariants: row.hasVariants, currency: row.currency,
    store: { id: row.storeId, name: row.storeName, slug: row.storeSlug,
      rating: row.storeRating === null ? null : Number(row.storeRating.toFixed(2)), reviewCount: row.storeReviewCount },
    category: { id: row.categoryId, name: row.categoryName, path: row.categoryPath },
    image: row.imageId && row.fileId ? { id: row.imageId, url: `/api/v1/media/${row.fileId}`, altText: row.altText } : null,
    rating: row.rating === null ? null : Number(row.rating.toFixed(2)), reviewCount: row.reviewCount,
    availability: row.available ? "IN_STOCK" : "OUT_OF_STOCK",
    price: {
      minMinor: row.minMinor?.toString() ?? null, maxMinor: row.maxMinor?.toString() ?? null,
      isFrom: row.minMinor !== null && row.maxMinor !== null && row.minMinor !== row.maxMinor,
      representativeVariantId: row.representativeVariantId,
      representativeRegularMinor: row.representativeRegularMinor?.toString() ?? null,
      representativeStockQuantity: row.representativeStockQuantity, discountPercent,
    },
    matchingVariantCount: row.matchingVariantCount, matchingInStockVariantCount: row.matchingInStockVariantCount,
    publishedAt: row.publishedAt?.toISOString() ?? null,
  };
}

/**
 * Scope adapters pass their normalized query and shared RepeatableRead transaction.
 * At most seven SELECTs: category tree, optional store/collection/visibility/schema,
 * count and page with image hydration. Counts never depend on card/variant count.
 */
export async function listCatalogInTx(tx: Prisma.TransactionClient, query: CatalogQuery): Promise<CatalogResult> {
  const context = await contextAndSchema(tx, query);
  const statements = catalogStatements(query);
  const totals = await tx.$queryRaw<{ total: bigint }[]>(statements.count);
  const rows = await tx.$queryRaw<CardRow[]>(statements.page);
  const total = Number(totals[0]!.total);
  return { query, items: rows.map(card), pagination: { page: query.page, pageSize: 24, total, totalPages: Math.ceil(total / 24) }, context };
}

export async function listCatalog(query: CatalogQuery): Promise<CatalogResult> {
  return db.$transaction(tx => listCatalogInTx(tx, query),
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, maxWait: 5000, timeout: 30000 });
}

function normalizedId(value: string): string {
  const parsed = uuidInput.safeParse(value);
  if (!parsed.success) invalidCatalog("Некоректний ідентифікатор джерела каталогу.");
  return parsed.data;
}

function boundedIds(values: string[], maximum: number): string[] {
  if (!Array.isArray(values) || values.length > maximum) invalidCatalog(`Дозволено щонайбільше ${maximum} ідентифікаторів джерела каталогу.`);
  return [...new Set(values.map(normalizedId))];
}

/** Server-only card projection; all candidates pass the ordinary catalog composer. */
export async function projectCatalogInTx(tx: Prisma.TransactionClient, query: CatalogQuery,
  options: CatalogProjectionOptions = {}): Promise<CatalogCard[]> {
  const limit = options.limit ?? 24;
  if (!Number.isInteger(limit) || limit < 1 || limit > 24) invalidCatalog("Кількість карток має бути від 1 до 24.");
  if (options.order !== undefined && options.order !== "CATALOG" && options.order !== "MANUAL") invalidCatalog("Невідомий порядок карток.");
  if (options.order === "MANUAL" && options.productIds === undefined) invalidCatalog("Ручний порядок потребує списку товарів.");
  const productIds = options.productIds === undefined ? undefined : boundedIds(options.productIds, 500);
  await contextAndSchema(tx, query);
  if (productIds?.length === 0) return [];
  const rows = await tx.$queryRaw<CardRow[]>(catalogProjectionStatement(query, { productIds, limit, order: options.order }));
  return rows.map(card);
}

/** A single bounded page query; visibility, pricing, ratings and card DTO stay in Catalog. */
export async function projectFavoritePageInTx(tx: Prisma.TransactionClient, query: CatalogQuery,
  favorites: FavoriteProjectionQuery): Promise<FavoriteItem<CatalogCard>[]> {
  type FavoriteRow = { favoriteProductId: string; favoriteAddedAtMillis: number } &
    ({ id: null } | CardRow);
  const rows = await tx.$queryRaw<FavoriteRow[]>(favoriteProjectionStatement(query, favorites));
  return rows.map(row => {
    const membership = { productId: row.favoriteProductId, addedAt: new Date(row.favoriteAddedAtMillis).toISOString() };
    return row.id === null ? { ...membership, state: "UNAVAILABLE", product: null }
      : { ...membership, state: "PUBLIC", product: card(row) };
  });
}

/** One query for up to 500 selected products; missing/foreign/unavailable IDs are absent. */
export async function visibleProductIdsInTx(tx: Prisma.TransactionClient, storeId: string, productIds: string[]): Promise<Set<string>> {
  const ids = boundedIds(productIds, 500), scope = normalizedId(storeId);
  if (!ids.length) return new Set();
  const rows = await tx.$queryRaw<{ id: string }[]>(visibleProductIdsStatement(scope, ids));
  return new Set(rows.map(row => row.id));
}

/**
 * One query for a list page (100) plus all design references (200).
 * Own inactive collections retain seller-visible membership counts; public callers
 * must additionally require ACTIVE collection status. Missing/foreign IDs get zeros.
 */
export async function collectionVisibilityInTx(tx: Prisma.TransactionClient, storeId: string,
  collectionIds: string[]): Promise<Map<string, CollectionVisibility>> {
  const ids = boundedIds(collectionIds, 300), scope = normalizedId(storeId);
  const result = new Map<string, CollectionVisibility>(ids.map(id => [id,
    { visibleProductCount: 0, suggestedCategoryId: null, image: null }]));
  if (!ids.length) return result;
  const rows = await tx.$queryRaw<{
    collectionId: string; visibleProductCount: bigint; suggestedCategoryId: string | null;
    fileId: string | null; altText: string | null;
  }[]>(collectionVisibilityStatement(scope, ids));
  for (const row of rows) result.set(row.collectionId, {
    visibleProductCount: Number(row.visibleProductCount), suggestedCategoryId: row.suggestedCategoryId,
    image: row.fileId ? { url: `/api/v1/media/${row.fileId}`, altText: row.altText } : null,
  });
  return result;
}
