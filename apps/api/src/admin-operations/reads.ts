import type { AdminDashboardDTO, AdminFinanceDTO, AdminOrderIndexDTO, AdminOrderSummaryDTO,
  AdminPaymentDetailDTO, AdminPaymentListDTO, AdminPaymentSummaryDTO } from "@marketplace/shared";
import { REPORT_TARGET_TYPES } from "@marketplace/shared";
import { Prisma } from "../generated/prisma/client.js";
import { db } from "../db.js";
import { ApiError } from "../errors.js";
import { dbNow, identity, missing, type IdentityContext, type Tx } from "../checkout/locks.js";
import { readShippedAttentionCount } from "../fulfillment/reads.js";
import { readShippedAttentionDays } from "../platform-settings/reads.js";
import { assertFinanceLineage, inconsistentFinance, readFinance, safeCount } from "./finance.js";
import type { OrderIndexInput, PaymentsInput } from "./validation.js";

async function snapshot<T>(context: IdentityContext, read: (tx: Tx, asOf: Date) => Promise<T>): Promise<T> {
  return db.$transaction(async tx => {
    await tx.$executeRaw`SET TRANSACTION READ ONLY`;
    await identity(tx, context, true);
    const user = await tx.user.findUnique({ where: { id: context.actorId }, select: { role: true } });
    if (user?.role !== "ADMIN") throw new ApiError(403, "FORBIDDEN", "Недостатньо прав для цієї дії.");
    return read(tx, await dbNow(tx));
  }, { isolationLevel: "RepeatableRead", maxWait: 2000, timeout: 10000 });
}

export const paymentSelect = {
  id: true, publicNumber: true, status: true, provider: true, totalAmountMinor: true, currency: true, version: true,
  createdAt: true, processingAt: true, paidAt: true, failedAt: true,
  checkoutOrder: { select: { id: true, publicNumber: true } },
} satisfies Prisma.PaymentSelect;
type PaymentSummary = Prisma.PaymentGetPayload<{ select: typeof paymentSelect }>;
function paymentDTO(row: PaymentSummary): AdminPaymentSummaryDTO {
  if (row.currency !== "UAH" || row.provider !== "DEMO" || row.totalAmountMinor < 0n) inconsistentFinance();
  return { id: row.id, publicNumber: row.publicNumber.toString(), status: row.status, provider: "DEMO", currency: "UAH",
    totalAmountMinor: row.totalAmountMinor.toString(), version: row.version,
    checkout: { id: row.checkoutOrder.id, publicNumber: row.checkoutOrder.publicNumber.toString() },
    createdAt: row.createdAt.toISOString(), processingAt: row.processingAt?.toISOString() ?? null,
    paidAt: row.paidAt?.toISOString() ?? null, failedAt: row.failedAt?.toISOString() ?? null };
}

