import { db } from "../db.js";
import { identity, lockIds, missing, type IdentityContext, type Tx } from "../checkout/locks.js";
import { fulfillmentInclude, type Action } from "./state.js";

const referenceSelect = { id: true, checkoutOrderId: true, buyerId: true, storeId: true,
  store: { select: { ownerId: true } }, checkoutOrder: { select: { paidAt: true, successfulPaymentId: true } } } as const;
async function discover(tx: Pick<Tx, "storeOrder">, orderId: string) {
  return tx.storeOrder.findUnique({ where: { id: orderId }, select: referenceSelect });
}
function owned(ref: Awaited<ReturnType<typeof discover>>, actorId: string, action: Action) {
  if (!ref || (action === "CONFIRM_RECEIPT" ? ref.buyerId !== actorId : ref.store.ownerId !== actorId)
    || ref.checkoutOrder.paidAt === null) throw missing();
  return ref;
}
/** Visibility only: mutable workflow and expectedVersion are intentionally not replay preconditions. */
export async function preflight(context: IdentityContext, orderId: string, action: Action) {
  await identity(db, context, false);
  owned(await discover(db, orderId), context.actorId, action);
}
export async function lockFulfillment(tx: Tx, context: IdentityContext, orderId: string, action: Action) {
  const ref = owned(await discover(tx, orderId), context.actorId, action);
  // Discover every User before any commerce lock. NO KEY UPDATE permits FK inserts during capture.
  await lockIds(tx, "User", [context.actorId, ref.buyerId, ref.store.ownerId], "NO KEY UPDATE");
  await identity(tx, context, false);
  await tx.$queryRaw`SELECT "id" FROM "CheckoutOrder" WHERE "id" = ${ref.checkoutOrderId}::uuid FOR UPDATE`;
  const checkout = await tx.checkoutOrder.findUnique({ where: { id: ref.checkoutOrderId } });
  if (!checkout || checkout.buyerId !== ref.buyerId || checkout.paidAt === null
    || checkout.successfulPaymentId !== ref.checkoutOrder.successfulPaymentId || checkout.successfulPaymentId === null)
    throw new Error("Paid checkout reference changed during fulfillment");
  await lockIds(tx, "Payment", [checkout.successfulPaymentId]);
  await lockIds(tx, "StoreOrder", [ref.id]);
  await tx.$queryRaw`SELECT "id" FROM "PaymentAllocation" WHERE "storeOrderId" = ${ref.id}::uuid ORDER BY "id" FOR UPDATE`;
  await lockIds(tx, "Store", [ref.storeId], "SHARE");
  // The locked StoreOrder serializes child creation even if a child does not exist yet.
  await tx.$queryRaw`SELECT "id" FROM "Shipment" WHERE "storeOrderId" = ${ref.id}::uuid ORDER BY "id" FOR UPDATE`;
  await tx.$queryRaw`SELECT "id" FROM "Dispute" WHERE "storeOrderId" = ${ref.id}::uuid ORDER BY "id" FOR UPDATE`;
  await tx.$queryRaw`SELECT "id" FROM "ReturnRequest" WHERE "storeOrderId" = ${ref.id}::uuid ORDER BY "id" FOR UPDATE`;
  const order = await tx.storeOrder.findUnique({ where: { id: ref.id }, include: { ...fulfillmentInclude, store: true } });
  if (!order || order.checkoutOrderId !== ref.checkoutOrderId || order.buyerId !== ref.buyerId
    || order.storeId !== ref.storeId || order.store.ownerId !== ref.store.ownerId) throw new Error("Paid order identity changed during fulfillment");
  owned(await discover(tx, orderId), context.actorId, action);
  // Authentication uses the live DB clock after every possibly long lock wait.
  await identity(tx, context, false);
  return order;
}
