import { randomUUID } from "node:crypto";
import type { AnalyticsViewInput, AnalyticsViewReceipt } from "@marketplace/shared";
import { Prisma } from "../generated/prisma/client.js";
import { db } from "../db.js";
import { ApiError } from "../errors.js";
import { productVisibilityReason } from "../products/visibility.js";
import { viewDeduplicationKey } from "./validation.js";

type Tx = Prisma.TransactionClient;
export type ViewIdentity = { sessionId: string; actorId?: string };
const missing = () => new ApiError(404, "RESOURCE_NOT_FOUND", "Публічний ресурс не знайдено.");
const expired = () => new ApiError(401, "SESSION_EXPIRED", "Сесія завершилась. Увійдіть знову.");
const accepted: AnalyticsViewReceipt = { accepted: true };

async function lock(tx: Tx, table: "User" | "Store" | "Product" | "ProductVariant" | "AuthSession", ids: string[]) {
  if (!ids.length) return;
  await tx.$queryRaw(Prisma.sql`SELECT "id" FROM ${Prisma.raw(`"${table}"`)}
    WHERE "id" IN (${Prisma.join([...new Set(ids)].sort().map(id => Prisma.sql`${id}::uuid`))}) ORDER BY "id" FOR SHARE`);
}

export async function collectView(identity: ViewIdentity, input: AnalyticsViewInput): Promise<AnalyticsViewReceipt> {
  return db.$transaction(async tx => {
    await tx.$executeRaw`SET LOCAL transaction_timeout = '10s'`;
    // Discovery supplies lock identities only. Every public field is reread under locks below.
    const productRef = input.eventType === "PRODUCT_VIEW"
      ? await tx.product.findUnique({ where: { id: input.productId }, select: { storeId: true } }) : undefined;
    const storeId = input.eventType === "STORE_VIEW" ? input.storeId : productRef?.storeId;
    if (!storeId) throw missing();
    const storeRef = await tx.store.findUnique({ where: { id: storeId }, select: { ownerId: true } });
    if (!storeRef) throw missing();
    // Match commerce/auth lock order: users, store, categories, product, variant, session.
    await lock(tx, "User", [storeRef.ownerId, ...(identity.actorId ? [identity.actorId] : [])]);
    await lock(tx, "Store", [storeId]);
    const store = await tx.store.findUnique({ where: { id: storeId }, include: { owner: { select: { status: true } } } });
    if (!store || store.ownerId !== storeRef.ownerId || store.status !== "ACTIVE" || store.owner.status !== "ACTIVE") throw missing();

    let productId: string | null = null, variantId: string | null = null;
    if (input.eventType === "PRODUCT_VIEW") {
      await tx.$queryRaw`SELECT "id" FROM "Category" ORDER BY "id" FOR SHARE`;
      await lock(tx, "Product", [input.productId]);
      const product = await tx.product.findUnique({ where: { id: input.productId } });
      const categories = await tx.category.findMany({ select: { id: true, parentId: true, status: true } });
      if (!product || product.storeId !== storeId || productVisibilityReason({ ...product, store }, categories)) throw missing();
      productId = product.id;
      if (input.variantId) {
        await lock(tx, "ProductVariant", [input.variantId]);
        const variant = await tx.productVariant.findUnique({ where: { id: input.variantId } });
        if (!product.hasVariants || !variant || variant.productId !== product.id || !variant.isActive) throw missing();
        variantId = variant.id;
      }
    }
    let actor: { role: string; status: string } | null = null;
    if (identity.actorId) {
      await lock(tx, "AuthSession", [identity.sessionId]);
      actor = await tx.user.findUnique({ where: { id: identity.actorId }, select: { role: true, status: true } });
      const session = await tx.authSession.findUnique({ where: { id: identity.sessionId } });
      const [tick] = await tx.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() AS "now"`;
      if (!actor || !session || session.userId !== identity.actorId || session.revokedAt || session.expiresAt <= tick!.now) throw expired();
      if (actor.status !== "ACTIVE") throw new ApiError(403, "ACCOUNT_BLOCKED", "Обліковий запис заблоковано.");
    }
    if (actor?.role === "ADMIN" || identity.actorId === store.ownerId) return accepted;
    const marker = await tx.analyticsCollectionState.findUnique({ where: { id: 1 }, select: { id: true } });
    if (!marker) throw new ApiError(503, "ANALYTICS_COLLECTION_UNAVAILABLE", "Збір аналітики ще не налаштовано.");
    const [tick] = await tx.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() AS "now"`;
    const occurredAt = tick!.now;
    const metadata = JSON.stringify({ pagePath: productId ? `/products/${productId}` : `/store/${store.slug}` });
    await tx.$executeRaw`
      INSERT INTO "AnalyticsEvent" ("id", "storeId", "productId", "variantId", "userId", "sessionId",
        "eventType", "source", "deduplicationKey", "metadata", "occurredAt", "receivedAt")
      VALUES (${randomUUID()}::uuid, ${storeId}::uuid, ${productId}::uuid, ${variantId}::uuid,
        ${identity.actorId ?? null}::uuid, ${identity.sessionId}::uuid, ${input.eventType}::"AnalyticsEventType", 'PUBLIC_VIEW',
        ${viewDeduplicationKey(input, identity.sessionId, occurredAt)}, ${metadata}::jsonb, ${occurredAt}, ${occurredAt})
      ON CONFLICT ("deduplicationKey") DO NOTHING`;
    return accepted;
  }, { isolationLevel: "ReadCommitted", maxWait: 2_000, timeout: 8_000 });
}