export function getAdminFinance(context: IdentityContext): Promise<AdminFinanceDTO> {
  return snapshot(context, readFinance);
}
export function getAdminPayments(context: IdentityContext, input: PaymentsInput): Promise<AdminPaymentListDTO> {
  return snapshot(context, async (tx, asOf) => {
    await assertFinanceLineage(tx);
    const where: Prisma.PaymentWhereInput = { ...(input.status ? { status: input.status } : {}),
      ...(input.publicNumber ? { publicNumber: BigInt(input.publicNumber) } : {}) };
    const rows = await tx.payment.findMany({ where, select: paymentSelect, orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      skip: (input.page - 1) * input.pageSize, take: input.pageSize });
    return { items: rows.map(paymentDTO), page: input.page, pageSize: input.pageSize,
      total: safeCount(await tx.payment.count({ where })), asOf: asOf.toISOString() };
  });
}
export function getAdminPayment(context: IdentityContext, paymentId: string): Promise<AdminPaymentDetailDTO> {
  return snapshot(context, async (tx, asOf) => {
    const row = await tx.payment.findUnique({ where: { id: paymentId }, select: { ...paymentSelect, allocations: {
      orderBy: [{ createdAt: "asc" }, { id: "asc" }], select: {
        id: true, status: true, version: true, currency: true, grossAmountMinor: true, commissionRateBps: true,
        platformFeeMinor: true, sellerAmountMinor: true, heldAt: true, disputedAt: true, releasedAt: true, refundedAt: true, paidOutAt: true,
        store: { select: { id: true, name: true, status: true, owner: { select: { status: true } } } },
        storeOrder: { select: { id: true, publicNumber: true, status: true } },
        statusHistory: { orderBy: [{ createdAt: "asc" }, { id: "asc" }], select: {
          id: true, fromStatus: true, toStatus: true, actorType: true, createdAt: true,
        } },
      },
    } } });
    if (!row) throw missing();
    await assertFinanceLineage(tx);
    return { ...paymentDTO(row), asOf: asOf.toISOString(), allocations: row.allocations.map(allocation => ({
      id: allocation.id, status: allocation.status, version: allocation.version,
      store: { id: allocation.store.id, name: allocation.store.name, status: allocation.store.status,
        ownerBlocked: allocation.store.owner.status === "BLOCKED" },
      order: { id: allocation.storeOrder.id, publicNumber: allocation.storeOrder.publicNumber, status: allocation.storeOrder.status },
      currency: "UAH", grossAmountMinor: allocation.grossAmountMinor.toString(), commissionRateBps: allocation.commissionRateBps,
      platformFeeMinor: allocation.platformFeeMinor.toString(), sellerAmountMinor: allocation.sellerAmountMinor.toString(),
      heldAt: allocation.heldAt?.toISOString() ?? null, disputedAt: allocation.disputedAt?.toISOString() ?? null,
      releasedAt: allocation.releasedAt?.toISOString() ?? null, refundedAt: allocation.refundedAt?.toISOString() ?? null,
      paidOutAt: allocation.paidOutAt?.toISOString() ?? null,
      history: allocation.statusHistory.map(event => ({ id: event.id, fromStatus: event.fromStatus, toStatus: event.toStatus,
        actorType: event.actorType, createdAt: event.createdAt.toISOString() })),
    })) };
  });
}

