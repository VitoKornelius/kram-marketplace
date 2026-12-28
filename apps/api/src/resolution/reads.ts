import type { AdminResolutionOrderDTO, DisputeDetailDTO, DisputeListDTO, ResolutionContext } from "@marketplace/shared";
import type { Prisma } from "../generated/prisma/client.js";
import { db } from "../db.js";
import { catalog, missing, type IdentityContext, type Tx } from "../checkout/locks.js";
import { snapshotItemDTO } from "../checkout/reads.js";
import { assertPaidLineage, deniedReturnTrace, shipmentDTO } from "../fulfillment/state.js";
import { orderTimeline } from "../fulfillment/timeline.js";
import { resolutionIdentity } from "./locks.js";
import { assertUnresolved, disputeSummary, resolutionDTO, resolutionInclude } from "./state.js";
import type { DisputeListInput } from "./validation.js";
import { activeEvidencePhase, cleanReturnFacts, conditionalDecision, evidenceBudgets, linkedDispatchedReturn, returnSummary } from "../returns/state.js";

async function snapshot<T>(context: IdentityContext, scope: ResolutionContext, read: (tx: Tx) => Promise<T>) {
  return db.$transaction(async tx => {
    await tx.$executeRaw`SET TRANSACTION READ ONLY`;
    await resolutionIdentity(tx, context, scope);
    return read(tx);
  }, { isolationLevel: "RepeatableRead", maxWait: 2000, timeout: 10000 });
}
function disputeScope(context: IdentityContext, scope: ResolutionContext): Prisma.DisputeWhereInput {
  return { ...(scope === "BUYER" ? { buyerId: context.actorId } : scope === "SELLER" ? { store: { ownerId: context.actorId } } : {}),
    storeOrder: { checkoutOrder: { paidAt: { not: null } } } };
}
export function getDisputes(context: IdentityContext, scope: ResolutionContext, input: DisputeListInput): Promise<DisputeListDTO> {
  return snapshot(context, scope, async tx => {
    const where: Prisma.DisputeWhereInput = { ...disputeScope(context, scope), ...(input.status ? { status: input.status } : {}) };
    const rows = await tx.dispute.findMany({ where, include: { storeOrder: { select: { publicNumber: true } } },
      orderBy: [{ openedAt: "desc" }, { id: "desc" }], skip: (input.page - 1) * input.pageSize, take: input.pageSize });
    const total = await tx.dispute.count({ where });
    return { items: rows.map(row => disputeSummary(row, row.storeOrder.publicNumber)), page: input.page, pageSize: input.pageSize, total };
  });
}
export function getDispute(context: IdentityContext, disputeId: string, scope: ResolutionContext): Promise<DisputeDetailDTO> {
  return snapshot(context, scope, async tx => {
    const dispute = await tx.dispute.findFirst({ where: { id: disputeId, ...disputeScope(context, scope) }, include: {
      storeOrder: { include: resolutionInclude }, evidence: { include: { uploadedFile: true }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] },
    } });
    if (!dispute) throw missing();
    const order = dispute.storeOrder; assertPaidLineage(order);
    let actionable = true;
    try { assertUnresolved(order, true); } catch { actionable = false; }
    const phase = activeEvidencePhase(order), budgets = evidenceBudgets(dispute.evidence, context.actorId);
    const budget = budgets.find(value => value.phase === phase);
    const mutable = actionable && dispute.version < 2147483647;
    const dispatched = linkedDispatchedReturn(order), denial = deniedReturnTrace(order), child = order.returnRequest;
    const settlement = mutable && !dispatched && order.version < 2147483647 && order.paymentAllocation.version < 2147483647;
    const requiredAvailable = mutable && (!child || child.version < 2147483647 && cleanReturnFacts(order)
      && (dispatched || child.disputeId === null && ["REJECTED", "CANCELLED"].includes(child.status)));
    const requiredReturnOutcome = conditionalDecision(dispute) ? child?.status === "REFUNDED" ? "REFUNDED" as const
      : denial ? "DENIED_RECEIPT" as const : "PENDING" as const : null;
    const prefix = scope === "BUYER" ? "" : scope === "SELLER" ? "/seller" : "/admin";
    const conversation = await tx.conversation.findUnique({ where: { buyerId_storeId: { buyerId: order.buyerId, storeId: order.storeId } }, select: { id: true } });
    return { ...disputeSummary(dispute, order.publicNumber), conversationId: conversation?.id ?? null, description: dispute.description, decisionReason: dispute.decisionReason,
      evidence: dispute.evidence.map(entry => {
        const upload = entry.uploadedFile;
        const verified = !!upload && upload.deletedAt === null && upload.purpose === "DISPUTE_EVIDENCE"
          && upload.disputeId === disputeId && upload.productId === null && upload.ownerUserId === entry.uploadedByUserId
          && upload.mimeType === "image/webp" && upload.storageKey === entry.storageKey;
        const isBuyer = entry.uploadedByUserId === order.buyerId, isSeller = entry.uploadedByUserId === order.store.ownerId;
        if (!isBuyer && !isSeller) throw new Error("Evidence uploader is not a dispute participant");
        return { id: entry.id, authorContext: isBuyer && isSeller ? "BUYER_AND_SELLER" as const : isBuyer ? "BUYER" as const : "SELLER" as const,
          phase: entry.phase as "DISPUTE" | "RETURN_RECEIPT", description: entry.description, imagePath: verified ? `${prefix}/disputes/${disputeId}/uploads/${upload!.id}` : null,
          imageUnavailable: !!(entry.uploadedFileId || entry.storageKey || entry.imageUrl) && !verified, createdAt: entry.createdAt.toISOString() };
      }), order: { status: order.status, allocationStatus: order.paymentAllocation.status, version: order.version,
        currency: "UAH", itemsSubtotalMinor: order.itemsSubtotalMinor.toString(), shipment: shipmentDTO(order.shipment) },
      canAddEvidence: scope !== "ADMIN" && !!budget && dispute.version < 2147483647 && budget.ownEntries < budget.ownEntryLimit && budget.totalEntries < budget.totalEntryLimit
        && (scope !== "SELLER" || ["ACTIVE", "BLOCKED"].includes(order.store.status)),
      availableAdminActions: scope === "ADMIN" && mutable ? [ ...(dispute.status === "OPEN" ? ["TAKE" as const] : []),
        ...(settlement ? ["RESOLVE_STORE" as const, "RESOLVE_BUYER_NO_RETURN" as const] : []),
        ...(requiredAvailable ? ["RESOLVE_BUYER_RETURN_REQUIRED" as const] : []) ] : [],
      returnWorkflowAvailable: requiredAvailable || !!child,
      returnRequest: child ? returnSummary(child, order.publicNumber, dispute, !!denial) : null,
      requiredReturnPending: requiredReturnOutcome === "PENDING", requiredReturnOutcome,
      activeEvidencePhase: phase, evidencePhases: budgets };
  });
}
async function adminOrder(tx: Tx, orderId: string): Promise<AdminResolutionOrderDTO> {
  const order = await tx.storeOrder.findFirst({ where: { id: orderId, checkoutOrder: { paidAt: { not: null } } }, include: resolutionInclude });
  if (!order) throw missing();
  assertPaidLineage(order);
  const source = await catalog(tx, order.items);
  return { id: order.id, publicNumber: order.publicNumber, status: order.status, version: order.version,
    store: { id: order.storeId, name: order.storeNameSnapshot ?? "Магазин замовлення" }, currency: "UAH",
    itemsSubtotalMinor: order.itemsSubtotalMinor.toString(), createdAt: order.createdAt.toISOString(), paidAt: order.checkoutOrder.paidAt!.toISOString(),
    shipment: shipmentDTO(order.shipment), allocationStatus: order.paymentAllocation.status,
    paymentStatus: order.checkoutOrder.successfulPayment!.status, ...resolutionDTO(order),
    financial: { commissionRateBps: order.commissionRateBps, platformFeeMinor: order.platformFeeMinor.toString(), sellerAmountMinor: order.sellerAmountMinor.toString() },
    items: order.items.map(item => snapshotItemDTO(item, source)), history: orderTimeline(order.statusHistory, order.version) };
}
export function getAdminOrder(context: IdentityContext, orderId: string) {
  return snapshot(context, "ADMIN", tx => adminOrder(tx, orderId));
}
export function getAdminOrders(context: IdentityContext, publicNumber: string) {
  return snapshot(context, "ADMIN", async tx => {
    const order = await tx.storeOrder.findFirst({ where: { publicNumber, checkoutOrder: { paidAt: { not: null } } }, select: { id: true } });
    return { items: order ? [await adminOrder(tx, order.id)] : [] };
  });
}
