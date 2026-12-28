import { appendSystemMessage } from "../chat/service.js";
import { randomUUID } from "node:crypto";
import { ensureReviewReminder } from "../reviews/reminders.js";
import type { AddDisputeEvidenceInput, CancelCheckoutInput, CancelOrderInput, CheckoutCancellationReceipt, DisputeReceipt,
  EvidenceReceipt, OpenDisputeInput, ResolutionContext, ResolutionReceipt, ResolveDisputeInput, TakeDisputeInput } from "@marketplace/shared";
import type { Dispute, OrderActorType, PaymentAllocationStatus, Prisma } from "../generated/prisma/client.js";
import { db } from "../db.js";
import { ApiError } from "../errors.js";
import { runIdempotentOperation } from "../common/idempotency.js";
import { expireLocked, expiredRejection } from "../checkout/expiry.js";
import { canAdvance, dbNow, identity, lockIds, missing, type OperationContext, type Tx } from "../checkout/locks.js";
import { assertPaidLineage } from "../fulfillment/state.js";
import { disputePreflight, lockResolution, preflightResolution, resolutionIdentity } from "./locks.js";
import { assertBlock, assertNotFuture, assertUnresolved, cancelBlock, disputeBlock, statusConflict, version, type ResolutionState } from "./state.js";
import { assertEvidenceOpen, evidenceBudgets, linkedDispatchedReturn, returnSummary, shippedOrdinaryReturn } from "../returns/state.js";
import { requireReturn, returnEvent } from "../returns/service.js";

import { actorType, success, notices, cancellationNotice, notify, parties, adminQueue, history, allocationHistory, audit, refundAggregate, restock } from "../returns/primitives.js";

export async function cancelCheckout(context: OperationContext, checkoutId: string, input: CancelCheckoutInput) {
  await identity(db, context);
  const ref = await db.checkoutOrder.findUnique({ where: { id: checkoutId }, select: { buyerId: true } });
  if (!ref || ref.buyerId !== context.actorId) throw missing();
  return runIdempotentOperation({ actorUserId: context.actorId, scope: "CHECKOUT_CANCEL", key: context.key, requestId: context.requestId,
    payload: { checkoutId, ...input }, execute: async tx => {
      const refs = await tx.storeOrder.findMany({ where: { checkoutOrderId: checkoutId }, select: { store: { select: { ownerId: true } } } });
      await lockIds(tx, "User", [context.actorId, ...refs.map(row => row.store.ownerId)], "NO KEY UPDATE");
      await identity(tx, context);
      await tx.$queryRaw`SELECT "id" FROM "CheckoutOrder" WHERE "id" = ${checkoutId}::uuid FOR UPDATE`;
      const checkout = await tx.checkoutOrder.findUnique({ where: { id: checkoutId } });
      if (!checkout || checkout.buyerId !== context.actorId) throw missing();
      const paymentRefs = await tx.payment.findMany({ where: { checkoutOrderId: checkoutId }, select: { id: true } });
      await lockIds(tx, "Payment", paymentRefs.map(row => row.id));
      const orderRefs = await tx.storeOrder.findMany({ where: { checkoutOrderId: checkoutId }, select: { id: true, storeId: true } });
      await lockIds(tx, "StoreOrder", orderRefs.map(row => row.id));
      await lockIds(tx, "Store", orderRefs.map(row => row.storeId), "SHARE");
      await identity(tx, context);
      const now = await dbNow(tx);
      // Expiry still precedes every state/version rejection. Obtain its child locks
      // first so a wait cannot let an expired/revoked session commit the expiry.
      if (await expireLocked(tx, checkout, now)) return expiredRejection();
      const payments = await tx.payment.findMany({ where: { checkoutOrderId: checkoutId } });
      const orders = await tx.storeOrder.findMany({ where: { checkoutOrderId: checkoutId }, include: { paymentAllocation: true,
        shipment: true, dispute: true, returnRequest: true, cancellation: true } });
      if (checkout.status !== "PENDING_PAYMENT" || checkout.paidAt !== null || checkout.successfulPaymentId !== null) throw statusConflict();
      if (!orders.length || orders.length !== refs.length || orders.some(order => order.status !== "PENDING_PAYMENT"
        || order.paymentAllocation !== null || order.shipment !== null || order.dispute !== null || order.returnRequest !== null || order.cancellation !== null)
        || payments.some(payment => payment.paidAt !== null || !["PENDING", "PROCESSING", "FAILED", "CANCELLED"].includes(payment.status)))
        throw new Error("Inconsistent unpaid checkout cancellation graph");
      version(input.expectedVersion, checkout.version); canAdvance(checkout.version); orders.forEach(order => canAdvance(order.version));
      const openPayments = payments.filter(payment => ["PENDING", "PROCESSING"].includes(payment.status));
      openPayments.forEach(payment => canAdvance(payment.version));
      await tx.payment.updateMany({ where: { id: { in: openPayments.map(payment => payment.id) } }, data: { status: "CANCELLED", version: { increment: 1 } } });
      await tx.storeOrder.updateMany({ where: { id: { in: orders.map(order => order.id) } }, data: { status: "CANCELLED", cancelledAt: now, version: { increment: 1 } } });
      await tx.checkoutOrder.update({ where: { id: checkoutId }, data: { status: "CANCELLED", version: { increment: 1 } } });
      await tx.orderStatusHistory.createMany({ data: orders.map(order => ({ storeOrderId: order.id, fromStatus: "PENDING_PAYMENT" as const,
        toStatus: "CANCELLED" as const, actorType: "BUYER" as const, actorUserId: context.actorId, reason: "CHECKOUT_CANCEL", createdAt: now,
        metadata: { schemaVersion: 1, action: "CHECKOUT_CANCEL", orderVersion: order.version + 1 } })) });
      await notify(tx, { id: checkoutId, type: "CHECKOUT_ORDER" }, String(checkout.version + 1), context.actorId, "BUYER",
        { type: "CHECKOUT_CANCELLED", title: "Оформлення скасовано", body: "Усі неоплачені замовлення цього оформлення скасовано." }, now);
      return success<CheckoutCancellationReceipt>({ checkoutId, status: "CANCELLED", version: checkout.version + 1, occurredAt: now.toISOString() });
    } });
}