export const paidOrdersWhere: Prisma.StoreOrderWhereInput = {
  checkoutOrder: { status: "PAID", paidAt: { not: null } }, status: { notIn: ["PENDING_PAYMENT", "EXPIRED"] },
};
export const blockedSellerObligationsWhere: Prisma.StoreOrderWhereInput = {
  status: { in: ["PAID", "CONFIRMED", "PROCESSING", "SHIPPED", "DISPUTED"] },
  OR: [{ store: { status: "BLOCKED" } }, { store: { owner: { status: "BLOCKED" } } }],
};
export function orderIndexWhere(input: OrderIndexInput): Prisma.StoreOrderWhereInput {
  return { AND: [paidOrdersWhere,
    ...(input.publicNumber ? [{ publicNumber: input.publicNumber }] : []),
    ...(input.status ? [{ status: input.status }] : []), ...(input.storeId ? [{ storeId: input.storeId }] : []),
    ...(input.buyerId ? [{ buyerId: input.buyerId }] : []),
    ...(input.blockedSeller === undefined ? [] : [input.blockedSeller ? blockedSellerObligationsWhere : { NOT: blockedSellerObligationsWhere }]),
  ] };
}
export function getAdminOrderIndex(context: IdentityContext, input: OrderIndexInput): Promise<AdminOrderIndexDTO> {
  return snapshot(context, async (tx, asOf) => {
    await assertFinanceLineage(tx);
    const where = orderIndexWhere(input);
    const rows = await tx.storeOrder.findMany({ where, orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      skip: (input.page - 1) * input.pageSize, take: input.pageSize, select: {
        id: true, publicNumber: true, status: true, version: true, storeId: true, buyerId: true, checkoutOrderId: true,
        currency: true, itemsSubtotalMinor: true, createdAt: true, shippedAt: true,
        store: { select: { id: true, name: true, status: true, owner: { select: { status: true } } } },
        checkoutOrder: { select: { paidAt: true, successfulPaymentId: true } },
        paymentAllocation: { select: { status: true } }, _count: { select: { items: true } },
      } });
    const items: AdminOrderSummaryDTO[] = rows.map(row => {
      if (row.status === "PENDING_PAYMENT" || row.status === "EXPIRED" || !row.checkoutOrder.paidAt
        || !row.checkoutOrder.successfulPaymentId || !row.paymentAllocation || row.currency !== "UAH") inconsistentFinance();
      const ownerBlocked = row.store.owner.status === "BLOCKED";
      return { id: row.id, publicNumber: row.publicNumber, status: row.status, version: row.version,
        store: { id: row.store.id, name: row.store.name, status: row.store.status, ownerBlocked },
        buyerId: row.buyerId, checkoutId: row.checkoutOrderId, paymentId: row.checkoutOrder.successfulPaymentId,
        currency: "UAH", itemsSubtotalMinor: row.itemsSubtotalMinor.toString(), allocationStatus: row.paymentAllocation.status,
        blockedSellerObligation: (ownerBlocked || row.store.status === "BLOCKED")
          && ["PAID", "CONFIRMED", "PROCESSING", "SHIPPED", "DISPUTED"].includes(row.status),
        lineCount: safeCount(row._count.items), createdAt: row.createdAt.toISOString(),
        paidAt: row.checkoutOrder.paidAt.toISOString(), shippedAt: row.shippedAt?.toISOString() ?? null };
    });
    return { items, page: input.page, pageSize: input.pageSize, total: safeCount(await tx.storeOrder.count({ where })), asOf: asOf.toISOString() };
  });
}
export function getAdminDashboard(context: IdentityContext): Promise<AdminDashboardDTO> {
  return snapshot(context, async (tx, asOf) => {
    const thresholdDays = await readShippedAttentionDays(tx), finance = await readFinance(tx, asOf);
    const counts = { users: safeCount(await tx.user.count()), activeStores: safeCount(await tx.store.count({ where: { status: "ACTIVE" } })),
      activeProducts: safeCount(await tx.product.count({ where: { publicationStatus: "ACTIVE" } })),
      paidOrders: safeCount(await tx.storeOrder.count({ where: paidOrdersWhere })) };
    return { asOf: asOf.toISOString(), counts, finance, shippedAttentionThresholdDays: thresholdDays, actions: [
      { key: "PENDING_STORES", count: safeCount(await tx.store.count({ where: { status: "PENDING_REVIEW" } })), href: "/admin/stores?status=PENDING_REVIEW" },
      { key: "OPEN_DISPUTES", count: safeCount(await tx.dispute.count({ where: { status: "OPEN" } })), href: "/admin/disputes?status=OPEN" },
      { key: "UNDER_REVIEW_DISPUTES", count: safeCount(await tx.dispute.count({ where: { status: "UNDER_REVIEW" } })), href: "/admin/disputes?status=UNDER_REVIEW" },
      { key: "OPEN_REPORTS", count: safeCount(await tx.moderationReport.count({ where: { status: "OPEN",
        targetType: { in: [...REPORT_TARGET_TYPES] } } })), href: "/admin/reports?status=OPEN" },
      { key: "UNDER_REVIEW_REPORTS", count: safeCount(await tx.moderationReport.count({ where: { status: "UNDER_REVIEW",
        targetType: { in: [...REPORT_TARGET_TYPES] } } })), href: "/admin/reports?status=UNDER_REVIEW" },
      { key: "SHIPPED_ATTENTION", count: await readShippedAttentionCount(tx, asOf, thresholdDays), href: "/admin/orders/shipped-attention" },
      { key: "BLOCKED_SELLER_OBLIGATIONS", count: safeCount(await tx.storeOrder.count({ where: { AND: [paidOrdersWhere, blockedSellerObligationsWhere] } })), href: "/admin/orders?blockedSeller=true" },
    ] };
  });
}
