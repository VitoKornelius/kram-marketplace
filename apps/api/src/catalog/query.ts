import { Prisma } from "../generated/prisma/client.js";
import type { AttributeFilter, CatalogProjectionOptions, CatalogQuery, FavoriteProjectionQuery } from "./types.js";

// Match the JS whitespace normalization, including non-breaking and Unicode spaces.
const whitespace = "[[:space:]\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+";
function normalized(expression: Prisma.Sql): Prisma.Sql {
  return Prisma.sql`lower(btrim(regexp_replace(${expression}, ${whitespace}, ' ', 'g')))`;
}
export function escapeLikeLiteral(value: string): string { return value.replace(/[\\%_]/g, "\\$&"); }
function contains(expression: Prisma.Sql, pattern: string): Prisma.Sql {
  return Prisma.sql`${normalized(expression)} LIKE ${pattern} ESCAPE ${"\\"}`;
}
function and(parts: Prisma.Sql[]): Prisma.Sql { return parts.length ? Prisma.join(parts, " AND ") : Prisma.sql`TRUE`; }

function descriptionText(): Prisma.Sql {
  // Stored descriptions have already passed the product sanitizer. Keep block
  // boundaries while joining inline formatting, then decode its escaped text.
  let text = Prisma.sql`regexp_replace(regexp_replace(p."description", '</?(p|h2|h3|ul|ol|li|br)([[:space:]][^>]*)?/?>', ' ', 'gi'), '<[^>]*>', '', 'g')`;
  for (const [entity, plain] of [["&nbsp;", " "], ["&#160;", " "], ["&#xA0;", " "], ["&lt;", "<"], ["&gt;", ">"],
    ["&quot;", '"'], ["&#39;", "'"], ["&#x27;", "'"], ["&apos;", "'"], ["&amp;", "&"]]) {
    text = Prisma.sql`replace(${text}, ${entity}, ${plain})`;
  }
  return text;
}

function searchRelations(q: string | null): Prisma.Sql {
  if (!q) return Prisma.sql`searched_products AS (SELECT p.*, 0 AS "searchRank" FROM visible_products p)`;
  const escaped = escapeLikeLiteral(q), pattern = `%${escaped}%`;
  const number = Prisma.sql`CASE WHEN strpos(av."numberValue"::text, '.') > 0 THEN rtrim(rtrim(av."numberValue"::text, '0'), '.') ELSE av."numberValue"::text END`;
  // Search each relation as a set, then retain the minimum tier per product.
  // In particular, do not repeat a correlated attribute/search CASE for both
  // WHERE and SELECT: that evaluated thousands of identical metadata lookups.
  return Prisma.sql`search_attribute_values AS MATERIALIZED (
    SELECT av."id", av."productId", av."attributeId", av."textValue", av."numberValue", av."booleanValue",
      CASE WHEN a."slug" IN ('brand', 'model') THEN 2 ELSE 3 END AS "rank"
    FROM visible_products p
    JOIN "ProductAttributeValue" av ON av."productId" = p."id"
    JOIN "CategoryAttribute" a ON a."id" = av."attributeId" AND a."categoryId" = p."categoryId" AND a."status" = 'ACTIVE'
    LEFT JOIN "ProductOption" axis ON axis."productId" = p."id" AND axis."categoryAttributeId" = a."id"
    WHERE axis."id" IS NULL
  ), search_options AS MATERIALIZED (
    SELECT ao."id", a."id" AS "attributeId", a."categoryId",
      CASE WHEN a."slug" IN ('brand', 'model') THEN 2 ELSE 3 END AS "rank"
    FROM "CategoryAttributeOption" ao JOIN "CategoryAttribute" a ON a."id" = ao."attributeId" AND a."status" = 'ACTIVE'
    WHERE ao."isActive" AND ${contains(Prisma.sql`ao."label"`, pattern)}
  ), search_categories AS (
    SELECT DISTINCT c."id" FROM visible_categories c
    JOIN "Category" ancestor ON ancestor."id" = ANY(c."ancestorIds")
    WHERE ${contains(Prisma.sql`ancestor."name"`, pattern)}
  ), search_matches AS (
    SELECT p."id" AS "productId", CASE
      WHEN ${normalized(Prisma.sql`p."name"`)} LIKE ${`${escaped}%`} ESCAPE ${"\\"} THEN 0 ELSE 1 END AS "rank"
    FROM visible_products p WHERE ${contains(Prisma.sql`p."name"`, pattern)}
    UNION ALL
    SELECT av."productId", av."rank" FROM search_attribute_values av
    WHERE ${contains(Prisma.sql`av."textValue"`, pattern)} OR ${contains(number, pattern)}
      OR ${contains(Prisma.sql`av."booleanValue"::text`, pattern)}
      OR ${contains(Prisma.sql`CASE av."booleanValue" WHEN TRUE THEN 'Так' WHEN FALSE THEN 'Ні' END`, pattern)}
    UNION ALL
    SELECT av."productId", av."rank" FROM search_attribute_values av
    JOIN "ProductAttributeOptionSelection" selection ON selection."productAttributeValueId" = av."id"
    JOIN search_options ao ON ao."id" = selection."optionId" AND ao."attributeId" = av."attributeId"
    UNION ALL
    SELECT p."id", ao."rank" FROM visible_products p
    JOIN "ProductOption" po ON po."productId" = p."id"
    JOIN search_options ao ON ao."attributeId" = po."categoryAttributeId" AND ao."categoryId" = p."categoryId"
    JOIN "ProductOptionValue" pov ON pov."productOptionId" = po."id" AND pov."categoryAttributeOptionId" = ao."id"
    JOIN "ProductVariantOptionValue" selection ON selection."productOptionId" = po."id" AND selection."optionValueId" = pov."id"
    JOIN "ProductVariant" variant ON variant."id" = selection."variantId" AND variant."productId" = p."id" AND variant."isActive"
    UNION ALL
    SELECT p."id", 3 FROM visible_products p JOIN search_categories c ON c."id" = p."categoryId"
    UNION ALL
    SELECT p."id", 4 FROM visible_products p WHERE ${contains(descriptionText(), pattern)}
    UNION ALL
    SELECT p."id", 5 FROM visible_products p JOIN "Store" s ON s."id" = p."storeId"
    WHERE ${contains(Prisma.sql`s."name"`, pattern)}
  ), search_ranks AS (
    SELECT "productId", MIN("rank") AS "searchRank" FROM search_matches GROUP BY "productId"
  ), searched_products AS (
    SELECT p.*, ranks."searchRank" FROM visible_products p JOIN search_ranks ranks ON ranks."productId" = p."id"
  )`;
}