export async function cancelOrder(context: OperationContext, orderId: string, scope: ResolutionContext, input: CancelOrderInput) {
  await preflightResolution(context, orderId, scope);
  return runIdempotentOperation({ actorUserId: context.actorId, scope: `ORDER_CANCEL_${scope}`, key: context.key, requestId: context.requestId,
    payload: { storeOrderId: orderId, ...input }, execute: async tx => {
      const { order, siblings } = await lockResolution(tx, context, orderId, scope);
      assertPaidLineage(order); assertBlock(cancelBlock(order)); version(input.expectedVersion, order.version);
      canAdvance(order.version); canAdvance(order.paymentAllocation.version);
      const aggregate = await refundAggregate(tx, order, siblings);
      let now = await dbNow(tx); assertNotFuture(order, now);
      const cancellationId = randomUUID();
      now = await restock(tx, order, cancellationId, context, scope, now);
      const cancellation = await tx.orderCancellation.create({ data: { id: cancellationId, storeOrderId: order.id, initiatedByType: actorType(scope),
        initiatedByUserId: context.actorId, reason: input.reason, comment: input.comment ?? null, previousStatus: order.status,
        cancelledAt: now, createdAt: now } });
      // Every financial/order timestamp uses the same post-lock instant.
      await tx.storeOrder.update({ where: { id: order.id }, data: { status: "CANCELLED", cancelledAt: now, refundedAt: now, version: { increment: 1 } } });
      await tx.paymentAllocation.update({ where: { id: order.paymentAllocation.id }, data: { status: "REFUNDED", refundedAt: now, version: { increment: 1 } } });
      if (aggregate.changed) await tx.payment.update({ where: { id: aggregate.id }, data: { status: aggregate.next, version: { increment: 1 } } });
      const event = await history(tx, order, "CANCELLED", context, scope, "CANCEL", now, { cancellationId: cancellation.id });
      await allocationHistory(tx, order, "REFUNDED", context, scope, "CANCEL", now);
      await parties(tx, order, event.id, cancellationNotice(cancellation), now);
      await notify(tx, { id: order.id, type: "STORE_ORDER" }, event.id, order.buyerId, "BUYER", notices.refunded, now);
      if (scope === "ADMIN") await audit(tx, context, "ORDER_CANCEL", "STORE_ORDER", order.id, input.comment!,
        { previousStatus: order.status, nextStatus: "CANCELLED", previousVersion: order.version, nextVersion: order.version + 1,
          cancellationId: cancellation.id, paymentAllocationId: order.paymentAllocation.id, paymentId: aggregate.id }, now);
      return success<ResolutionReceipt>({ action: "CANCEL", storeOrderId: order.id, status: "CANCELLED", version: order.version + 1,
        cancellationId: cancellation.id, disputeId: null, disputeVersion: null, allocationStatus: "REFUNDED",
        refundAmountMinor: order.itemsSubtotalMinor.toString(), occurredAt: now.toISOString() });
    } });
}

