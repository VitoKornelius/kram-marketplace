import type { ProductReviewSummary, ReviewDistribution, StoreReviewSummary, StoreReviewsProjection } from "@marketplace/shared";
import { Prisma } from "../generated/prisma/client.js";
import { ApiError } from "../errors.js";
import type { Tx } from "../checkout/locks.js";
import { publicStore, reviewColumns, reviewSource, type ReviewRow } from "./data.js";

type Aggregate = { reviewCount: number; c1: number; c2: number; c3: number; c4: number; c5: number };
const distribution = (row: Aggregate): ReviewDistribution => ({ 1: row.c1, 2: row.c2, 3: row.c3, 4: row.c4, 5: row.c5 });
const counts = (score: Prisma.Sql) => Prisma.sql`COUNT(*)::integer AS "reviewCount",
  COUNT(*) FILTER (WHERE ${score} = 1)::integer AS "c1", COUNT(*) FILTER (WHERE ${score} = 2)::integer AS "c2",
  COUNT(*) FILTER (WHERE ${score} = 3)::integer AS "c3", COUNT(*) FILTER (WHERE ${score} = 4)::integer AS "c4",
  COUNT(*) FILTER (WHERE ${score} = 5)::integer AS "c5"`;
/** Caller owns the transaction and public visibility gate. Only published rows contribute. */
export async function readProductReviewSummary(tx: Pick<Tx, "$queryRaw">, productId: string): Promise<ProductReviewSummary> {
  const row = (await tx.$queryRaw<(Aggregate & { averageRating: number | null })[]>(Prisma.sql`
    SELECT ROUND(AVG("rating"), 2)::double precision AS "averageRating", ${counts(Prisma.sql`"rating"`)}
    FROM "ProductReview" WHERE "productId" = ${productId}::uuid AND "status" = 'PUBLISHED'`))[0]!;
  return { averageRating: row.averageRating, reviewCount: row.reviewCount, distribution: distribution(row) };
}
export async function readStoreReviewSummary(tx: Pick<Tx, "$queryRaw">, storeId: string): Promise<StoreReviewSummary> {
  const row = (await tx.$queryRaw<(Aggregate & Omit<StoreReviewSummary, "distribution">)[]>(Prisma.sql`
    SELECT ROUND(AVG("overallRating"), 2)::double precision AS "averageOverallRating",
      ROUND(AVG("communicationRating"), 2)::double precision AS "averageCommunicationRating",
      ROUND(AVG("processingSpeedRating"), 2)::double precision AS "averageProcessingSpeedRating",
      ROUND(AVG("serviceRating"), 2)::double precision AS "averageServiceRating", ${counts(Prisma.sql`"overallRating"`)}
    FROM "StoreReview" WHERE "storeId" = ${storeId}::uuid AND "status" = 'PUBLISHED'`))[0]!;
  return { averageOverallRating: row.averageOverallRating, averageCommunicationRating: row.averageCommunicationRating,
    averageProcessingSpeedRating: row.averageProcessingSpeedRating, averageServiceRating: row.averageServiceRating,
    reviewCount: row.reviewCount, distribution: distribution(row) };
}
/** One aggregate and one bounded joined fetch; no nested transaction or per-review query. */
export async function readStoreReviewsProjection(tx: Pick<Tx, "$queryRaw">, storeId: string, limit: number): Promise<StoreReviewsProjection> {
  if (!Number.isInteger(limit) || limit < 1 || limit > 6) throw new ApiError(400, "VALIDATION_ERROR", "Кількість відгуків має бути від 1 до 6.");
  const summary = await readStoreReviewSummary(tx, storeId);
  const rows = await tx.$queryRaw<ReviewRow[]>(Prisma.sql`SELECT ${reviewColumns("STORE_REVIEW")} FROM ${reviewSource("STORE_REVIEW")}
    WHERE r."storeId" = ${storeId}::uuid AND r."status" = 'PUBLISHED' ORDER BY r."createdAt" DESC, r."id" ASC LIMIT ${limit}`);
  return { rating: summary.averageOverallRating, reviewCount: summary.reviewCount, items: rows.map(publicStore) };
}
