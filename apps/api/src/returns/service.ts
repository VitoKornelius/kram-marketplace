import { appendSystemMessage } from "../chat/service.js";
import type { AdminReceiveReturnInput, CancelReturnInput, DecideReturnInput, DenyReturnReceiptInput, ReceiveReturnInput,
  RequestReturnInput, ResolutionContext, ResolutionReceipt, ResolveDisputeInput, ReturnAction, ReturnReceipt, ShipReturnInput } from "@marketplace/shared";
import type { Prisma, ReturnRequest } from "../generated/prisma/client.js";
import { db } from "../db.js";
import { ApiError } from "../errors.js";
import { ensureReviewReminder } from "../reviews/reminders.js";
import { runIdempotentOperation } from "../common/idempotency.js";
import { canAdvance, dbNow, missing, type IdentityContext, type OperationContext, type Tx } from "../checkout/locks.js";
import { assertPaidLineage } from "../fulfillment/state.js";
import { disputePreflight, lockResolution, preflightResolution, resolutionIdentity } from "../resolution/locks.js";
import { assertNotFuture, assertUnresolved, statusConflict, version, type ResolutionState } from "../resolution/state.js";
import { actorType, success, notices, notify, parties, history, allocationHistory, audit, refundAggregate, restock } from "./primitives.js";
import { assertReturnAction, cleanReturnFacts, evidenceBudgets, linkedDispatchedReturn, orderReturnCapability,
  returnCapacity, returnSummary } from "./state.js";

