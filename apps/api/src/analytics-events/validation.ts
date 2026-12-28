import { z } from "zod";
import type { AnalyticsViewInput } from "@marketplace/shared";

const id = z.string().uuid().transform(value => value.toLowerCase());
export const viewInput: z.ZodType<AnalyticsViewInput> = z.discriminatedUnion("eventType", [
  z.object({ eventType: z.literal("STORE_VIEW"), storeId: id }).strict(),
  z.object({ eventType: z.literal("PRODUCT_VIEW"), productId: id, variantId: id.optional() }).strict(),
]);

/** UTC epoch buckets deliberately do not depend on the seller reporting timezone. */
export function viewDeduplicationKey(input: AnalyticsViewInput, sessionId: string, occurredAt: Date): string {
  const targetId = input.eventType === "STORE_VIEW" ? input.storeId : input.productId;
  return `${input.eventType}:${sessionId}:${targetId}:${Math.floor(occurredAt.getTime() / 1_800_000)}`;
}