function attributePredicate(filter: AttributeFilter): Prisma.Sql {
  const axis = Prisma.sql`EXISTS (SELECT 1 FROM "ProductOption" axis WHERE axis."productId" = p."id" AND axis."categoryAttributeId" = ${filter.attributeId}::uuid)`;
  if (filter.kind === "options") {
    const options = Prisma.join(filter.optionIds.map(id => Prisma.sql`${id}::uuid`));
    return Prisma.sql`(CASE WHEN ${axis} THEN EXISTS (
      SELECT 1 FROM "ProductVariantOptionValue" selection
      JOIN "ProductOption" axis ON axis."id" = selection."productOptionId" AND axis."productId" = p."id"
      JOIN "ProductOptionValue" value ON value."id" = selection."optionValueId" AND value."productOptionId" = axis."id"
      WHERE selection."variantId" = v."id" AND axis."categoryAttributeId" = ${filter.attributeId}::uuid
        AND value."categoryAttributeOptionId" IN (${options})
    ) ELSE EXISTS (
      SELECT 1 FROM "ProductAttributeValue" av
      JOIN "ProductAttributeOptionSelection" selection ON selection."productAttributeValueId" = av."id"
      WHERE av."productId" = p."id" AND av."attributeId" = ${filter.attributeId}::uuid AND selection."optionId" IN (${options})
    ) END)`;
  }
  const value: Prisma.Sql[] = [Prisma.sql`av."productId" = p."id"`, Prisma.sql`av."attributeId" = ${filter.attributeId}::uuid`];
  if (filter.kind === "text") value.push(contains(Prisma.sql`av."textValue"`, `%${escapeLikeLiteral(filter.value)}%`));
  else if (filter.kind === "boolean") value.push(Prisma.sql`av."booleanValue" = ${filter.value}`);
  else {
    if (filter.min !== null) value.push(Prisma.sql`av."numberValue" >= ${filter.min}::numeric`);
    if (filter.max !== null) value.push(Prisma.sql`av."numberValue" <= ${filter.max}::numeric`);
  }
  return Prisma.sql`(NOT ${axis} AND EXISTS (SELECT 1 FROM "ProductAttributeValue" av WHERE ${and(value)}))`;
}