function disputeReceipt(dispute: Dispute, now: Date): DisputeReceipt {
  return { disputeId: dispute.id, storeOrderId: dispute.storeOrderId, status: dispute.status, version: dispute.version, occurredAt: now.toISOString() };
}
export async function openDispute(context: OperationContext, orderId: string, input: OpenDisputeInput) {
  await preflightResolution(context, orderId, "BUYER");
  return runIdempotentOperation({ actorUserId: context.actorId, scope: "DISPUTE_OPEN", key: context.key, requestId: context.requestId,
    payload: { storeOrderId: orderId, ...input }, execute: async tx => {
      const { order } = await lockResolution(tx, context, orderId, "BUYER");
      assertPaidLineage(order); assertBlock(disputeBlock(order)); version(input.expectedVersion, order.version);
      const escalating = shippedOrdinaryReturn(order);
      if (escalating) {
        if (input.expectedReturnVersion === undefined) throw statusConflict();
        version(input.expectedReturnVersion, order.returnRequest!.version); canAdvance(order.returnRequest!.version);
      } else if (input.expectedReturnVersion !== undefined) throw statusConflict();
      canAdvance(order.version); canAdvance(order.paymentAllocation.version);
      const now = await dbNow(tx); assertNotFuture(order, now);
      const dispute = await tx.dispute.create({ data: { storeOrderId: order.id, buyerId: order.buyerId, storeId: order.storeId,
        openedByUserId: context.actorId, reason: input.reason, description: input.description, openedAt: now, createdAt: now } });
      const linkedReturn = escalating ? await tx.returnRequest.update({ where: { id: order.returnRequest!.id },
        data: { disputeId: dispute.id, version: { increment: 1 } } }) : null;
      if (linkedReturn) await returnEvent(tx, linkedReturn, "RETURN_SHIPPED", "DISPUTE_LINKED", context, "BUYER", input.description, now);
      await tx.storeOrder.update({ where: { id: order.id }, data: { status: "DISPUTED", disputedAt: now, version: { increment: 1 } } });
      await tx.paymentAllocation.update({ where: { id: order.paymentAllocation.id }, data: { status: "DISPUTED", disputedAt: now, version: { increment: 1 } } });
      await history(tx, order, "DISPUTED", context, "BUYER", "OPEN_DISPUTE", now, { disputeId: dispute.id });
      await allocationHistory(tx, order, "DISPUTED", context, "BUYER", "OPEN_DISPUTE", now);
      await parties(tx, order, String(dispute.version), notices.opened, now, dispute.id);
      await adminQueue(tx, dispute, String(dispute.version), notices.opened, now);
      await appendSystemMessage(tx, { storeOrderId: order.id, type: "DISPUTE_OPENED", entityId: dispute.id, eventVersionOrId: String(dispute.version), occurredAt: now });
      return success({ ...disputeReceipt(dispute, now), returnRequest: linkedReturn ? returnSummary(linkedReturn, order.publicNumber, dispute) : null }, 201);
    } });
}