export async function returnPreflight(context: IdentityContext, returnId: string, scope: ResolutionContext) {
  await resolutionIdentity(db, context, scope);
  const row = await db.returnRequest.findUnique({ where: { id: returnId }, select: { storeOrderId: true } });
  if (!row) throw missing();
  await preflightResolution(context, row.storeOrderId, scope);
  return row.storeOrderId;
}
export async function returnEvent(tx: Tx, row: ReturnRequest, fromStatus: ReturnRequest["status"] | null, action: ReturnAction,
  context: OperationContext, scope: ResolutionContext, reason: string | null, now: Date, metadata: Prisma.InputJsonObject = {}) {
  return tx.returnRequestEvent.create({ data: { returnRequestId: row.id, returnVersion: row.version, fromStatus, toStatus: row.status,
    action, actorType: actorType(scope), actorUserId: context.actorId, reason, createdAt: now,
    metadata: { schemaVersion: 1, disputeId: row.disputeId, restockDecision: row.restockDecision, ...metadata } } });
}
const returnNoticeTypes = {
  REQUEST: "RETURN_REQUESTED", APPROVE: "RETURN_APPROVED", REJECT: "RETURN_REJECTED", CANCEL: "RETURN_CANCELLED",
  SHIP: "RETURN_SHIPPED", RECEIVE: "RETURN_RECEIVED", REFUND: "RETURN_REFUNDED",
  ADMIN_RETURN_REQUIRED: "RETURN_APPROVED", ADMIN_RETURN_DENIED: "RETURN_RECEIPT_DENIED",
} satisfies Record<Exclude<ReturnAction, "DISPUTE_LINKED">, string>;
async function returnNotices(tx: Tx, order: ResolutionState, row: ReturnRequest, action: keyof typeof returnNoticeTypes, eventId: string, now: Date) {
  const notice = { type: returnNoticeTypes[action],
    title: action === "ADMIN_RETURN_DENIED" ? "Рішення щодо отримання повернення" : "Оновлення повернення",
    body: action === "ADMIN_RETURN_REQUIRED" ? "Рішення ухвалено; повернення товарів ще триває. Перегляньте умови та історію повернення."
      : action === "ADMIN_RETURN_DENIED" ? "Адміністратор ухвалив окреме рішення щодо отримання повернення. Перегляньте його обґрунтування та первісне рішення у справі."
      : "Стан повернення товарів змінено. Перегляньте деталі та історію повернення." };
  const recipients: { id: string; scope: ResolutionContext }[] = [{ id: order.buyerId, scope: "BUYER" }, { id: order.store.ownerId, scope: "SELLER" }];
  if (order.dispute) {
    const admins = await tx.user.findMany({ where: { role: "ADMIN", status: "ACTIVE",
      ...(order.dispute.assignedAdminId ? { id: order.dispute.assignedAdminId } : {}) }, select: { id: true } });
    recipients.push(...admins.map(admin => ({ id: admin.id, scope: "ADMIN" as const })));
  }
  for (const recipient of recipients) {
    const prefix = recipient.scope === "BUYER" ? "" : recipient.scope === "SELLER" ? "/seller" : "/admin";
    await tx.notification.create({ data: { recipientUserId: recipient.id, context: recipient.scope, ...notice,
      entityType: "RETURN_REQUEST", entityId: row.id, actionUrl: `${prefix}/returns/${row.id}`, createdAt: now,
      deduplicationKey: `RETURN:${row.id}:${eventId}:${recipient.scope}:${recipient.id}:${notice.type}` } });
  }
}
function receipt(row: ReturnRequest, order: ResolutionState, action: ReturnAction, now: Date,
  patch: Partial<ReturnReceipt> = {}): ReturnReceipt {
  return { action, returnId: row.id, storeOrderId: order.id, status: row.status, version: row.version,
    orderStatus: order.status, orderVersion: order.version, allocationStatus: order.paymentAllocation!.status,
    disputeId: row.disputeId, disputeVersion: row.disputeId ? order.dispute!.version : null,
    restockDecision: row.restockDecision, refundAmountMinor: "0", occurredAt: now.toISOString(), ...patch };
}
function returnInstant(order: ResolutionState, now: Date) {
  assertNotFuture(order, now);
  const r = order.returnRequest;
  if (r && [r.requestedAt, r.approvedAt, r.rejectedAt, r.returnShippedAt, r.returnReceivedAt, r.refundedAt, r.restockedAt,
    order.dispute?.resolvedAt, ...r.events.map(event => event.createdAt)].some(value => value && value > now)) throw statusConflict();
}
function capacity(order: ResolutionState, action: Parameters<typeof returnCapacity>[1]) {
  if (!returnCapacity(order, action)) throw new ApiError(409, "VERSION_LIMIT_REACHED", "Досягнуто межі версій запису.");
}
export async function requestReturn(context: OperationContext, orderId: string, input: RequestReturnInput) {
  await preflightResolution(context, orderId, "BUYER");
  return runIdempotentOperation({ actorUserId: context.actorId, scope: "RETURN_REQUEST", key: context.key, requestId: context.requestId,
    payload: { storeOrderId: orderId, ...input }, execute: async tx => {
      const { order } = await lockResolution(tx, context, orderId, "BUYER");
      assertPaidLineage(order);
      const block = orderReturnCapability(order).returnRequestBlockReason;
      if (block === "ALREADY_EXISTS") throw new ApiError(409, "RETURN_ALREADY_EXISTS", "Повернення для цього замовлення вже існує.");
      if (block) throw statusConflict();
      version(input.expectedVersion, order.version);
      const now = await dbNow(tx); returnInstant(order, now);
      const row = await tx.returnRequest.create({ data: { storeOrderId: order.id, buyerId: order.buyerId, storeId: order.storeId,
        reason: input.reason, comment: input.comment ?? null, requestedAt: now, createdAt: now } });
      const event = await returnEvent(tx, row, null, "REQUEST", context, "BUYER", input.comment ?? null, now);
      await returnNotices(tx, order, row, "REQUEST", event.id, now);
      return success(receipt(row, order, "REQUEST", now), 201);
    } });
}
export async function decideReturn(context: OperationContext, returnId: string, action: "APPROVE" | "REJECT", input: DecideReturnInput) {
  const orderId = await returnPreflight(context, returnId, "SELLER");
  return runIdempotentOperation({ actorUserId: context.actorId, scope: `RETURN_${action}_SELLER`, key: context.key, requestId: context.requestId,
    payload: { returnId, ...input }, execute: async tx => {
      const { order } = await lockResolution(tx, context, orderId, "SELLER");
      assertPaidLineage(order); const previous = assertReturnAction(order, "SELLER", action);
      if (previous.id !== returnId) throw missing();
      version(input.expectedVersion, previous.version); capacity(order, action);
      const now = await dbNow(tx); returnInstant(order, now);
      const row = await tx.returnRequest.update({ where: { id: returnId }, data: { status: action === "APPROVE" ? "APPROVED" : "REJECTED",
        decisionReason: input.decisionReason, ...(action === "APPROVE" ? { approvedAt: now, approvedByUserId: context.actorId } : { rejectedAt: now }), version: { increment: 1 } } });
      const event = await returnEvent(tx, row, previous.status, action, context, "SELLER", input.decisionReason, now,
        { previousDecisionReason: previous.decisionReason, nextDecisionReason: input.decisionReason });
      await returnNotices(tx, order, row, action, event.id, now);
      if (action === "APPROVE") await appendSystemMessage(tx, { storeOrderId: order.id, type: "RETURN_APPROVED", entityId: row.id, eventVersionOrId: event.id, occurredAt: now });
      return success(receipt(row, order, action, now));
    } });
}
export async function cancelReturn(context: OperationContext, returnId: string, input: CancelReturnInput) {
  const orderId = await returnPreflight(context, returnId, "BUYER");
  return runIdempotentOperation({ actorUserId: context.actorId, scope: "RETURN_CANCEL_BUYER", key: context.key, requestId: context.requestId,
    payload: { returnId, ...input }, execute: async tx => {
      const { order } = await lockResolution(tx, context, orderId, "BUYER");
      assertPaidLineage(order); const previous = assertReturnAction(order, "BUYER", "CANCEL");
      if (previous.id !== returnId) throw missing();
      version(input.expectedVersion, previous.version); capacity(order, "CANCEL");
      const now = await dbNow(tx); returnInstant(order, now);
      const row = await tx.returnRequest.update({ where: { id: returnId }, data: { status: "CANCELLED", decisionReason: input.reason, version: { increment: 1 } } });
      const event = await returnEvent(tx, row, previous.status, "CANCEL", context, "BUYER", input.reason, now,
        { previousDecisionReason: previous.decisionReason, nextDecisionReason: input.reason });
      await returnNotices(tx, order, row, "CANCEL", event.id, now);
      return success(receipt(row, order, "CANCEL", now));
    } });
}
export async function shipReturn(context: OperationContext, returnId: string, input: ShipReturnInput) {
  const orderId = await returnPreflight(context, returnId, "BUYER");
  return runIdempotentOperation({ actorUserId: context.actorId, scope: "RETURN_SHIP_BUYER", key: context.key, requestId: context.requestId,
    payload: { returnId, ...input }, execute: async tx => {
      const { order } = await lockResolution(tx, context, orderId, "BUYER");
      assertPaidLineage(order); const previous = assertReturnAction(order, "BUYER", "SHIP");
      if (previous.id !== returnId) throw missing();
      version(input.expectedVersion, previous.version); capacity(order, "SHIP");
      const now = await dbNow(tx); returnInstant(order, now);
      const row = await tx.returnRequest.update({ where: { id: returnId }, data: { status: "RETURN_SHIPPED", returnCarrier: input.returnCarrier,
        returnTrackingNumber: input.returnTrackingNumber, returnShippedAt: now, version: { increment: 1 } } });
      const event = await returnEvent(tx, row, previous.status, "SHIP", context, "BUYER", null, now);
      await returnNotices(tx, order, row, "SHIP", event.id, now);
      await appendSystemMessage(tx, { storeOrderId: order.id, type: "RETURN_SHIPPED", entityId: row.id, eventVersionOrId: event.id, occurredAt: now });
      return success(receipt(row, order, "SHIP", now));
    } });
}
/** Runs inside the existing DISPUTE_RESOLVE operation so legacy key hashes stay intact. */
export async function requireReturn(tx: Tx, context: OperationContext, order: ResolutionState, input: ResolveDisputeInput) {
  if (!input.returnRequired || input.expectedReturnVersion === undefined)
    throw new ApiError(409, "RETURN_DETAILS_REQUIRED", "Укажіть актуальне повернення або причину нового повернення.");
  const { dispute, allocation } = assertUnresolved(order, true), previous = order.returnRequest;
  version(input.expectedVersion, dispute.version); canAdvance(dispute.version);
  if (input.expectedReturnVersion === null) {
    if (previous) throw new ApiError(409, "RETURN_ALREADY_EXISTS", "Повернення для цього замовлення вже існує.");
  } else {
    if (!previous || !cleanReturnFacts(order) || (!linkedDispatchedReturn(order)
      && !(previous.disputeId === null && ["REJECTED", "CANCELLED"].includes(previous.status)))) throw statusConflict();
    version(input.expectedReturnVersion, previous.version); canAdvance(previous.version);
  }
  const now = await dbNow(tx); returnInstant(order, now);
  const updated = await tx.dispute.update({ where: { id: dispute.id }, data: { status: "RESOLVED", decision: "BUYER", returnRequired: true,
    decisionReason: input.decisionReason, resolvedAt: now, version: { increment: 1 } } });
  const row = previous ? await tx.returnRequest.update({ where: { id: previous.id }, data: {
    disputeId: dispute.id, status: previous.status === "RETURN_SHIPPED" ? "RETURN_SHIPPED" : "APPROVED", decisionReason: input.decisionReason,
    ...(previous.approvedAt === null ? { approvedAt: now, approvedByUserId: context.actorId } : {}), version: { increment: 1 },
  } }) : await tx.returnRequest.create({ data: { storeOrderId: order.id, buyerId: order.buyerId, storeId: order.storeId, disputeId: dispute.id,
    reason: input.returnRequest!.reason, comment: input.returnRequest!.comment ?? null, status: "APPROVED", approvedAt: now,
    approvedByUserId: context.actorId, decisionReason: input.decisionReason, requestedAt: now, createdAt: now } });
  const event = await returnEvent(tx, row, previous?.status ?? null, "ADMIN_RETURN_REQUIRED", context, "ADMIN", input.decisionReason, now,
    { authority: "ADMIN", previousDecisionReason: previous?.decisionReason ?? null, nextDecisionReason: input.decisionReason, disputeVersion: updated.version });
  await audit(tx, context, "DISPUTE_RESOLVE", "DISPUTE", dispute.id, input.decisionReason,
    { action: "RESOLVE_BUYER_RETURN_REQUIRED", previousVersion: dispute.version, nextVersion: updated.version,
      previousDecision: dispute.decision, nextDecision: "BUYER", returnRequired: true, storeOrderId: order.id, returnId: row.id,
      previousReturnVersion: previous?.version ?? null, nextReturnVersion: row.version }, now);
  await parties(tx, order, event.id, { ...notices.resolved, body: "Рішення ухвалено; повернення товарів ще триває. Умови рішення доступні у справі." }, now, dispute.id);
  await returnNotices(tx, order, row, "ADMIN_RETURN_REQUIRED", event.id, now);
  await appendSystemMessage(tx, { storeOrderId: order.id, type: "DISPUTE_RESOLVED", entityId: dispute.id, eventVersionOrId: String(updated.version), occurredAt: now });
  await appendSystemMessage(tx, { storeOrderId: order.id, type: "RETURN_APPROVED", entityId: row.id, eventVersionOrId: event.id, occurredAt: now, label: "Адміністратор ухвалив обов’язкове повернення товарів." });
  return success<ResolutionReceipt>({ action: "RESOLVE_BUYER_RETURN_REQUIRED", storeOrderId: order.id, status: order.status, version: order.version,
    cancellationId: null, disputeId: dispute.id, disputeVersion: updated.version, allocationStatus: allocation.status,
    refundAmountMinor: "0", occurredAt: now.toISOString(), returnRequest: returnSummary(row, order.publicNumber, updated) });
}
async function reviewEvidence(tx: Tx, order: ResolutionState, context: OperationContext, evidenceIds: string[]) {
  const rows = await tx.disputeEvidence.findMany({ where: { disputeId: order.dispute!.id } });
  if (evidenceIds.some(id => !rows.some(row => row.id === id)))
    throw new ApiError(409, "EVIDENCE_NOT_AVAILABLE", "Вибрані докази не належать до цього спору.");
  return { evidenceIds, evidenceReviewed: true, evidencePhases: evidenceBudgets(rows, context.actorId).map(value => ({ ...value })) };
}
export async function receiveReturn(context: OperationContext, returnId: string, scope: "SELLER" | "ADMIN", input: ReceiveReturnInput | AdminReceiveReturnInput) {
  const orderId = await returnPreflight(context, returnId, scope);
  return runIdempotentOperation({ actorUserId: context.actorId, scope: `RETURN_RECEIVE_${scope}`, key: context.key, requestId: context.requestId,
    payload: { returnId, ...input }, execute: async tx => {
      const { order, siblings } = await lockResolution(tx, context, orderId, scope);
      assertPaidLineage(order); const previous = assertReturnAction(order, scope, "RECEIVE_AND_REFUND");
      if (previous.id !== returnId) throw missing();
      version(input.expectedVersion, previous.version); capacity(order, "RECEIVE_AND_REFUND");
      let review: Prisma.InputJsonObject = {};
      if (scope === "ADMIN") {
        if (!("expectedDisputeVersion" in input) || input.restockDecision !== "DO_NOT_RESTOCK" || !input.evidenceReviewed || !input.evidenceIds.length) throw statusConflict();
        version(input.expectedDisputeVersion, order.dispute!.version);
        review = await reviewEvidence(tx, order, context, input.evidenceIds);
      }
      const aggregate = await refundAggregate(tx, order, siblings);
      let now = await dbNow(tx); returnInstant(order, now);
      const recordReceipt = async (instant: Date) => {
        returnInstant(order, instant);
        const received = await tx.returnRequest.update({ where: { id: returnId }, data: { status: "RETURN_RECEIVED", returnReceivedAt: instant,
          restockDecision: input.restockDecision, version: { increment: 1 } } });
        const event = await returnEvent(tx, received, previous.status, "RECEIVE", context, scope, input.reason, instant, review);
        await returnNotices(tx, order, received, "RECEIVE", event.id, instant);
        await appendSystemMessage(tx, { storeOrderId: order.id, type: "RETURN_RECEIVED", entityId: received.id, eventVersionOrId: event.id, occurredAt: instant });
      };
      if (input.restockDecision === "RESTOCK") now = await restock(tx, order, returnId, context, scope, now, "RETURN", recordReceipt);
      else await recordReceipt(now);
      await tx.storeOrder.update({ where: { id: order.id }, data: { status: "REFUNDED", refundedAt: now, version: { increment: 1 } } });
      await tx.paymentAllocation.update({ where: { id: order.paymentAllocation.id }, data: { status: "REFUNDED", refundedAt: now, version: { increment: 1 } } });
      const row = await tx.returnRequest.update({ where: { id: returnId }, data: { status: "REFUNDED", refundedAt: now,
        ...(input.restockDecision === "RESTOCK" ? { restockedAt: now } : {}), version: { increment: 1 } } });
      const refundEvent = await returnEvent(tx, row, "RETURN_RECEIVED", "REFUND", context, scope, input.reason, now, review);
      if (aggregate.changed) await tx.payment.update({ where: { id: aggregate.id }, data: { status: aggregate.next, version: { increment: 1 } } });
      const event = await history(tx, order, "REFUNDED", context, scope, "RETURN_REFUND", now,
        { returnId, returnVersion: row.version, ...(row.disputeId ? { disputeId: row.disputeId } : {}) });
      await allocationHistory(tx, order, "REFUNDED", context, scope, "RETURN_REFUND", now);
      if (scope === "ADMIN") await audit(tx, context, "RETURN_RECEIVE_AND_REFUND", "RETURN_REQUEST", returnId, input.reason,
        { ...review, storeOrderId: order.id, disputeId: row.disputeId, disputeVersion: order.dispute!.version, previousVersion: previous.version,
          nextVersion: row.version, restockDecision: input.restockDecision, refundAmountMinor: order.itemsSubtotalMinor.toString() }, now);
      await returnNotices(tx, order, row, "REFUND", refundEvent.id, now);
      await notify(tx, { id: order.id, type: "STORE_ORDER" }, event.id, order.buyerId, "BUYER", notices.refunded, now);
      return success(receipt(row, order, "REFUND", now, { orderStatus: "REFUNDED", orderVersion: order.version + 1,
        allocationStatus: "REFUNDED", refundAmountMinor: order.itemsSubtotalMinor.toString() }));
    } });
}
export async function denyReturnReceipt(context: OperationContext, returnId: string, input: DenyReturnReceiptInput) {
  const orderId = await returnPreflight(context, returnId, "ADMIN");
  return runIdempotentOperation({ actorUserId: context.actorId, scope: "RETURN_DENY_RECEIPT_ADMIN", key: context.key, requestId: context.requestId,
    payload: { returnId, ...input }, execute: async tx => {
      const { order, siblings } = await lockResolution(tx, context, orderId, "ADMIN");
      assertPaidLineage(order); const previous = assertReturnAction(order, "ADMIN", "DENY_RECEIPT_AND_RELEASE"), dispute = order.dispute!;
      if (previous.id !== returnId) throw missing();
      version(input.expectedVersion, previous.version); version(input.expectedDisputeVersion, dispute.version); capacity(order, "DENY_RECEIPT_AND_RELEASE");
      const review = await reviewEvidence(tx, order, context, input.evidenceIds);
      await refundAggregate(tx, order, siblings, false);
      const now = await dbNow(tx); returnInstant(order, now);
      const updated = await tx.dispute.update({ where: { id: dispute.id }, data: { version: { increment: 1 },
        ...(dispute.status !== "RESOLVED" ? { status: "RESOLVED", decision: "STORE", returnRequired: false, decisionReason: input.reason, resolvedAt: now } : {}) } });
      const row = await tx.returnRequest.update({ where: { id: returnId }, data: { status: "REJECTED", rejectedAt: previous.rejectedAt ?? now,
        decisionReason: input.reason, version: { increment: 1 } } });
      const metadata = { ...review, finding: input.finding, orderVersion: order.version + 1, disputeVersion: updated.version,
        originalDecision: dispute.decision, originalReturnRequired: dispute.returnRequired, originalDecisionReason: dispute.decisionReason,
        originalResolvedAt: dispute.resolvedAt?.toISOString() ?? null, previousDecisionReason: previous.decisionReason, nextDecisionReason: input.reason };
      const denialEvent = await returnEvent(tx, row, previous.status, "ADMIN_RETURN_DENIED", context, "ADMIN", input.reason, now, metadata);
      await tx.storeOrder.update({ where: { id: order.id }, data: { status: "COMPLETED", completedAt: now, version: { increment: 1 } } });
      await tx.paymentAllocation.update({ where: { id: order.paymentAllocation.id }, data: { status: "RELEASED", releasedAt: now, version: { increment: 1 } } });
      const event = await history(tx, order, "COMPLETED", context, "ADMIN", "DENY_RECEIPT_AND_RELEASE", now,
        { returnId, returnVersion: row.version, disputeId: dispute.id, disputeVersion: updated.version });
      await allocationHistory(tx, order, "RELEASED", context, "ADMIN", "DENY_RECEIPT_AND_RELEASE", now);
      if (dispute.status !== "RESOLVED") {
        await audit(tx, context, "DISPUTE_RESOLVE", "DISPUTE", dispute.id, input.reason,
          { action: "DENY_RECEIPT_AND_RELEASE", previousStatus: dispute.status, nextStatus: updated.status,
            previousDecision: dispute.decision, nextDecision: updated.decision, returnRequired: false,
            previousVersion: dispute.version, nextVersion: updated.version, storeOrderId: order.id, returnId,
            returnEventId: denialEvent.id, paymentAllocationId: order.paymentAllocation.id,
            previousOrderVersion: order.version, nextOrderVersion: order.version + 1 }, now);
        await parties(tx, order, denialEvent.id, notices.resolved, now, dispute.id);
      }
      await audit(tx, context, "RETURN_DENY_RECEIPT_AND_RELEASE", "RETURN_REQUEST", returnId, input.reason,
        { ...metadata, storeOrderId: order.id, disputeId: dispute.id, previousVersion: previous.version, nextVersion: row.version,
          previousDisputeVersion: dispute.version, nextDisputeVersion: updated.version, returnEventId: denialEvent.id, orderHistoryId: event.id,
          previousOrderStatus: order.status, nextOrderStatus: "COMPLETED", previousOrderVersion: order.version, nextOrderVersion: order.version + 1,
          paymentAllocationId: order.paymentAllocation.id, previousAllocationStatus: order.paymentAllocation.status, nextAllocationStatus: "RELEASED",
          previousAllocationVersion: order.paymentAllocation.version, nextAllocationVersion: order.paymentAllocation.version + 1 }, now);
      await returnNotices(tx, order, row, "ADMIN_RETURN_DENIED", denialEvent.id, now);
      await notify(tx, { id: order.id, type: "STORE_ORDER" }, denialEvent.id, order.buyerId, "BUYER",
        { type: "ORDER_COMPLETED", title: "Замовлення завершено адміністратором", body: "Отримання зворотного відправлення не підтверджено. Окреме рішення адміністратора доступне в історії повернення." }, now);
      await notify(tx, { id: order.id, type: "STORE_ORDER" }, denialEvent.id, order.store.ownerId, "SELLER", notices.released, now);
      await ensureReviewReminder(tx, order.id, order.buyerId, now);
      if (dispute.status !== "RESOLVED") await appendSystemMessage(tx, { storeOrderId: order.id, type: "DISPUTE_RESOLVED", entityId: dispute.id, eventVersionOrId: String(updated.version), occurredAt: now });
      return success(receipt(row, order, "ADMIN_RETURN_DENIED", now, { orderStatus: "COMPLETED", orderVersion: order.version + 1,
        allocationStatus: "RELEASED", disputeVersion: updated.version }));
    } });
}