const ordering: Record<CatalogQuery["sort"], Prisma.Sql> = {
  relevance: Prisma.sql`r."searchRank" ASC`,
  newest: Prisma.sql`r."publishedAt" DESC NULLS LAST`,
  price_asc: Prisma.sql`r."minMinor" ASC NULLS LAST`,
  price_desc: Prisma.sql`r."minMinor" DESC NULLS LAST`,
  rating_desc: Prisma.sql`r."rating" DESC NULLS LAST, r."reviewCount" DESC`,
};

type RelationScope = { productIds?: string[]; collectionIds?: string[]; favoriteUserId?: string };

/** All catalog readers use this relation, including unfiltered visibility checks. */
function catalogRelation(query: CatalogQuery, selected: RelationScope = {}): Prisma.Sql {
  const scope: Prisma.Sql[] = [];
  if (selected.favoriteUserId) scope.push(Prisma.sql`EXISTS (SELECT 1 FROM "Favorite" favorite
    WHERE favorite."userId" = ${selected.favoriteUserId}::uuid AND favorite."productId" = p."id")`);
  if (query.categoryId) scope.push(Prisma.sql`${query.categoryId}::uuid = ANY(c."ancestorIds")`);
  if (query.storeId) scope.push(Prisma.sql`p."storeId" = ${query.storeId}::uuid`);
  if (query.collectionId) scope.push(Prisma.sql`EXISTS (SELECT 1 FROM "CollectionProduct" cp WHERE cp."productId" = p."id" AND cp."collectionId" = ${query.collectionId}::uuid)`);
  // Restrict candidates before search, offer matching, aggregation and LIMIT.
  if (selected.productIds) scope.push(selected.productIds.length
    ? Prisma.sql`p."id" IN (${Prisma.join(selected.productIds.map(id => Prisma.sql`${id}::uuid`))})`
    : Prisma.sql`FALSE`);
  if (selected.collectionIds) scope.push(selected.collectionIds.length
    ? Prisma.sql`EXISTS (SELECT 1 FROM "CollectionProduct" cp WHERE cp."productId" = p."id"
        AND cp."collectionId" IN (${Prisma.join(selected.collectionIds.map(id => Prisma.sql`${id}::uuid`))}))`
    : Prisma.sql`FALSE`);
  const offers = query.attributes.map(attributePredicate);
  if (query.priceFromMinor !== null) offers.push(Prisma.sql`offer."effective" >= ${query.priceFromMinor}::bigint`);
  if (query.priceToMinor !== null) offers.push(Prisma.sql`offer."effective" <= ${query.priceToMinor}::bigint`);
  if (query.inStock) offers.push(Prisma.sql`offer."stock" > 0`);
  if (query.sale) offers.push(Prisma.sql`offer."effective" < offer."regular"`);
  const ratings: Prisma.Sql[] = [];
  if (query.productRatingMin !== null) ratings.push(Prisma.sql`pr."rating" >= ${query.productRatingMin}::numeric`);
  if (query.storeRatingMin !== null) ratings.push(Prisma.sql`sr."rating" >= ${query.storeRatingMin}::numeric`);
  return Prisma.sql`WITH RECURSIVE visible_categories AS (
    SELECT c."id", c."name", c."path", ARRAY[c."id"] AS "ancestorIds"
    FROM "Category" c WHERE c."parentId" IS NULL AND c."status" = 'ACTIVE'
    UNION ALL
    SELECT child."id", child."name", child."path", parent."ancestorIds" || child."id"
    FROM "Category" child JOIN visible_categories parent ON parent."id" = child."parentId"
    WHERE child."status" = 'ACTIVE' AND NOT child."id" = ANY(parent."ancestorIds")
  ), visible_products AS (
    SELECT p."id", p."name", p."slug", p."hasVariants", p."currency", p."storeId", p."categoryId",
      p."priceMinor", p."salePriceMinor", p."stockQuantity", p."publishedAt",
      s."name" AS "storeName", s."slug" AS "storeSlug", c."name" AS "categoryName", c."path" AS "categoryPath"
      ${query.q ? Prisma.sql`, p."description"` : Prisma.empty}
    FROM "Product" p
    JOIN "Store" s ON s."id" = p."storeId" AND s."status" = 'ACTIVE'
    JOIN "User" owner ON owner."id" = s."ownerId" AND owner."status" = 'ACTIVE'
    JOIN visible_categories c ON c."id" = p."categoryId"
    WHERE p."publicationStatus" = 'ACTIVE'
      AND NOT EXISTS (SELECT 1 FROM "Category" child WHERE child."parentId" = p."categoryId")
      AND ${and(scope)}
  ), ${searchRelations(query.q)}, matched_offers AS (
    SELECT p."id" AS "productId", v."id" AS "variantId", offer."effective", offer."regular", offer."stock"
    FROM searched_products p
    LEFT JOIN "ProductVariant" v ON p."hasVariants" AND v."productId" = p."id" AND v."isActive"
    CROSS JOIN LATERAL (SELECT
      CASE WHEN p."hasVariants" THEN CASE WHEN v."id" IS NOT NULL THEN
        COALESCE(v."salePriceOverrideMinor", v."priceOverrideMinor", p."salePriceMinor", p."priceMinor") END
        ELSE COALESCE(p."salePriceMinor", p."priceMinor") END AS "effective",
      CASE WHEN p."hasVariants" THEN CASE WHEN v."id" IS NOT NULL THEN COALESCE(v."priceOverrideMinor", p."priceMinor") END
        ELSE p."priceMinor" END AS "regular",
      CASE WHEN p."hasVariants" THEN v."stockQuantity" ELSE p."stockQuantity" END AS "stock"
    ) offer
    WHERE ${and(offers)}
  ), ordered_offers AS (
    SELECT matched_offers.*, ROW_NUMBER() OVER (PARTITION BY "productId"
      ORDER BY "effective" ASC NULLS LAST, (COALESCE("stock", 0) > 0) DESC, "variantId" ASC) AS "offerRank"
    FROM matched_offers
  ), offer_summary AS (
    SELECT "productId", MIN("effective") AS "minMinor", MAX("effective") AS "maxMinor",
      BOOL_OR(COALESCE("stock", 0) > 0) AS "available",
      COUNT("variantId")::integer AS "matchingVariantCount",
      (COUNT("variantId") FILTER (WHERE "stock" > 0))::integer AS "matchingInStockVariantCount",
      MIN("variantId"::text) FILTER (WHERE "offerRank" = 1) AS "representativeVariantId",
      MAX("regular") FILTER (WHERE "offerRank" = 1) AS "representativeRegularMinor",
      MAX("stock") FILTER (WHERE "offerRank" = 1) AS "representativeStockQuantity"
    FROM ordered_offers GROUP BY "productId"
  ), product_ratings AS (
    SELECT review."productId", AVG(review."rating") AS "rating", COUNT(*)::integer AS "reviewCount"
    FROM "ProductReview" review JOIN visible_products p ON p."id" = review."productId"
    WHERE review."status" = 'PUBLISHED' GROUP BY review."productId"
  ), store_ratings AS (
    SELECT review."storeId", AVG(review."overallRating") AS "rating", COUNT(*)::integer AS "reviewCount"
    FROM "StoreReview" review JOIN (SELECT DISTINCT "storeId" FROM visible_products) s ON s."storeId" = review."storeId"
    WHERE review."status" = 'PUBLISHED' GROUP BY review."storeId"
  ), catalog_rows AS (
    SELECT p.*, summary."minMinor", summary."maxMinor", summary."available", summary."matchingVariantCount",
      summary."matchingInStockVariantCount", summary."representativeVariantId", summary."representativeRegularMinor", summary."representativeStockQuantity",
      pr."rating", COALESCE(pr."reviewCount", 0) AS "reviewCount",
      sr."rating" AS "storeRating", COALESCE(sr."reviewCount", 0) AS "storeReviewCount"
    FROM searched_products p JOIN offer_summary summary ON summary."productId" = p."id"
    LEFT JOIN product_ratings pr ON pr."productId" = p."id"
    LEFT JOIN store_ratings sr ON sr."storeId" = p."storeId"
    WHERE ${and(ratings)}
  )`;
}

