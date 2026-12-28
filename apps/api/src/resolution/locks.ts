import type { ResolutionContext } from "@marketplace/shared";
import { db } from "../db.js";
import { ApiError } from "../errors.js";
import { identity, lockIds, missing, type IdentityContext, type Tx } from "../checkout/locks.js";
import { resolutionInclude } from "./state.js";

export async function resolutionIdentity(tx: Pick<Tx, "user" | "authSession" | "$queryRaw">, context: IdentityContext, scope: ResolutionContext) {
  await identity(tx, context, scope === "ADMIN");
  if (scope === "ADMIN") {
    const user = await tx.user.findUnique({ where: { id: context.actorId }, select: { role: true } });
    if (user?.role !== "ADMIN") throw new ApiError(403, "FORBIDDEN", "Недостатньо прав для цієї дії.");
  }
}
const referenceSelect = { id: true, checkoutOrderId: true, buyerId: true, storeId: true,
  store: { select: { ownerId: true } }, checkoutOrder: { select: { paidAt: true, successfulPaymentId: true } } } as const;
async function discover(tx: Pick<Tx, "storeOrder">, orderId: string) {
  return tx.storeOrder.findUnique({ where: { id: orderId }, select: referenceSelect });
}
function visible(ref: Awaited<ReturnType<typeof discover>>, context: IdentityContext, scope: ResolutionContext) {
  if (!ref || ref.checkoutOrder.paidAt === null || (scope === "BUYER" && ref.buyerId !== context.actorId)
    || (scope === "SELLER" && ref.store.ownerId !== context.actorId)) throw missing();
  return ref;
}
/** Only current identity and immutable private visibility precede idempotent replay. */
export async function preflightResolution(context: IdentityContext, orderId: string, scope: ResolutionContext) {
  await resolutionIdentity(db, context, scope);
  return visible(await discover(db, orderId), context, scope);
}
export async function disputePreflight(context: IdentityContext, disputeId: string, scope: ResolutionContext) {
  await resolutionIdentity(db, context, scope);
  const dispute = await db.dispute.findUnique({ where: { id: disputeId }, select: { storeOrderId: true } });
  if (!dispute) throw missing();
  await preflightResolution(context, dispute.storeOrderId, scope);
  return dispute.storeOrderId;
}
/** All siblings are locked up front: refund aggregation never obtains an earlier lock late. */
export async function lockResolution(tx: Tx, context: IdentityContext, orderId: string, scope: ResolutionContext) {
  const ref = visible(await discover(tx, orderId), context, scope);
  const refs = await tx.storeOrder.findMany({ where: { checkoutOrderId: ref.checkoutOrderId }, select: referenceSelect });
  await lockIds(tx, "User", [context.actorId, ref.buyerId, ...refs.map(row => row.store.ownerId)], "NO KEY UPDATE");
  await resolutionIdentity(tx, context, scope);
  await tx.$queryRaw`SELECT "id" FROM "CheckoutOrder" WHERE "id" = ${ref.checkoutOrderId}::uuid FOR UPDATE`;
  const checkout = await tx.checkoutOrder.findUnique({ where: { id: ref.checkoutOrderId } });
  if (!checkout || checkout.paidAt === null || checkout.successfulPaymentId === null
    || checkout.successfulPaymentId !== ref.checkoutOrder.successfulPaymentId || checkout.buyerId !== ref.buyerId)
    throw new Error("Resolution paid checkout identity changed");
  await lockIds(tx, "Payment", [checkout.successfulPaymentId]);
  await lockIds(tx, "StoreOrder", refs.map(row => row.id));
  const allocations = await tx.paymentAllocation.findMany({ where: { checkoutOrderId: checkout.id }, select: { id: true } });
  await lockIds(tx, "PaymentAllocation", allocations.map(row => row.id));
  await lockIds(tx, "Store", refs.map(row => row.storeId), "SHARE");
  await tx.$queryRaw`SELECT "id" FROM "Shipment" WHERE "storeOrderId" = ${ref.id}::uuid ORDER BY "id" FOR UPDATE`;
  await tx.$queryRaw`SELECT "id" FROM "Dispute" WHERE "storeOrderId" = ${ref.id}::uuid ORDER BY "id" FOR UPDATE`;
  await tx.$queryRaw`SELECT "id" FROM "ReturnRequest" WHERE "storeOrderId" = ${ref.id}::uuid ORDER BY "id" FOR UPDATE`;
  const siblings = await tx.storeOrder.findMany({ where: { checkoutOrderId: checkout.id }, include: resolutionInclude, orderBy: { id: "asc" } });
  if (siblings.length !== refs.length || siblings.some(row => !refs.some(initial => initial.id === row.id
    && initial.buyerId === row.buyerId && initial.storeId === row.storeId && initial.store.ownerId === row.store.ownerId)))
    throw new Error("Resolution sibling identities changed");
  const order = siblings.find(row => row.id === ref.id);
  if (!order) throw new Error("Resolution target disappeared");
  visible(await discover(tx, orderId), context, scope);
  await resolutionIdentity(tx, context, scope);
  if (scope === "SELLER" && !["ACTIVE", "BLOCKED"].includes(order.store.status))
    throw new ApiError(403, "STORE_NOT_ACTIVE", "Статус магазину не дозволяє виконання оплаченого зобов’язання.");
  return { order, siblings };
}