export async function takeDispute(context: OperationContext, disputeId: string, input: TakeDisputeInput) {
  const orderId = await disputePreflight(context, disputeId, "ADMIN");
  return runIdempotentOperation({ actorUserId: context.actorId, scope: "DISPUTE_TAKE", key: context.key, requestId: context.requestId,
    payload: { disputeId, ...input }, execute: async tx => {
      const { order } = await lockResolution(tx, context, orderId, "ADMIN");
      const { dispute } = assertUnresolved(order, true);
      if (dispute.id !== disputeId || dispute.status !== "OPEN") throw statusConflict();
      version(input.expectedVersion, dispute.version); canAdvance(dispute.version);
      const now = await dbNow(tx); assertNotFuture(order, now);
      const updated = await tx.dispute.update({ where: { id: disputeId }, data: { status: "UNDER_REVIEW", assignedAdminId: context.actorId, version: { increment: 1 } } });
      await audit(tx, context, "DISPUTE_TAKE", "DISPUTE", disputeId, input.reason,
        { previousStatus: dispute.status, nextStatus: updated.status, previousDecision: dispute.decision, nextDecision: updated.decision,
          previousVersion: dispute.version, nextVersion: updated.version, storeOrderId: order.id, assignedAdminId: context.actorId }, now);
      await parties(tx, order, String(updated.version), notices.taken, now, disputeId);
      return success(disputeReceipt(updated, now));
    } });
}

export async function addEvidence(context: OperationContext, disputeId: string, scope: "BUYER" | "SELLER", input: AddDisputeEvidenceInput) {
  const orderId = await disputePreflight(context, disputeId, scope);
  return runIdempotentOperation({ actorUserId: context.actorId, scope: `DISPUTE_EVIDENCE_${scope}`, key: context.key, requestId: context.requestId,
    payload: { disputeId, ...input }, execute: async tx => {
      const { order } = await lockResolution(tx, context, orderId, scope);
      const { dispute, phase } = assertEvidenceOpen(order);
      if (dispute.id !== disputeId) throw missing();
      version(input.expectedVersion, dispute.version); canAdvance(dispute.version);
      let upload: Awaited<ReturnType<typeof tx.uploadedFile.findUnique>> = null;
      if (input.uploadId) {
        await tx.$queryRaw`SELECT "id" FROM "UploadedFile" WHERE "id" = ${input.uploadId}::uuid FOR UPDATE`;
        await resolutionIdentity(tx, context, scope);
        upload = await tx.uploadedFile.findUnique({ where: { id: input.uploadId } });
        if (!upload || upload.ownerUserId !== context.actorId || upload.disputeId !== disputeId || upload.productId !== null
          || upload.purpose !== "DISPUTE_EVIDENCE" || upload.deletedAt !== null || upload.mimeType !== "image/webp")
          throw new ApiError(409, "UPLOAD_NOT_AVAILABLE", "Це зображення недоступне для додавання до спору.");
        if (await tx.disputeEvidence.findUnique({ where: { uploadedFileId: upload.id }, select: { id: true } }))
          throw new ApiError(409, "EVIDENCE_ALREADY_ATTACHED", "Це зображення вже додано до доказів.");
      }
      const entries = await tx.disputeEvidence.findMany({ where: { disputeId }, select: { phase: true, uploadedByUserId: true, uploadedFileId: true, storageKey: true, imageUrl: true } });
      const budget = evidenceBudgets(entries, context.actorId).find(value => value.phase === phase)!;
      if (budget.totalEntries >= budget.totalEntryLimit || budget.ownEntries >= budget.ownEntryLimit
        || (upload && (budget.totalImages >= budget.totalImageLimit || budget.ownImages >= budget.ownImageLimit)))
        throw new ApiError(409, "EVIDENCE_LIMIT_REACHED", "Досягнуто межі доказів для цього учасника або спору.");
      const now = await dbNow(tx); assertNotFuture(order, now);
      if (upload && upload.createdAt > now) throw statusConflict();
      const evidence = await tx.disputeEvidence.create({ data: { disputeId, phase, uploadedByUserId: context.actorId, description: input.description ?? null,
        uploadedFileId: upload?.id ?? null, storageKey: upload?.storageKey ?? null, imageUrl: null, createdAt: now } });
      const updated = await tx.dispute.update({ where: { id: disputeId }, data: { version: { increment: 1 } } });
      const other = scope === "BUYER" ? "SELLER" : "BUYER", recipient = other === "BUYER" ? order.buyerId : order.store.ownerId;
      await notify(tx, { id: disputeId, type: "DISPUTE" }, evidence.id, recipient, other, notices.evidence, now);
      await adminQueue(tx, dispute, evidence.id, notices.evidence, now, true);
      return success<EvidenceReceipt>({ ...disputeReceipt(updated, now), evidenceId: evidence.id }, 201);
    } });
}

