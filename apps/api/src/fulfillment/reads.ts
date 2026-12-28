import type { SellerOrderListDTO, SellerStoreOrderDTO, SellerStoreOrderSummaryDTO, ShippedAttentionListDTO } from "@marketplace/shared";
import { Prisma } from "../generated/prisma/client.js";
import { db } from "../db.js";
import { ApiError } from "../errors.js";
import { catalog, dbNow, identity, missing, type IdentityContext, type Tx } from "../checkout/locks.js";
import { deliveryDTO, snapshotItemDTO } from "../checkout/reads.js";
import { assertPaidLineage, fulfillmentDTO, fulfillmentInclude, hasActiveDispute, hasActiveReturn,
  hasMatchingShippedFacts, sellerActions, shipmentDTO } from "./state.js";
import { orderTimeline } from "./timeline.js";
import type { AttentionInput, SellerOrdersInput } from "./validation.js";
import { resolutionDTO } from "../resolution/state.js";
import { readShippedAttentionDays } from "../platform-settings/reads.js";

const summaryInclude = { ...fulfillmentInclude, items: { select: { quantity: true } } } satisfies Prisma.StoreOrderInclude;
type Summary = Prisma.StoreOrderGetPayload<{ include: typeof summaryInclude }>;
function summary(order: Summary): SellerStoreOrderSummaryDTO {
  assertPaidLineage(order);
  if (order.status === "PENDING_PAYMENT" || order.status === "EXPIRED") throw new Error("Paid seller order has an unpaid status");
  return { id: order.id, publicNumber: order.publicNumber, status: order.status, version: order.version, currency: "UAH",
    itemsSubtotalMinor: order.itemsSubtotalMinor.toString(), lineCount: order.items.length,
    unitCount: order.items.reduce((sum, item) => sum + item.quantity, 0), createdAt: order.createdAt.toISOString(),
    paidAt: order.checkoutOrder.paidAt!.toISOString(), shipment: shipmentDTO(order.shipment), allocationStatus: order.paymentAllocation.status };
}
async function snapshot<T>(context: IdentityContext, read: (tx: Tx) => Promise<T>, admin = false): Promise<T> {
  return db.$transaction(async tx => {
    await tx.$executeRaw`SET TRANSACTION READ ONLY`;
    await identity(tx, context, admin);
    if (admin) {
      const actor = await tx.user.findUnique({ where: { id: context.actorId }, select: { role: true } });
      if (actor?.role !== "ADMIN") throw new ApiError(403, "FORBIDDEN", "Недостатньо прав для цієї дії.");
    }
    return read(tx);
  }, { isolationLevel: "RepeatableRead", maxWait: 2000, timeout: 10000 });
}
export function getSellerOrders(context: IdentityContext, input: SellerOrdersInput): Promise<SellerOrderListDTO> {
  return snapshot(context, async tx => {
    const where: Prisma.StoreOrderWhereInput = { store: { ownerId: context.actorId }, checkoutOrder: { paidAt: { not: null } },
      status: input.status ?? { notIn: ["PENDING_PAYMENT", "EXPIRED"] } };
    const items = await tx.storeOrder.findMany({ where, include: summaryInclude, orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      skip: (input.page - 1) * input.pageSize, take: input.pageSize });
    const total = await tx.storeOrder.count({ where });
    return { items: items.map(summary), page: input.page, pageSize: input.pageSize, total };
  });
}
export function getSellerOrder(context: IdentityContext, orderId: string): Promise<SellerStoreOrderDTO> {
  return snapshot(context, async tx => {
    const order = await tx.storeOrder.findFirst({ where: { id: orderId, store: { ownerId: context.actorId }, checkoutOrder: { paidAt: { not: null } } },
      include: { ...fulfillmentInclude, cancellation: true, store: true, items: { orderBy: { id: "asc" } },
        checkoutOrder: { include: { successfulPayment: true, deliverySnapshot: true } }, statusHistory: { orderBy: { createdAt: "asc" } } } });
    if (!order) throw missing();
    const result = summary(order), source = await catalog(tx, order.items);
    return { isOwnStore: order.buyerId === order.store.ownerId, ...result, ...fulfillmentDTO(order), ...resolutionDTO(order, order.store.status), items: order.items.map(item => snapshotItemDTO(item, source)),
      delivery: deliveryDTO(order.checkoutOrder.deliverySnapshot), financial: { commissionRateBps: order.commissionRateBps,
        platformFeeMinor: order.platformFeeMinor.toString(), sellerAmountMinor: order.sellerAmountMinor.toString() },
      history: orderTimeline(order.statusHistory, order.version), availableActions: sellerActions(order, order.store.status) };
  });
}
/** Shared by the dashboard and queue: elapsed hours, independent of calendar days and DST. */
export function shippedAttentionFrom(asOf: Date, thresholdDays: number) {
  if (!Number.isInteger(thresholdDays) || thresholdDays < 1 || thresholdDays > 90) throw new Error("Invalid attention threshold");
  return Prisma.sql`FROM "StoreOrder" o
      JOIN "CheckoutOrder" c ON c."id" = o."checkoutOrderId" AND c."buyerId" = o."buyerId"
      JOIN "Payment" p ON p."id" = c."successfulPaymentId" AND p."checkoutOrderId" = c."id"
      JOIN "PaymentAllocation" a ON a."storeOrderId" = o."id" AND a."checkoutOrderId" = c."id"
        AND a."paymentId" = p."id" AND a."storeId" = o."storeId"
      JOIN "Shipment" s ON s."storeOrderId" = o."id"
      WHERE c."status" = 'PAID' AND c."paidAt" IS NOT NULL AND p."paidAt" IS NOT NULL
        AND p."status" IN ('PAID', 'PARTIALLY_REFUNDED') AND p."totalAmountMinor" = c."totalAmountMinor"
        AND p."currency" = c."currency" AND c."currency" = 'UAH' AND o."currency" = 'UAH' AND a."currency" = 'UAH'
        AND a."grossAmountMinor" = o."itemsSubtotalMinor" AND a."commissionRateBps" = o."commissionRateBps"
        AND a."platformFeeMinor" = o."platformFeeMinor" AND a."sellerAmountMinor" = o."sellerAmountMinor"
        AND o."status" = 'SHIPPED' AND a."status" = 'HELD' AND s."status" = 'SHIPPED'
        AND o."shippedAt" = s."shippedAt" AND s."receivedConfirmedAt" IS NULL
        AND length(btrim(s."carrier")) > 0 AND length(btrim(s."trackingNumber")) > 0
        AND ${asOf.toISOString()}::timestamptz > o."shippedAt" + ${thresholdDays * 24} * interval '1 hour'`;
}
export async function readShippedAttentionCount(tx: Tx, asOf: Date, thresholdDays: number): Promise<number> {
  const totals = await tx.$queryRaw<{ total: bigint }[]>(Prisma.sql`SELECT count(*) AS "total" ${shippedAttentionFrom(asOf, thresholdDays)}`);
  const total = totals[0]!.total;
  if (total < 0n || total > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("Attention count exceeds safe range");
  return Number(total);
}
/** Caller supplies one snapshot clock and the setting read once inside that transaction. */
export async function readShippedAttention(tx: Tx, input: AttentionInput, asOf: Date, thresholdDays: number): Promise<ShippedAttentionListDTO> {
    const from = shippedAttentionFrom(asOf, thresholdDays);
    // Epoch values preserve the instant even when the connection formats timestamptz in a non-UTC zone.
    const rows = await tx.$queryRaw<{ id: string; shippedAtEpochMs: bigint; attentionAfterEpochMs: bigint }[]>(Prisma.sql`
      SELECT o."id", (extract(epoch FROM o."shippedAt") * 1000)::bigint AS "shippedAtEpochMs",
        (extract(epoch FROM (o."shippedAt" + ${thresholdDays * 24} * interval '1 hour')) * 1000)::bigint AS "attentionAfterEpochMs" ${from}
      ORDER BY o."shippedAt" ASC, o."id" ASC LIMIT ${input.pageSize} OFFSET ${(input.page - 1) * input.pageSize}`);
    const total = await readShippedAttentionCount(tx, asOf, thresholdDays);
    const orders = await tx.storeOrder.findMany({ where: { id: { in: rows.map(row => row.id) } },
      include: { ...fulfillmentInclude, store: { include: { owner: { select: { status: true } } } } } });
    const byId = new Map(orders.map(order => [order.id, order]));
    return { items: rows.map(row => {
      const order = byId.get(row.id); if (!order) throw new Error("Attention order disappeared inside its snapshot");
      assertPaidLineage(order);
      if (!hasMatchingShippedFacts(order)) throw new Error("Inconsistent attention shipment facts");
      return { storeOrderId: order.id, publicNumber: order.publicNumber,
        store: { id: order.storeId, name: order.storeNameSnapshot ?? "Магазин замовлення", status: order.store.status },
        ownerBlocked: order.store.owner.status === "BLOCKED", shippedAt: new Date(Number(row.shippedAtEpochMs)).toISOString(),
        attentionAfter: new Date(Number(row.attentionAfterEpochMs)).toISOString(),
        carrier: order.shipment!.carrier!, trackingNumber: order.shipment!.trackingNumber!, currency: "UAH" as const,
        itemsSubtotalMinor: order.itemsSubtotalMinor.toString(), status: "SHIPPED" as const, allocationStatus: "HELD" as const,
        hasActiveDispute: hasActiveDispute(order), hasActiveReturn: hasActiveReturn(order) };
    }), page: input.page, pageSize: input.pageSize, total, thresholdDays, asOf: asOf.toISOString() };
}
/** Fixed elapsed duration, calculated by PostgreSQL from the one snapshot's asOf. */
export function getShippedAttention(context: IdentityContext, input: AttentionInput): Promise<ShippedAttentionListDTO> {
  return snapshot(context, async tx => {
    const asOf = await dbNow(tx), thresholdDays = await readShippedAttentionDays(tx);
    return readShippedAttention(tx, input, asOf, thresholdDays);
  }, true);
}
