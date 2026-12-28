import { randomUUID } from "node:crypto";
import type { Prisma } from "../generated/prisma/client.js";

type Tx = Prisma.TransactionClient;
type Identity = { actorId: string; sessionId: string };

/** Must use the business transaction after its current identity/catalog checks. Errors must propagate. */
export async function writeCartAdd(tx: Tx, context: Identity, input: {
  operationId: string; storeId: string; productId: string; variantId: string | null; cartItemId: string; quantity: number;
}) {
  const metadata = JSON.stringify({ operationId: input.operationId, cartItemId: input.cartItemId, quantity: input.quantity });
  await tx.$executeRaw`
    INSERT INTO "AnalyticsEvent" ("id", "storeId", "productId", "variantId", "userId", "sessionId", "eventType", "source", "deduplicationKey", "metadata")
    VALUES (${randomUUID()}::uuid, ${input.storeId}::uuid, ${input.productId}::uuid, ${input.variantId}::uuid,
      ${context.actorId}::uuid, ${context.sessionId}::uuid, 'ADD_TO_CART', 'BACKEND_CART',
      ${`ADD_TO_CART:${input.operationId}`}, ${metadata}::jsonb)
    ON CONFLICT ("deduplicationKey") DO NOTHING`;
}

export async function writeCheckoutStarted(tx: Tx, context: Identity, input: {
  operationId: string; storeId: string; checkoutOrderId: string;
}) {
  const metadata = JSON.stringify({ operationId: input.operationId, checkoutOrderId: input.checkoutOrderId });
  await tx.$executeRaw`
    INSERT INTO "AnalyticsEvent" ("id", "storeId", "userId", "sessionId", "eventType", "source", "deduplicationKey", "metadata")
    VALUES (${randomUUID()}::uuid, ${input.storeId}::uuid, ${context.actorId}::uuid, ${context.sessionId}::uuid,
      'CHECKOUT_STARTED', 'BACKEND_CHECKOUT', ${`CHECKOUT_STARTED:${input.operationId}:${input.storeId}`}, ${metadata}::jsonb)
    ON CONFLICT ("deduplicationKey") DO NOTHING`;
}