function cardImageJoin(): Prisma.Sql {
  return Prisma.sql`LEFT JOIN LATERAL (
        SELECT pi."id" AS "imageId", file."id" AS "fileId", pi."altText"
        FROM "ProductImage" pi JOIN "UploadedFile" file ON file."id" = pi."uploadedFileId" AND file."deletedAt" IS NULL
        WHERE pi."productId" = r."id" AND file."productId" = r."id"
        ORDER BY pi."isPrimary" DESC, pi."position" ASC, pi."id" ASC LIMIT 1
      ) image ON TRUE`;
}

function cardPage(relation: Prisma.Sql, order: Prisma.Sql, limit: number, offset: number): Prisma.Sql {
  return Prisma.sql`${relation}
      SELECT r.*, image."imageId", image."fileId", image."altText"
      FROM (SELECT r.* FROM catalog_rows r
        ORDER BY r."available" DESC, ${order}, r."id" ASC
        LIMIT ${limit} OFFSET ${offset}) r
      ${cardImageJoin()}
      ORDER BY r."available" DESC, ${order}, r."id" ASC`;
}

/** Shared count/page relation; useful for coordinator-owned EXPLAIN evidence too. */
export function catalogStatements(query: CatalogQuery): { count: Prisma.Sql; page: Prisma.Sql } {
  const relation = catalogRelation(query);
  return {
    count: Prisma.sql`${relation} SELECT COUNT(*) AS "total" FROM catalog_rows`,
    page: cardPage(relation, ordering[query.sort], 24, (query.page - 1) * 24),
  };
}