export async function resolveDispute(context: OperationContext, disputeId: string, input: ResolveDisputeInput) {
  const orderId = await disputePreflight(context, disputeId, "ADMIN");
  return runIdempotentOperation({ actorUserId: context.actorId, scope: "DISPUTE_RESOLVE", key: context.key, requestId: context.requestId,
    payload: { disputeId, ...input }, execute: async tx => {
      const { order, siblings } = await lockResolution(tx, context, orderId, "ADMIN");
      if (input.returnRequired) return requireReturn(tx, context, order, input);
      if (linkedDispatchedReturn(order)) throw new ApiError(409, "RETURN_DISPATCHED_REQUIRES_ADJUDICATION", "Повернення вже відправлено. Потрібне окреме рішення щодо його отримання.");
      const { dispute, allocation } = assertUnresolved(order);
      if (dispute.id !== disputeId) throw missing();
      version(input.expectedVersion, dispute.version);
      canAdvance(dispute.version); canAdvance(order.version); canAdvance(allocation.version);
      const refund = input.decision === "BUYER", aggregate = refund ? await refundAggregate(tx, order, siblings) : null;
      const now = await dbNow(tx); assertNotFuture(order, now);
      const action = refund ? "RESOLVE_BUYER_NO_RETURN" as const : "RESOLVE_STORE" as const;
      const nextOrder = refund ? "REFUNDED" as const : "COMPLETED" as const, nextAllocation = refund ? "REFUNDED" as const : "RELEASED" as const;
      const updated = await tx.dispute.update({ where: { id: disputeId }, data: { status: "RESOLVED", decision: input.decision,
        returnRequired: false, decisionReason: input.decisionReason, resolvedAt: now, version: { increment: 1 } } });
      await tx.storeOrder.update({ where: { id: order.id }, data: { status: nextOrder, ...(refund ? { refundedAt: now } : { completedAt: now }), version: { increment: 1 } } });
      await tx.paymentAllocation.update({ where: { id: allocation.id }, data: { status: nextAllocation,
        ...(refund ? { refundedAt: now } : { releasedAt: now }), version: { increment: 1 } } });
      if (!refund && order.shipment!.status === "SHIPPED") await tx.shipment.update({ where: { id: order.shipment!.id }, data: { status: "RECEIVED_CONFIRMED", receivedConfirmedAt: now } });
      if (aggregate?.changed) await tx.payment.update({ where: { id: aggregate.id }, data: { status: aggregate.next, version: { increment: 1 } } });
      const event = await history(tx, order, nextOrder, context, "ADMIN", action, now, { disputeId });
      await allocationHistory(tx, order, nextAllocation, context, "ADMIN", action, now);
      await audit(tx, context, "DISPUTE_RESOLVE", "DISPUTE", disputeId, input.decisionReason,
        { previousStatus: dispute.status, nextStatus: updated.status, previousDecision: dispute.decision, nextDecision: input.decision,
          previousVersion: dispute.version, nextVersion: updated.version, storeOrderId: order.id, paymentAllocationId: allocation.id,
          previousOrderVersion: order.version, nextOrderVersion: order.version + 1, returnRequired: false, action }, now);
      await parties(tx, order, String(updated.version), notices.resolved, now, disputeId);
      await notify(tx, { id: order.id, type: "STORE_ORDER" }, event.id, order.buyerId, "BUYER", refund ? notices.refunded : notices.completed, now);
      if (!refund) await notify(tx, { id: order.id, type: "STORE_ORDER" }, event.id, order.store.ownerId, "SELLER", notices.released, now);
      if (!refund) await ensureReviewReminder(tx, order.id, order.buyerId, now);
      await appendSystemMessage(tx, { storeOrderId: order.id, type: "DISPUTE_RESOLVED", entityId: dispute.id, eventVersionOrId: String(updated.version), occurredAt: now });
      return success<ResolutionReceipt>({ action, storeOrderId: order.id, status: nextOrder, version: order.version + 1,
        cancellationId: null, disputeId, disputeVersion: updated.version, allocationStatus: nextAllocation,
        refundAmountMinor: refund ? order.itemsSubtotalMinor.toString() : "0", occurredAt: now.toISOString() });
    } });
}
