import { db } from "../db.js";
import type { CheckoutOrder } from "../generated/prisma/client.js";
import { ApiError } from "../errors.js";
import { canAdvance, dbNow, lockIds, type Tx } from "./locks.js";

/** The caller holds CheckoutOrder; this function never obtains User/catalog/cart locks. */
export async function expireLocked(tx: Tx, checkout: CheckoutOrder, now = undefined as Date | undefined): Promise<boolean> {
  if (checkout.status === "EXPIRED") return true;
  if (checkout.status !== "PENDING_PAYMENT") return false;
  now ??= await dbNow(tx);
  if (now < checkout.expiresAt) return false;
  const attempts = await tx.payment.findMany({ where: { checkoutOrderId: checkout.id, status: { in: ["PENDING", "PROCESSING"] } } });
  await lockIds(tx, "Payment", attempts.map(row => row.id));
  const orders = await tx.storeOrder.findMany({ where: { checkoutOrderId: checkout.id, status: "PENDING_PAYMENT" } });
  await lockIds(tx, "StoreOrder", orders.map(row => row.id));
  canAdvance(checkout.version); attempts.forEach(row => canAdvance(row.version)); orders.forEach(row => canAdvance(row.version));
  await tx.checkoutOrder.update({ where: { id: checkout.id }, data: { status: "EXPIRED", version: { increment: 1 } } });
  await tx.payment.updateMany({ where: { id: { in: attempts.map(row => row.id) } }, data: { status: "CANCELLED", version: { increment: 1 } } });
  await tx.storeOrder.updateMany({ where: { id: { in: orders.map(row => row.id) } }, data: { status: "EXPIRED", version: { increment: 1 } } });
  if (orders.length) await tx.orderStatusHistory.createMany({ data: orders.map(row => ({ storeOrderId: row.id,
    fromStatus: "PENDING_PAYMENT" as const, toStatus: "EXPIRED" as const, actorType: "SYSTEM" as const })) });
  await tx.notification.create({ data: { recipientUserId: checkout.buyerId, type: "CHECKOUT_EXPIRED", context: "BUYER",
    title: "Час оплати завершився", body: "Строк оплати завершився. Можна оформити нове замовлення.",
    entityType: "CHECKOUT_ORDER", entityId: checkout.id, actionUrl: `/checkout/${checkout.id}`,
    deduplicationKey: `CHECKOUT_EXPIRED:${checkout.id}:${checkout.buyerId}` } });
  return true;
}
export const expiredRejection = () => ({ kind: "committed-rejection" as const,
  error: new ApiError(409, "CHECKOUT_EXPIRED", "Час оплати завершився. Оформіть нове замовлення.") });
export async function expireCheckoutIfDue(checkoutId: string): Promise<boolean> {
  return db.$transaction(async tx => {
    await tx.$executeRaw`SET LOCAL transaction_timeout = '15s'`;
    await tx.$queryRaw`SELECT "id" FROM "CheckoutOrder" WHERE "id" = ${checkoutId}::uuid FOR UPDATE`;
    const checkout = await tx.checkoutOrder.findUnique({ where: { id: checkoutId } });
    return checkout ? expireLocked(tx, checkout) : false;
  }, { isolationLevel: "ReadCommitted", maxWait: 2000, timeout: 10000 });
}
export async function settleBuyerExpiry(buyerId: string) {
  const due = await db.$queryRaw<{ id: string }[]>`SELECT "id" FROM "CheckoutOrder" WHERE "buyerId" = ${buyerId}::uuid
    AND "status" = 'PENDING_PAYMENT' AND "expiresAt" <= clock_timestamp() ORDER BY "expiresAt", "id" LIMIT 100`;
  for (const checkout of due) await expireCheckoutIfDue(checkout.id);
}
let timer: ReturnType<typeof setInterval> | undefined;
let running: Promise<void> | undefined;
/** Separate transactions bound each candidate; per-row locking makes multiple API processes safe. */
export async function sweepCheckoutExpiry() {
  if (running) return running;
  running = (async () => {
    const errors: unknown[] = [];
    const due = await db.$queryRaw<{ id: string }[]>`SELECT "id" FROM "CheckoutOrder" WHERE "status" = 'PENDING_PAYMENT'
      AND "expiresAt" <= clock_timestamp() ORDER BY "expiresAt", "id" LIMIT 100`;
    for (const checkout of due) {
      try { await expireCheckoutIfDue(checkout.id); } catch (error) { errors.push(error); }
    }
    try { await db.$executeRaw`DELETE FROM "CheckoutQuote" WHERE "id" IN (
      SELECT q."id" FROM "CheckoutQuote" q WHERE q."expiresAt" < clock_timestamp() - interval '24 hours'
        AND NOT EXISTS (SELECT 1 FROM "CheckoutOrder" o WHERE o."quoteId" = q."id")
      ORDER BY q."expiresAt", q."id" LIMIT 100 FOR UPDATE OF q SKIP LOCKED)`;
    } catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError(errors, "Checkout expiry sweep had failed candidates");
  })();
  try { await running; } finally { running = undefined; }
}
export function startCheckoutSweep(onError: (error: unknown) => void = () => {}) {
  if (timer) return;
  const run = () => { void sweepCheckoutExpiry().catch(onError); };
  timer = setInterval(run, 30000); timer.unref(); run();
}
export async function stopCheckoutSweep() {
  if (timer) clearInterval(timer);
  timer = undefined;
  await running;
}