export function catalogProjectionStatement(query: CatalogQuery, options: CatalogProjectionOptions): Prisma.Sql {
  const relation = catalogRelation(query, { productIds: options.productIds });
  const order = options.order === "MANUAL" && options.productIds?.length
    ? Prisma.sql`array_position(ARRAY[${Prisma.join(options.productIds.map(id => Prisma.sql`${id}::uuid`))}]::uuid[], r."id") ASC`
    : ordering[query.sort];
  return cardPage(relation, order, options.limit ?? 24, 0);
}

/** Sort the complete own set using the same catalog relation, retaining hidden membership. */
export function favoriteProjectionStatement(query: CatalogQuery, favorites: FavoriteProjectionQuery): Prisma.Sql {
  const relation = catalogRelation(query, { favoriteUserId: favorites.actorId });
  const order = favorites.sort === "rating_desc"
    ? Prisma.sql`r."rating" DESC NULLS LAST,
        CASE WHEN r."rating" IS NOT NULL THEN r."reviewCount" END DESC NULLS LAST`
    : ordering[favorites.sort];
  return Prisma.sql`${relation}, favorite_page AS (
    SELECT f."productId" AS "favoriteProductId",
      (EXTRACT(EPOCH FROM f."createdAt") * 1000)::double precision AS "favoriteAddedAtMillis", r.*
    FROM "Favorite" f LEFT JOIN catalog_rows r ON r."id" = f."productId"
    WHERE f."userId" = ${favorites.actorId}::uuid
    ORDER BY ${order}, f."createdAt" DESC, f."productId" ASC
    LIMIT 24 OFFSET ${(favorites.page - 1) * 24}::bigint
  ) SELECT r.*, image."imageId", image."fileId", image."altText"
    FROM favorite_page r ${cardImageJoin()}
    ORDER BY ${order}, r."favoriteAddedAtMillis" DESC, r."favoriteProductId" ASC`;
}

/** Strip every user filter when determining whether a public scope exists. */
function visibilityQuery(storeId: string): CatalogQuery {
  return { q: null, categoryId: null, storeId, collectionId: null, priceFromMinor: null,
    priceToMinor: null, inStock: false, sale: false, productRatingMin: null, storeRatingMin: null, sort: "newest", page: 1, attributes: [] };
}

export function visibleProductIdsStatement(storeId: string, productIds: string[]): Prisma.Sql {
  return Prisma.sql`${catalogRelation(visibilityQuery(storeId), { productIds })}
    SELECT "id" FROM catalog_rows`;
}

export function collectionHasVisibleProductsStatement(storeId: string, collectionId: string): Prisma.Sql {
  const query = { ...visibilityQuery(storeId), collectionId };
  return Prisma.sql`${catalogRelation(query)} SELECT EXISTS (SELECT 1 FROM catalog_rows) AS "visible"`;
}

