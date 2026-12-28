import type { ResolutionContext, ReturnAction, ReturnAvailableAction, ReturnDetailDTO, ReturnListDTO } from "@marketplace/shared";
import type { Prisma } from "../generated/prisma/client.js";
import { db } from "../db.js";
import { catalog, missing, type IdentityContext, type Tx } from "../checkout/locks.js";
import { snapshotItemDTO } from "../checkout/reads.js";
import { assertPaidLineage, deniedReturnTrace, shipmentDTO } from "../fulfillment/state.js";
import { resolutionIdentity } from "../resolution/locks.js";
import { disputeSummary, resolutionInclude } from "../resolution/state.js";
import { returnActionBlock, returnCapacity, returnSummary } from "./state.js";
import type { ReturnListInput } from "./validation.js";

async function snapshot<T>(context: IdentityContext, scope: ResolutionContext, read: (tx: Tx) => Promise<T>) {
  return db.$transaction(async tx => {
    await tx.$executeRaw`SET TRANSACTION READ ONLY`;
    await resolutionIdentity(tx, context, scope);
    return read(tx);
  }, { isolationLevel: "RepeatableRead", maxWait: 2000, timeout: 10000 });
}
function visibility(context: IdentityContext, scope: ResolutionContext): Prisma.ReturnRequestWhereInput {
  return { ...(scope === "BUYER" ? { buyerId: context.actorId } : scope === "SELLER" ? { store: { ownerId: context.actorId } } : {}),
    storeOrder: { checkoutOrder: { paidAt: { not: null } } } };
}
export function getReturns(context: IdentityContext, scope: ResolutionContext, input: ReturnListInput): Promise<ReturnListDTO> {
  return snapshot(context, scope, async tx => {
    const where: Prisma.ReturnRequestWhereInput = { ...visibility(context, scope), ...(input.status ? { status: input.status } : {}) };
    const rows = await tx.returnRequest.findMany({ where, include: { storeOrder: { include: resolutionInclude } },
      orderBy: [{ requestedAt: "desc" }, { id: "desc" }], skip: (input.page - 1) * input.pageSize, take: input.pageSize });
    const total = await tx.returnRequest.count({ where });
    return { items: rows.map(row => returnSummary(row, row.storeOrder.publicNumber, row.storeOrder.dispute, !!deniedReturnTrace(row.storeOrder))),
      page: input.page, pageSize: input.pageSize, total };
  });
}
export function getReturn(context: IdentityContext, returnId: string, scope: ResolutionContext): Promise<ReturnDetailDTO> {
  return snapshot(context, scope, async tx => {
    const row = await tx.returnRequest.findFirst({ where: { id: returnId, ...visibility(context, scope) }, include: {
      events: { orderBy: { returnVersion: "asc" } }, storeOrder: { include: resolutionInclude },
    } });
    if (!row) throw missing();
    const order = row.storeOrder; assertPaidLineage(order);
    const denial = deniedReturnTrace(order), source = await catalog(tx, order.items);
    const possible: ReturnAvailableAction[] = scope === "BUYER" ? ["CANCEL", "SHIP", "ESCALATE"]
      : scope === "SELLER" ? ["APPROVE", "REJECT", "RECEIVE_AND_REFUND"] : ["RECEIVE_AND_REFUND", "DENY_RECEIPT_AND_RELEASE"];
    const validStore = scope !== "SELLER" || ["ACTIVE", "BLOCKED"].includes(order.store.status);
    const eligible = possible.filter(action => validStore && returnActionBlock(order, scope, action) === null);
    const availableActions = eligible.filter(action => returnCapacity(order, action));
    const actionBlockReason = availableActions.length ? null : eligible.length ? "VERSION_LIMIT" as const
      : !validStore ? "STATE_CONFLICT" as const : possible.map(action => returnActionBlock(order, scope, action)).find(block => block !== "STATUS") ?? "STATUS";
    return { ...returnSummary(row, order.publicNumber, order.dispute, !!denial), comment: row.comment, decisionReason: row.decisionReason,
      approvedAt: row.approvedAt?.toISOString() ?? null, rejectedAt: row.rejectedAt?.toISOString() ?? null,
      returnShippedAt: row.returnShippedAt?.toISOString() ?? null, returnReceivedAt: row.returnReceivedAt?.toISOString() ?? null,
      refundedAt: row.refundedAt?.toISOString() ?? null, restockedAt: row.restockedAt?.toISOString() ?? null,
      returnCarrier: row.returnCarrier, returnTrackingNumber: row.returnTrackingNumber, restockDecision: row.restockDecision,
      receiptAdjudication: denial ? { finding: denial.finding, reason: denial.event.reason!, decidedAt: denial.event.createdAt.toISOString(), authority: "ADMIN" } : null,
      order: { status: order.status, version: order.version, allocationStatus: order.paymentAllocation.status, currency: "UAH",
        itemsSubtotalMinor: order.itemsSubtotalMinor.toString(), shipment: shipmentDTO(order.shipment), items: order.items.map(item => snapshotItemDTO(item, source)) },
      dispute: order.dispute ? disputeSummary(order.dispute, order.publicNumber) : null,
      history: row.events.map(event => {
        const value = event.metadata, metadata = value && typeof value === "object" && !Array.isArray(value) ? value : {};
        const restockDecision = metadata.restockDecision === "RESTOCK" || metadata.restockDecision === "DO_NOT_RESTOCK" ? metadata.restockDecision : "PENDING";
        const finding = metadata.finding === "NOT_RECEIVED" || metadata.finding === "RECEIPT_NOT_PROVEN" || metadata.finding === "INVALID_TRACKING" ? metadata.finding : null;
        return { id: event.id, action: event.action as ReturnAction, fromStatus: event.fromStatus, toStatus: event.toStatus,
          version: event.returnVersion, actorType: event.actorType, reason: event.reason, occurredAt: event.createdAt.toISOString(), restockDecision, finding };
      }), availableActions, actionBlockReason,
      availableRestockDecisions: availableActions.includes("RECEIVE_AND_REFUND") ? scope === "ADMIN" ? ["DO_NOT_RESTOCK"] : ["RESTOCK", "DO_NOT_RESTOCK"] : [] };
  });
}