/** Asset reuse across collections must not turn one media read into N queries. */
export function collectionMediaHasVisibleProductsStatement(storeId: string, mediaId: string): Prisma.Sql {
  return Prisma.sql`${catalogRelation(visibilityQuery(storeId))}
    SELECT EXISTS (SELECT 1 FROM "Collection" collection
      JOIN "CollectionProduct" cp ON cp."collectionId" = collection."id"
      JOIN catalog_rows r ON r."id" = cp."productId"
      WHERE collection."storeId" = ${storeId}::uuid AND collection."status" = 'ACTIVE'
        AND collection."imageMediaId" = ${mediaId}::uuid) AS "visible"`;
}

/** Page only public nonempty collections without loading an unbounded ID set. */
export function publicCollectionPageStatement(storeId: string, page: number, pageSize: number): Prisma.Sql {
  return Prisma.sql`${catalogRelation(visibilityQuery(storeId))}, visible_collections AS (
    SELECT collection."id", collection."updatedAt" FROM "Collection" collection
    WHERE collection."storeId" = ${storeId}::uuid AND collection."status" = 'ACTIVE'
      AND EXISTS (SELECT 1 FROM "CollectionProduct" cp JOIN catalog_rows r ON r."id" = cp."productId"
        WHERE cp."collectionId" = collection."id")
  ) SELECT COUNT(*) AS "total", ARRAY(SELECT "id" FROM visible_collections
    ORDER BY "updatedAt" DESC, "id" ASC LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}) AS "ids"
    FROM visible_collections`;
}

/** One set query supplies counts, a homogeneous leaf and the first usable image. */
export function collectionVisibilityStatement(storeId: string, collectionIds: string[]): Prisma.Sql {
  const ids = Prisma.join(collectionIds.map(id => Prisma.sql`${id}::uuid`));
  return Prisma.sql`${catalogRelation(visibilityQuery(storeId), { collectionIds })},
    collection_members AS MATERIALIZED (
      SELECT cp."collectionId", r."id" AS "productId", r."categoryId", r."available", r."publishedAt"
      FROM "CollectionProduct" cp
      JOIN "Collection" collection ON collection."id" = cp."collectionId" AND collection."storeId" = ${storeId}::uuid
      JOIN catalog_rows r ON r."id" = cp."productId"
      WHERE cp."collectionId" IN (${ids})
    ), collection_totals AS (
      SELECT "collectionId", COUNT(*) AS "visibleProductCount",
        CASE WHEN COUNT(DISTINCT "categoryId") = 1 THEN MIN("categoryId"::text) END AS "suggestedCategoryId"
      FROM collection_members GROUP BY "collectionId"
    ), collection_images AS (
      SELECT member."collectionId", file."id" AS "fileId", pi."altText",
        ROW_NUMBER() OVER (PARTITION BY member."collectionId"
          ORDER BY member."available" DESC, member."publishedAt" DESC NULLS LAST, member."productId" ASC,
            pi."isPrimary" DESC, pi."position" ASC, pi."id" ASC) AS "imageRank"
      FROM collection_members member
      JOIN "ProductImage" pi ON pi."productId" = member."productId"
      JOIN "UploadedFile" file ON file."id" = pi."uploadedFileId"
        AND file."productId" = member."productId" AND file."deletedAt" IS NULL
    )
    SELECT totals.*, image."fileId", image."altText"
    FROM collection_totals totals
    LEFT JOIN collection_images image ON image."collectionId" = totals."collectionId" AND image."imageRank" = 1`;
}

/** Category navigation is scoped to the store, independent of page, search and filters. */
export function categoryNavigationStatement(query: CatalogQuery): Prisma.Sql {
  const unfiltered: CatalogQuery = { ...query, q: null, categoryId: null, collectionId: null,
    priceFromMinor: null, priceToMinor: null, productRatingMin: null, storeRatingMin: null,
    inStock: false, sale: false, attributes: [], page: 1 };
  return Prisma.sql`${catalogRelation(unfiltered)}
    SELECT ancestor."id", COUNT(*)::integer AS "count"
    FROM catalog_rows p JOIN visible_categories c ON c."id" = p."categoryId"
    CROSS JOIN LATERAL unnest(c."ancestorIds") AS ancestor("id")
    GROUP BY ancestor."id"`;
}
