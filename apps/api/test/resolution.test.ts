import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import request from "supertest";
import type { AdminResolutionOrderDTO, CheckoutCancellationReceipt, DisputeReceipt, EvidenceReceipt,
  ResolutionReceipt } from "@marketplace/shared";
import type { Prisma } from "../src/generated/prisma/client.js";
import { errorCode, exact, resolutionDelivery, resolutionFixtures } from "./helpers/resolution-fixtures.js";

const testDatabase = process.env.DATABASE_TEST_URL;
if (testDatabase) assert.match(new URL(testDatabase).pathname, /(?:^|[_/-])test(?:ing)?(?:$|[_-])/i,
  "Resolution fixtures require an isolated test database");
process.env.DATABASE_URL = testDatabase ?? "postgresql://test:test@127.0.0.1:1/resolution_test";
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "resolution-integration-only-secret-".repeat(4);
process.env.APP_ORIGIN = "http://localhost:8088";
process.env.LOG_LEVEL = "silent";
const { createApp } = await import("../src/app.js");
const { db } = await import("../src/db.js");
const { signAccess } = await import("../src/auth/crypto.js");
const validation = await import("../src/resolution/validation.js");
const app = createApp({ credentialLimit: 1000, mailer: async () => {} });
const f = resolutionFixtures(db, app, signAccess, testDatabase ?? process.env.DATABASE_URL);
const { actor, shop, product, checkout, post, get, advance, buyerOrder, sellerOrder, open, dispute, stock, businessState } = f;

describe("resolution wire boundaries", () => {
  test("role reasons, explicit decisions, exact compound numbers and strict versions", () => {
    assert.deepEqual(validation.cancelCheckoutInput.parse({ expectedVersion: 0 }), { expectedVersion: 0 });
    assert.equal(validation.cancelCheckoutInput.safeParse({ expectedVersion: 2147483647 }).success, true);
    for (const expectedVersion of [-1, 0.5, 2147483648, "0", null])
      assert.equal(validation.cancelCheckoutInput.safeParse({ expectedVersion }).success, false);
    assert.deepEqual(validation.buyerCancelInput.parse({ expectedVersion: 1, reason: "OTHER", comment: "  Помилка  " }),
      { expectedVersion: 1, reason: "OTHER", comment: "Помилка" });
    for (const schema of [validation.buyerCancelInput, validation.sellerCancelInput]) {
      assert.equal(schema.safeParse({ expectedVersion: 1, reason: "OTHER" }).success, false);
      assert.equal(schema.safeParse({ expectedVersion: 1, reason: "OTHER", comment: " " }).success, false);
    }
    assert.equal(validation.buyerCancelInput.safeParse({ expectedVersion: 1, reason: "SELLER_OUT_OF_STOCK" }).success, false);
    assert.equal(validation.sellerCancelInput.safeParse({ expectedVersion: 1, reason: "BUYER_CHANGED_MIND" }).success, false);
    assert.equal(validation.adminCancelInput.safeParse({ expectedVersion: 1, reason: "ADMIN_DECISION" }).success, false);
    for (const extra of [{ actorId: randomUUID() }, { amountMinor: "1" }, { status: "CANCELLED" }, { refundedAt: new Date().toISOString() }])
      assert.equal(validation.buyerCancelInput.safeParse({ expectedVersion: 0, reason: "BUYER_ORDER_MISTAKE", ...extra }).success, false);
    assert.equal(validation.resolveInput.safeParse({ expectedVersion: 0, decision: "BUYER", returnRequired: true, decisionReason: "Рішення" }).success, true);
    for (const patch of [{ decision: "STORE", returnRequired: true }, { returnRequired: "false" }, { returnRequired: undefined }, { decisionReason: " " }])
      assert.equal(validation.resolveInput.safeParse({ expectedVersion: 0, decision: "BUYER", returnRequired: false, decisionReason: "Рішення", ...patch }).success, false);
    assert.deepEqual(validation.adminOrdersInput.parse({ publicNumber: "9007199254740993-1" }), { publicNumber: "9007199254740993-1" });
    assert.equal(validation.adminOrdersInput.safeParse({ publicNumber: 123 }).success, false);
    assert.equal(validation.adminOrdersInput.safeParse({ publicNumber: "x".repeat(65) }).success, false);
    for (const query of [{ page: "01" }, { pageSize: "101" }, { page: "2147483647", pageSize: "100" }, { status: "PAID" }, { buyerId: randomUUID() }])
      assert.equal(validation.disputeListInput.safeParse(query).success, false);
  });
  test("evidence is bounded text or a verified-upload identifier, never a URL/message/actor", () => {
    assert.equal(validation.evidenceInput.safeParse({ expectedVersion: 0 }).success, false);
    assert.equal(validation.evidenceInput.safeParse({ expectedVersion: 0, description: "x".repeat(2001) }).success, false);
    const uploadId = randomUUID();
    assert.deepEqual(validation.evidenceInput.parse({ expectedVersion: 0, uploadId: uploadId.toUpperCase() }), { expectedVersion: 0, uploadId });
    for (const extra of [{ imageUrl: "https://example.invalid/photo" }, { storageKey: "../../file" }, { messageId: randomUUID() }, { uploadedByUserId: randomUUID() }])
      assert.equal(validation.evidenceInput.safeParse({ expectedVersion: 0, description: "Доказ", ...extra }).success, false);
    assert.equal(validation.openDisputeInput.safeParse({ expectedVersion: 0, reason: "NOT_RECEIVED", description: "x".repeat(5000) }).success, true);
    assert.equal(validation.openDisputeInput.safeParse({ expectedVersion: 0, reason: "NOT_RECEIVED", description: "x".repeat(5001) }).success, false);
  });
});

describe("resolution ordinary HTTP vertical", { skip: !testDatabase, concurrency: false }, () => {
  before(f.setup); after(f.retire);
  test("unpaid cancellation covers both Stores, preserves failed attempts and has no paid-order effects", async () => {
    const buyer = await actor(), a = await shop(), b = await shop(), simple = await product(a), variant = await product(b, true);
    const { created, read } = await checkout(buyer, [{ product: simple, quantity: 2 }, { product: variant, quantity: 3 }], false);
    assert.equal(read.canCancel, true);
    await post(`/payments/${created.paymentId}/confirm-demo`, buyer, { outcome: "FAILURE" }).expect(200);
    const retry = (await post(`/checkouts/${created.checkoutId}/payments`, buyer, {}).expect(201)).body.data;
    const failedBefore = await db.payment.findUniqueOrThrow({ where: { id: created.paymentId } });
    const beforeStock = await stock([simple, variant]), beforeCart = exact(await db.cart.findUnique({ where: { userId: buyer.id }, include: { items: true } }));
    const refreshed = (await get(`/checkouts/${created.checkoutId}`, buyer).expect(200)).body.data;
    const body = { expectedVersion: refreshed.version }, key = randomUUID();
    const response = await post(`/checkouts/${created.checkoutId}/cancel`, buyer, body, key).expect(200);
    const receipt = response.body.data as CheckoutCancellationReceipt;
    assert.equal(response.headers["cache-control"], "no-store"); assert.equal(receipt.version, refreshed.version + 1);
    assert.deepEqual((await post(`/checkouts/${created.checkoutId}/cancel`, buyer, body, key).expect(200)).body, response.body);
    errorCode(await post(`/checkouts/${created.checkoutId}/cancel`, buyer, body).expect(409), "STATUS_CONFLICT");
    errorCode(await post(`/checkouts/${created.checkoutId}/cancel`, buyer, { expectedVersion: body.expectedVersion + 1 }, key).expect(409), "IDEMPOTENCY_CONFLICT");
    errorCode(await post(`/payments/${retry.paymentId}/confirm-demo`, buyer, { outcome: "SUCCESS" }).expect(409), "STATUS_CONFLICT");
    const fresh = (await get(`/checkouts/${created.checkoutId}`, buyer).expect(200)).body.data;
    assert.equal(fresh.status, "CANCELLED"); assert.equal(fresh.canCancel, false); assert.equal(fresh.successfulPayment, null);
    assert.equal(fresh.storeOrders.length, 2); assert.ok(fresh.storeOrders.every((order: { status: string; allocation: unknown }) => order.status === "CANCELLED" && order.allocation === null));
    assert.deepEqual(await db.payment.findUniqueOrThrow({ where: { id: created.paymentId } }), failedBefore);
    assert.equal((await db.payment.findUniqueOrThrow({ where: { id: retry.paymentId } })).status, "CANCELLED");
    assert.equal(await db.paymentAllocation.count({ where: { checkoutOrderId: created.checkoutId } }), 0);
    assert.equal(await db.orderCancellation.count({ where: { storeOrder: { checkoutOrderId: created.checkoutId } } }), 0);
    assert.equal(await db.inventoryMovement.count({ where: { orderItem: { storeOrder: { checkoutOrderId: created.checkoutId } } } }), 0);
    assert.equal(await stock([simple, variant]), beforeStock);
    assert.equal(exact(await db.cart.findUnique({ where: { userId: buyer.id }, include: { items: true } })), beforeCart);
    assert.equal(await db.orderStatusHistory.count({ where: { storeOrder: { checkoutOrderId: created.checkoutId },
      fromStatus: "PENDING_PAYMENT", toStatus: "CANCELLED", actorType: "BUYER", actorUserId: buyer.id } }), 2);
    const notices = await db.notification.findMany({ where: { entityId: created.checkoutId, type: "CHECKOUT_CANCELLED" } });
    assert.equal(notices.length, 1); assert.equal(notices[0]!.recipientUserId, buyer.id); assert.equal(notices[0]!.context, "BUYER");
    await get(`/seller/orders/${read.storeOrders[0]!.id}`, a.owner).expect(404);
  });

  for (const scope of ["BUYER", "SELLER", "ADMIN"] as const) for (const state of ["PAID", "CONFIRMED", "PROCESSING"] as const) {
    test(`${scope} cancels ${state} completely once with simple and real-variant restock; sibling is untouched`, async () => {
      const buyer = await actor(), admin = await actor("ADMIN"), a = await shop(), b = await shop();
      const simple = await product(a, false, 10000n), variant = await product(a, true, 2000n), other = await product(b, true, 0n);
      const { created, read } = await checkout(buyer, [{ product: simple, quantity: 2 }, { product: variant, quantity: 3 }, { product: other }]);
      const target = read.storeOrders.find(row => row.store.id === a.store.id)!, sibling = read.storeOrders.find(row => row.store.id === b.store.id)!;
      assert.deepEqual(target.items.find(item => item.variantId === variant.variantId)!.selectedOptions, [{ optionName: "Колір", valueName: "Синій" }]);
      const expectedVersion = await advance(a.owner, target.id, target.version, state);
      const siblingBefore = await db.storeOrder.findUniqueOrThrow({ where: { id: sibling.id }, include: { items: true, shipment: true,
        paymentAllocation: { include: { statusHistory: true } }, statusHistory: true } });
      const siblingStock = await stock([other]), before = await db.storeOrder.findUniqueOrThrow({ where: { id: target.id }, include: { items: true, paymentAllocation: true } });
      const captured = await db.inventoryMovement.findMany({ where: { orderItem: { storeOrderId: target.id }, reason: "PAYMENT_CAPTURE" }, orderBy: { id: "asc" } });
      const productVersions = await db.product.findMany({ where: { id: { in: [simple.id, variant.id] } }, select: { id: true, version: true } });
      const caller = scope === "BUYER" ? buyer : scope === "SELLER" ? a.owner : admin;
      const prefix = scope === "BUYER" ? "" : scope === "SELLER" ? "/seller" : "/admin";
      const reason = scope === "BUYER" ? "BUYER_ORDER_MISTAKE" : scope === "SELLER" ? "SELLER_CANNOT_FULFILL" : "ADMIN_DECISION";
      const input = { expectedVersion, reason, comment: "Скасування всього замовлення" }, key = randomUUID();
      const result = await post(`${prefix}/orders/${target.id}/cancel`, caller, input, key).expect(200);
      const receipt = result.body.data as ResolutionReceipt;
      assert.equal(receipt.refundAmountMinor, "26000"); assert.equal(receipt.status, "CANCELLED");
      assert.equal(receipt.allocationStatus, "REFUNDED"); assert.equal(receipt.version, expectedVersion + 1);
      const stable = await businessState(created.checkoutId);
      assert.deepEqual((await post(`${prefix}/orders/${target.id}/cancel`, caller, input, key).expect(200)).body, result.body);
      errorCode(await post(`${prefix}/orders/${target.id}/cancel`, caller, input).expect(409), "STATUS_CONFLICT");
      errorCode(await post(`${prefix}/orders/${target.id}/cancel`, caller, { ...input, comment: "Інший коментар" }, key).expect(409), "IDEMPOTENCY_CONFLICT");
      assert.equal(await businessState(created.checkoutId), stable);
      const saved = await db.storeOrder.findUniqueOrThrow({ where: { id: target.id }, include: { items: true, cancellation: true, paymentAllocation: true } });
      assert.equal(saved.cancellation!.initiatedByType, scope === "SELLER" ? "STORE" : scope);
      assert.equal(saved.cancellation!.initiatedByUserId, caller.id); assert.equal(saved.cancellation!.previousStatus, state);
      for (const value of [saved.cancelledAt, saved.refundedAt, saved.cancellation!.cancelledAt, saved.paymentAllocation!.refundedAt])
        assert.equal(value!.toISOString(), receipt.occurredAt);
      assert.equal(saved.paymentAllocation!.version, before.paymentAllocation!.version + 1);
      for (const field of ["itemsSubtotalMinor", "commissionRateBps", "platformFeeMinor", "sellerAmountMinor"] as const)
        assert.equal(saved[field], before[field]);
      assert.equal(saved.platformFeeMinor, 1300n); assert.equal(saved.sellerAmountMinor, 24700n);
      assert.deepEqual(saved.items, before.items);
      assert.equal((await db.product.findUniqueOrThrow({ where: { id: simple.id } })).stockQuantity, 20);
      const variantParent = await db.product.findUniqueOrThrow({ where: { id: variant.id } }); assert.equal(variantParent.stockQuantity, null);
      assert.equal((await db.productVariant.findUniqueOrThrow({ where: { id: variant.variantId! } })).stockQuantity, 20);
      for (const entry of productVersions) assert.equal((await db.product.findUniqueOrThrow({ where: { id: entry.id } })).version, entry.version + 1);
      const movements = await db.inventoryMovement.findMany({ where: { orderItem: { storeOrderId: target.id }, reason: "ORDER_CANCELLATION" } });
      assert.equal(movements.length, 2);
      for (const movement of movements) {
        const item = saved.items.find(row => row.id === movement.orderItemId)!;
        assert.equal(movement.quantityDelta, item.quantity); assert.equal(movement.quantityBefore, 20 - item.quantity); assert.equal(movement.quantityAfter, 20);
        assert.equal(movement.actorUserId, caller.id); assert.equal(movement.productId, item.variantId ? null : item.productId);
        assert.equal(movement.variantId, item.variantId); assert.equal(movement.operationKey, `cancellation:${receipt.cancellationId}:${item.id}`);
      }
      assert.deepEqual(await db.inventoryMovement.findMany({ where: { orderItem: { storeOrderId: target.id }, reason: "PAYMENT_CAPTURE" }, orderBy: { id: "asc" } }), captured);
      assert.deepEqual(await db.storeOrder.findUniqueOrThrow({ where: { id: sibling.id }, include: { items: true, shipment: true,
        paymentAllocation: { include: { statusHistory: true } }, statusHistory: true } }), siblingBefore);
      assert.equal(await stock([other]), siblingStock);
      const parent = await db.checkoutOrder.findUniqueOrThrow({ where: { id: created.checkoutId }, include: { successfulPayment: true } });
      assert.equal(parent.status, "PAID"); assert.equal(parent.successfulPayment!.status, "PARTIALLY_REFUNDED");
      assert.equal(await db.orderStatusHistory.count({ where: { storeOrderId: target.id, toStatus: "CANCELLED", actorUserId: caller.id } }), 1);
      assert.equal(await db.paymentAllocationStatusHistory.count({ where: { paymentAllocationId: saved.paymentAllocation!.id, fromStatus: "HELD", toStatus: "REFUNDED", actorUserId: caller.id } }), 1);
      assert.equal(await db.adminAuditLog.count({ where: { entityId: target.id, action: "ORDER_CANCEL", adminId: admin.id } }), scope === "ADMIN" ? 1 : 0);
      const notices = await db.notification.findMany({ where: { entityId: target.id, deduplicationKey: { startsWith: "RESOLUTION:" } } });
      assert.equal(notices.length, 3); assert.equal(notices.filter(row => row.context === "BUYER" && row.recipientUserId === buyer.id).length, 2);
      assert.equal(notices.filter(row => row.context === "SELLER" && row.recipientUserId === a.owner.id && row.type === "ORDER_CANCELLED").length, 1);
      const detail = await buyerOrder(buyer, target.id); assert.equal(detail.resolution.canCancel, false); assert.equal(detail.cancellation!.actorType, saved.cancellation!.initiatedByType);
    });
  }

  test("zero-price sibling refunds use allocation counts and exact bigint snapshots survive", async () => {
    for (const amount of [0n, 9007199254740993n]) {
      const buyer = await actor(), a = await shop(), b = await shop(), simple = await product(a, false, amount), variant = await product(b, true, 0n);
      const { created, read } = await checkout(buyer, [{ product: simple }, { product: variant }]);
      const first = read.storeOrders.find(row => row.store.id === a.store.id)!, second = read.storeOrders.find(row => row.store.id === b.store.id)!;
      const firstResult = (await post(`/orders/${first.id}/cancel`, buyer, { expectedVersion: first.version, reason: "BUYER_CHANGED_MIND" }).expect(200)).body.data;
      assert.equal(firstResult.refundAmountMinor, amount.toString());
      const partial = await db.payment.findUniqueOrThrow({ where: { id: created.paymentId } }); assert.equal(partial.status, "PARTIALLY_REFUNDED");
      const secondResult = (await post(`/seller/orders/${second.id}/cancel`, b.owner, { expectedVersion: second.version, reason: "SELLER_OUT_OF_STOCK" }).expect(200)).body.data;
      assert.equal(secondResult.refundAmountMinor, "0");
      const refunded = await db.payment.findUniqueOrThrow({ where: { id: created.paymentId } });
      assert.equal(refunded.status, "REFUNDED"); assert.equal(refunded.version, partial.version + 1); assert.equal(refunded.totalAmountMinor, amount);
      assert.equal(refunded.paidAt!.getTime(), partial.paidAt!.getTime());
      const latest = (await get(`/checkouts/${created.checkoutId}`, buyer).expect(200)).body.data;
      assert.equal(latest.status, "PAID"); assert.equal(latest.totalAmountMinor, amount.toString()); assert.equal(latest.successfulPayment.status, "REFUNDED");
    }
  });

  test("a sibling can ship and complete after cancellation without resetting partial refund", async () => {
    const buyer = await actor(), a = await shop(), b = await shop(), simple = await product(a), variant = await product(b, true);
    const { created, read } = await checkout(buyer, [{ product: simple }, { product: variant }]);
    const first = read.storeOrders.find(row => row.store.id === a.store.id)!, second = read.storeOrders.find(row => row.store.id === b.store.id)!;
    await post(`/orders/${first.id}/cancel`, buyer, { expectedVersion: first.version, reason: "BUYER_CHANGED_MIND" }).expect(200);
    const partial = await db.payment.findUniqueOrThrow({ where: { id: created.paymentId } });
    const version = await advance(b.owner, second.id, second.version, "SHIPPED");
    await post(`/orders/${second.id}/confirm-receipt`, buyer, { expectedVersion: version, acknowledged: true }).expect(200);
    assert.deepEqual(await db.payment.findUniqueOrThrow({ where: { id: created.paymentId } }), partial);
    const completed = await buyerOrder(buyer, second.id); assert.equal(completed.status, "COMPLETED"); assert.equal(completed.completionAuthority, "BUYER");
    assert.equal((await db.productVariant.findUniqueOrThrow({ where: { id: variant.variantId! } })).stockQuantity, 19);
  });

  test("buyer dispute, both parties' evidence, take and BUYER resolution preserve shipment/stock and replay after settlement", async () => {
    const buyer = await actor(), admin = await actor("ADMIN"), resolver = await actor("ADMIN"), a = await shop(), b = await shop();
    const simple = await product(a, false, 9007199254740993n), variant = await product(b, true, 0n);
    const { created, read } = await checkout(buyer, [{ product: simple }, { product: variant }]);
    const first = read.storeOrders.find(row => row.store.id === a.store.id)!, sibling = read.storeOrders.find(row => row.store.id === b.store.id)!;
    const shippedVersion = await advance(a.owner, first.id, first.version, "SHIPPED");
    const shipmentBefore = await db.shipment.findUniqueOrThrow({ where: { storeOrderId: first.id } }), stockBefore = await stock([simple, variant]);
    const shippedState = await businessState(created.checkoutId);
    errorCode(await post(`/orders/${first.id}/cancel`, buyer, { expectedVersion: shippedVersion, reason: "BUYER_CHANGED_MIND" }).expect(409), "STATUS_CONFLICT");
    assert.equal(await businessState(created.checkoutId), shippedState);
    const intent = { expectedVersion: shippedVersion, reason: "NOT_RECEIVED", description: "  Товар не отримано. <b>Текст</b>  " }, openKey = randomUUID();
    const openedResponse = await post(`/orders/${first.id}/disputes`, buyer, intent, openKey).expect(201);
    const opened = openedResponse.body.data as DisputeReceipt;
    const evidenceInput = { expectedVersion: opened.version, description: "  Покупець надав пояснення  " }, evidenceKey = randomUUID();
    const evidenceResponse = await post(`/disputes/${opened.disputeId}/evidence`, buyer, evidenceInput, evidenceKey).expect(201);
    const evidence = evidenceResponse.body.data as EvidenceReceipt;
    const attachedState = await businessState(created.checkoutId);
    errorCode(await post(`/admin/disputes/${opened.disputeId}/resolve`, resolver,
      { expectedVersion: opened.version, decision: "BUYER", returnRequired: false, decisionReason: "Попередня версія справи" }).expect(409), "VERSION_CONFLICT");
    assert.equal(await businessState(created.checkoutId), attachedState);
    const sellerEvidence = (await post(`/seller/disputes/${opened.disputeId}/evidence`, a.owner,
      { expectedVersion: evidence.version, description: "Магазин надав пояснення" }).expect(201)).body.data as EvidenceReceipt;
    const shown = await dispute(buyer, opened.disputeId);
    assert.equal(shown.description, "Товар не отримано. <b>Текст</b>"); assert.equal(shown.orderPublicNumber, first.publicNumber);
    assert.match(shown.publicNumber, /^[0-9]+$/); assert.equal(shown.evidence.length, 2);
    assert.deepEqual(new Set(shown.evidence.map(row => row.authorContext)), new Set(["BUYER", "SELLER"]));
    assert.ok(shown.evidence.every(row => row.imagePath === null && !row.imageUnavailable)); assert.equal(shown.returnWorkflowAvailable, true);
    assert.equal(await db.orderStatusHistory.count({ where: { storeOrderId: first.id, toStatus: "DISPUTED" } }), 1);
    errorCode(await post(`/orders/${first.id}/confirm-receipt`, buyer, { expectedVersion: shippedVersion + 1, acknowledged: true }).expect(409), "STATUS_CONFLICT");
    errorCode(await post(`/orders/${first.id}/disputes`, buyer, intent).expect(409), "DISPUTE_ALREADY_EXISTS");
    const taken = (await post(`/admin/disputes/${opened.disputeId}/take`, admin,
      { expectedVersion: sellerEvidence.version, reason: "Розпочато перевірку доказів" }).expect(200)).body.data as DisputeReceipt;
    assert.equal(taken.status, "UNDER_REVIEW"); assert.equal((await dispute(admin, opened.disputeId, "ADMIN")).availableAdminActions.includes("TAKE"), false);
    const unsupportedBefore = await businessState(created.checkoutId);
    errorCode(await post(`/admin/disputes/${opened.disputeId}/resolve`, resolver,
      { expectedVersion: taken.version, decision: "BUYER", returnRequired: true, decisionReason: "Потрібне фізичне повернення" }).expect(409), "RETURN_DETAILS_REQUIRED");
    assert.equal(await businessState(created.checkoutId), unsupportedBefore);
    assert.equal(await db.returnRequest.count({ where: { storeOrderId: first.id } }), 0);
    const resolutionInput = { expectedVersion: taken.version, decision: "BUYER", returnRequired: false, decisionReason: "Докази підтверджують рішення на користь покупця" }, key = randomUUID();
    const resolvedResponse = await post(`/admin/disputes/${opened.disputeId}/resolve`, resolver, resolutionInput, key).expect(200);
    const resolved = resolvedResponse.body.data as ResolutionReceipt;
    assert.equal(resolved.action, "RESOLVE_BUYER_NO_RETURN"); assert.equal(resolved.refundAmountMinor, "9007199254740993");
    assert.equal(resolved.status, "REFUNDED"); assert.equal(resolved.allocationStatus, "REFUNDED");
    const stable = await businessState(created.checkoutId);
    assert.deepEqual((await post(`/orders/${first.id}/disputes`, buyer, intent, openKey).expect(201)).body, openedResponse.body);
    assert.deepEqual((await post(`/disputes/${opened.disputeId}/evidence`, buyer, evidenceInput, evidenceKey).expect(201)).body, evidenceResponse.body);
    assert.deepEqual((await post(`/admin/disputes/${opened.disputeId}/resolve`, resolver, resolutionInput, key).expect(200)).body, resolvedResponse.body);
    errorCode(await post(`/admin/disputes/${opened.disputeId}/resolve`, resolver, resolutionInput).expect(409), "STATUS_CONFLICT");
    errorCode(await post(`/disputes/${opened.disputeId}/evidence`, buyer, { expectedVersion: resolved.disputeVersion, description: "Пізній доказ" }).expect(409), "STATUS_CONFLICT");
    assert.equal(await businessState(created.checkoutId), stable); assert.equal(await stock([simple, variant]), stockBefore);
    assert.deepEqual(await db.shipment.findUniqueOrThrow({ where: { storeOrderId: first.id } }), shipmentBefore);
    assert.equal(await db.orderCancellation.count({ where: { storeOrderId: first.id } }), 0);
    assert.equal(await db.inventoryMovement.count({ where: { orderItem: { storeOrderId: first.id }, reason: "ORDER_CANCELLATION" } }), 0);
    assert.equal((await buyerOrder(buyer, sibling.id)).status, "PAID");
    assert.equal((await db.payment.findUniqueOrThrow({ where: { id: created.paymentId } })).status, "PARTIALLY_REFUNDED");
    const final = await dispute(a.owner, opened.disputeId, "SELLER"); assert.equal(final.canAddEvidence, false);
    assert.equal(final.decisionReason, resolutionInput.decisionReason); assert.equal(final.status, "RESOLVED");
    const audit = await db.adminAuditLog.findMany({ where: { entityId: opened.disputeId }, orderBy: { createdAt: "asc" } });
    assert.deepEqual(audit.map(row => [row.action, row.adminId]), [["DISPUTE_TAKE", admin.id], ["DISPUTE_RESOLVE", resolver.id]]);
    assert.ok(audit.every(row => !!row.requestId && !!row.reason));
    const evidenceNotices = await db.notification.findMany({ where: { entityId: opened.disputeId, type: "DISPUTE_EVIDENCE_ADDED" } });
    assert.equal(evidenceNotices.filter(row => row.context === "SELLER" && row.recipientUserId === a.owner.id).length, 1);
    assert.equal(evidenceNotices.filter(row => row.context === "BUYER" && row.recipientUserId === buyer.id).length, 1);
    const notices = await db.notification.findMany({ where: { entityId: opened.disputeId, type: "DISPUTE_RESOLVED" } }); assert.equal(notices.length, 2);
    assert.equal(await db.notification.count({ where: { entityId: first.id, type: "PAYMENT_REFUNDED" } }), 1);
  });

  test("STORE resolution records administrative completion and preserves an already partial parent payment", async () => {
    const buyer = await actor(), admin = await actor("ADMIN"), a = await shop(), b = await shop(), simple = await product(a), variant = await product(b, true);
    const { created, read } = await checkout(buyer, [{ product: simple }, { product: variant }]);
    const first = read.storeOrders.find(row => row.store.id === a.store.id)!, second = read.storeOrders.find(row => row.store.id === b.store.id)!;
    await post(`/orders/${first.id}/cancel`, buyer, { expectedVersion: first.version, reason: "BUYER_ORDER_MISTAKE" }).expect(200);
    const opened = await open(buyer, b.owner, second), beforeStock = await stock([simple, variant]);
    const payment = await db.payment.findUniqueOrThrow({ where: { id: created.paymentId } });
    const beforeShipment = await db.shipment.findUniqueOrThrow({ where: { storeOrderId: second.id } });
    const result = (await post(`/admin/disputes/${opened.disputeId}/resolve`, admin,
      { expectedVersion: opened.version, decision: "STORE", returnRequired: false, decisionReason: "Документи підтверджують виконання магазином" }).expect(200)).body.data as ResolutionReceipt;
    assert.equal(result.action, "RESOLVE_STORE"); assert.equal(result.refundAmountMinor, "0"); assert.equal(result.allocationStatus, "RELEASED");
    assert.deepEqual(await db.payment.findUniqueOrThrow({ where: { id: created.paymentId } }), payment);
    assert.equal(await stock([simple, variant]), beforeStock);
    const saved = await db.storeOrder.findUniqueOrThrow({ where: { id: second.id }, include: { shipment: true, paymentAllocation: true } });
    assert.equal(saved.completedAt!.toISOString(), result.occurredAt); assert.equal(saved.paymentAllocation!.releasedAt!.toISOString(), result.occurredAt);
    assert.equal(saved.shipment!.status, "RECEIVED_CONFIRMED"); assert.equal(saved.shipment!.receivedConfirmedAt!.toISOString(), result.occurredAt);
    for (const field of ["carrier", "trackingNumber", "shippedAt"] as const) assert.deepEqual(saved.shipment![field], beforeShipment[field]);
    assert.equal((await buyerOrder(buyer, second.id)).completionAuthority, "ADMIN"); assert.equal((await sellerOrder(b.owner, second.id)).completionAuthority, "ADMIN");
    const history = await db.orderStatusHistory.findMany({ where: { storeOrderId: second.id, toStatus: "COMPLETED" } });
    assert.equal(history.length, 1); assert.equal(history[0]!.actorType, "ADMIN"); assert.equal(history[0]!.actorUserId, admin.id);
    assert.deepEqual(history[0]!.metadata, { schemaVersion: 1, action: "RESOLVE_STORE", orderVersion: result.version, disputeId: opened.disputeId });
    assert.equal(await db.notification.count({ where: { entityId: second.id, type: "ORDER_COMPLETED", context: "BUYER" } }), 1);
    assert.equal(await db.notification.count({ where: { entityId: second.id, type: "PAYMENT_RELEASED", context: "SELLER" } }), 1);
    errorCode(await post(`/orders/${second.id}/confirm-receipt`, buyer, { expectedVersion: result.version, acknowledged: true }).expect(409), "STATUS_CONFLICT");
  });

  test("blocked buyer and owner retain paid cancellation/evidence obligations; blocked unpaid and Admin actions fail", async () => {
    const buyer = await actor(), admin = await actor("ADMIN"), a = await shop(), b = await shop(), simple = await product(a), variant = await product(b, true);
    const paid = await checkout(buyer, [{ product: simple }, { product: variant }]);
    const ownCancellation = await checkout(buyer, [{ product: simple }]);
    const unpaid = await checkout(buyer, [{ product: simple }], false);
    const first = paid.read.storeOrders.find(row => row.store.id === a.store.id)!, second = paid.read.storeOrders.find(row => row.store.id === b.store.id)!;
    const version = await advance(b.owner, second.id, second.version, "SHIPPED");
    await db.user.updateMany({ where: { id: { in: [buyer.id, a.owner.id, b.owner.id, admin.id] } },
      data: { status: "BLOCKED", blockedAt: new Date(), blockedReason: "Paid obligation fixture" } });
    await db.store.updateMany({ where: { id: { in: [a.store.id, b.store.id] } }, data: { status: "BLOCKED" } });
    await db.product.update({ where: { id: simple.id }, data: { publicationStatus: "ARCHIVED" } });
    await db.productVariant.update({ where: { id: variant.variantId! }, data: { isActive: false } });
    errorCode(await post(`/checkouts/${unpaid.created.checkoutId}/cancel`, buyer, { expectedVersion: unpaid.read.version }).expect(403), "ACCOUNT_BLOCKED");
    await post("/checkout/preview", buyer, { expectedCartVersion: 0, delivery: resolutionDelivery }).expect(403);
    await post(`/admin/orders/${first.id}/cancel`, admin, { expectedVersion: first.version, reason: "ADMIN_DECISION", comment: "Спроба" }).expect(403);
    await post(`/seller/orders/${first.id}/cancel`, a.owner, { expectedVersion: first.version, reason: "SELLER_CANNOT_FULFILL" }).expect(200);
    const ownOrder = ownCancellation.read.storeOrders[0]!;
    await post(`/orders/${ownOrder.id}/cancel`, buyer, { expectedVersion: ownOrder.version, reason: "BUYER_CHANGED_MIND" }).expect(200);
    const opened = (await post(`/orders/${second.id}/disputes`, buyer, { expectedVersion: version, reason: "DAMAGED", description: "Пошкоджений товар" }).expect(201)).body.data;
    const evidence = (await post(`/seller/disputes/${opened.disputeId}/evidence`, b.owner, { expectedVersion: opened.version, description: "Пояснення магазину" }).expect(201)).body.data;
    await post(`/disputes/${opened.disputeId}/evidence`, buyer, { expectedVersion: evidence.version, description: "Пояснення покупця" }).expect(201);
    assert.equal((await dispute(buyer, opened.disputeId)).evidence.length, 2); await dispute(b.owner, opened.disputeId, "SELLER");
    assert.equal((await db.product.findUniqueOrThrow({ where: { id: simple.id } })).stockQuantity, 20);
    await get(`/admin/disputes/${opened.disputeId}`, admin).expect(403);
  });

  test("foreign IDs, unpaid seller/admin orders, role injection and missing Origin/key remain private", async () => {
    const buyer = await actor(), foreign = await actor("ADMIN"), admin = await actor("ADMIN"), a = await shop(), simple = await product(a);
    const pending = await checkout(buyer, [{ product: simple }], false), pendingOrder = pending.read.storeOrders[0]!;
    const cancel = { expectedVersion: pendingOrder.version, reason: "SELLER_OUT_OF_STOCK" };
    await post(`/seller/orders/${pendingOrder.id}/cancel`, a.owner, cancel).expect(404);
    await get(`/admin/orders/${pendingOrder.id}`, admin).expect(404);
    assert.deepEqual((await get(`/admin/orders?publicNumber=${pendingOrder.publicNumber}`, admin).expect(200)).body.data.items, []);
    await post(`/orders/${pendingOrder.id}/cancel`, buyer, { expectedVersion: 0, reason: "BUYER_CHANGED_MIND" }).expect(404);
    await post(`/checkouts/${pending.created.checkoutId}/cancel`, foreign, { expectedVersion: pending.read.version }).expect(404);
    await post(`/payments/${pending.created.paymentId}/confirm-demo`, buyer, { outcome: "SUCCESS" }).expect(200);
    const order = await buyerOrder(buyer, pendingOrder.id), body = { expectedVersion: order.version, reason: "BUYER_CHANGED_MIND" };
    await request(app).get("/api/v1/disputes").expect(401);
    await post(`/orders/${order.id}/cancel`, foreign, body).expect(404);
    await post(`/seller/orders/${order.id}/cancel`, foreign, { ...body, reason: "SELLER_OUT_OF_STOCK" }).expect(404);
    await post(`/admin/orders/${order.id}/cancel`, buyer, { ...body, reason: "ADMIN_DECISION", comment: "Немає прав" }).expect(403);
    for (const patch of [{ actorId: foreign.id }, { refundAmountMinor: "1" }, { stockQuantity: 0 }, { reason: "ADMIN_DECISION" }, { expectedVersion: "0" }])
      await post(`/orders/${order.id}/cancel`, buyer, { ...body, ...patch }).expect(400);
    await request(app).post(`/api/v1/orders/${order.id}/cancel`).set("Authorization", buyer.bearer).set("Origin", process.env.APP_ORIGIN!).send(body).expect(400);
    await request(app).post(`/api/v1/orders/${order.id}/cancel`).set("Authorization", buyer.bearer).set("Idempotency-Key", randomUUID()).set("Origin", "http://foreign.invalid").send(body).expect(403);
    const lookup = await get(`/admin/orders?publicNumber=${order.publicNumber}`, admin).expect(200);
    assert.equal(lookup.headers["cache-control"], "no-store"); assert.equal(lookup.body.data.items.length, 1);
    const shown = lookup.body.data.items[0] as AdminResolutionOrderDTO; assert.equal(shown.publicNumber, order.publicNumber);
    assert.equal(shown.items[0]!.id, order.items[0]!.id);
    for (const forbidden of ["delivery", "recipientEmail", "recipientPhone", "buyerId", "checkoutId", "payments", "totalAmountMinor"])
      assert.equal(forbidden in shown, false);
    assert.equal(JSON.stringify(shown).includes(resolutionDelivery.recipientPhone), false);
    assert.deepEqual((await get(`/admin/orders?publicNumber=${order.publicNumber.split("-")[0]}`, admin).expect(200)).body.data.items, []);
    for (const path of ["/admin/orders", "/admin/orders?publicNumber=x&buyerId=forged", "/disputes?page=01", "/seller/disputes?pageSize=101"])
      await get(path, admin).expect(400);
    await get(`/admin/orders/${order.id}`, admin).send({ injected: true }).expect(400);
    const opened = await open(buyer, a.owner, order);
    await get(`/disputes/${opened.disputeId}`, foreign).expect(404); await get(`/seller/disputes/${opened.disputeId}`, foreign).expect(404);
    await post(`/disputes/${opened.disputeId}/evidence`, foreign, { expectedVersion: opened.version, description: "Не власник" }).expect(404);
    for (const extra of [{ imageUrl: "https://example.invalid/image" }, { messageId: randomUUID() }, { storageKey: "../x" }])
      await post(`/disputes/${opened.disputeId}/evidence`, buyer, { expectedVersion: opened.version, description: "Доказ", ...extra }).expect(400);
    errorCode(await post(`/disputes/${opened.disputeId}/evidence`, buyer, { expectedVersion: opened.version, uploadId: randomUUID() }).expect(409), "UPLOAD_NOT_AVAILABLE");
    const buyerList = (await get("/disputes?status=OPEN", buyer).expect(200)).body.data;
    assert.equal(buyerList.total, 1); assert.equal(buyerList.items[0].id, opened.disputeId);
    assert.equal((await get("/seller/disputes?status=OPEN", a.owner).expect(200)).body.data.total, 1);
    assert.equal((await get("/disputes", foreign).expect(200)).body.data.total, 0);
    const queue = (await get("/admin/disputes?status=OPEN&pageSize=100", admin).expect(200)).body.data;
    assert.ok(queue.items.some((row: { id: string }) => row.id === opened.disputeId));
  });

  test("self-Store evidence has one persisted author and distinct buyer/seller notification contexts", async () => {
    const own = await shop(), simple = await product(own), { read } = await checkout(own.owner, [{ product: simple }]);
    const opened = await open(own.owner, own.owner, read.storeOrders[0]!);
    const first = (await post(`/disputes/${opened.disputeId}/evidence`, own.owner, { expectedVersion: opened.version, description: "Контекст покупця" }).expect(201)).body.data;
    await post(`/seller/disputes/${opened.disputeId}/evidence`, own.owner, { expectedVersion: first.version, description: "Контекст магазину" }).expect(201);
    const shown = await dispute(own.owner, opened.disputeId); assert.equal(shown.evidence.length, 2);
    assert.ok(shown.evidence.every(row => row.authorContext === "BUYER_AND_SELLER"));
    const notices = await db.notification.findMany({ where: { entityId: opened.disputeId, type: "DISPUTE_OPENED", recipientUserId: own.owner.id } });
    assert.equal(notices.length, 2); assert.deepEqual(new Set(notices.map(row => row.context)), new Set(["BUYER", "SELLER"]));
    assert.equal(new Set(notices.map(row => row.deduplicationKey)).size, 2);
  });

  test("stale versions, exhausted product versions and stock overflow reject the whole paid cancellation", async () => {
    const buyer = await actor(), a = await shop(), simple = await product(a), variant = await product(a, true);
    const { created, read } = await checkout(buyer, [{ product: simple }, { product: variant }]); const order = read.storeOrders[0]!;
    const body = { expectedVersion: order.version, reason: "BUYER_ORDER_MISTAKE" };
    let before = await businessState(created.checkoutId);
    errorCode(await post(`/orders/${order.id}/cancel`, buyer, { ...body, expectedVersion: order.version + 1 }).expect(409), "VERSION_CONFLICT");
    assert.equal(await businessState(created.checkoutId), before);
    await db.productVariant.update({ where: { id: variant.variantId! }, data: { stockQuantity: 2147483647 } });
    before = await businessState(created.checkoutId);
    errorCode(await post(`/orders/${order.id}/cancel`, buyer, body).expect(409), "STOCK_LIMIT_EXCEEDED");
    assert.equal(await businessState(created.checkoutId), before);
    await db.productVariant.update({ where: { id: variant.variantId! }, data: { stockQuantity: 19 } });
    await db.product.update({ where: { id: variant.id }, data: { version: 2147483647 } }); before = await businessState(created.checkoutId);
    errorCode(await post(`/orders/${order.id}/cancel`, buyer, body).expect(409), "VERSION_LIMIT_REACHED");
    assert.equal(await businessState(created.checkoutId), before);
  });

  for (const terminalStatus of ["REJECTED", "CANCELLED"] as const) {
    test(`${terminalStatus} ordinary Returns permit clean settlement and SQL rejects contradictory physical facts`, async () => {
      const buyer = await actor(), admin = await actor("ADMIN"), store = await shop(), simple = await product(store);
      const paid = await checkout(buyer, [{ product: simple }]), toOpen = await checkout(buyer, [{ product: simple }]);
      const toResolve = await checkout(buyer, [{ product: simple }]), toReceive = await checkout(buyer, [{ product: simple }]);
      const paidOrder = paid.read.storeOrders[0]!, openingOrder = toOpen.read.storeOrders[0]!;
      const resolvingOrder = toResolve.read.storeOrders[0]!, receiptOrder = toReceive.read.storeOrders[0]!;
      const openingVersion = await advance(store.owner, openingOrder.id, openingOrder.version, "SHIPPED");
      const opened = await open(buyer, store.owner, resolvingOrder);
      const receiptVersion = await advance(store.owner, receiptOrder.id, receiptOrder.version, "SHIPPED");
      const now = new Date(), orders = [paidOrder, openingOrder, resolvingOrder, receiptOrder];
      const checkoutIds = [paid, toOpen, toResolve, toReceive].map(value => value.created.checkoutId);
      const returnIds: string[] = [];
      // These are deliberately SQL-valid legacy rows. Approval/rejection facts alone
      // do not mean a physical return, refund or restock happened.
      for (const order of orders) {
        const child = await db.returnRequest.create({ data: { storeOrderId: order.id, storeId: store.store.id,
          buyerId: buyer.id, reason: "DAMAGED", status: terminalStatus, requestedAt: now, approvedAt: now, rejectedAt: now } });
        returnIds.push(child.id);
      }
      const clean = { returnCarrier: null, returnTrackingNumber: null, returnShippedAt: null, returnReceivedAt: null,
        refundedAt: null, restockedAt: null, restockDecision: "PENDING" as const };
      const cancelInput = { expectedVersion: paidOrder.version, reason: "BUYER_CHANGED_MIND" };
      const openInput = { expectedVersion: openingVersion, reason: "DAMAGED", description: "Потрібен розгляд спору" };
      const resolveInput = { expectedVersion: opened.version, decision: "STORE", returnRequired: false, decisionReason: "Перевірені докази" };
      const receiptInput = { expectedVersion: receiptVersion, acknowledged: true };
      const contradictions: Prisma.ReturnRequestUpdateManyMutationInput[] = [
        { returnCarrier: "Unexpected return carrier" },
        { returnCarrier: "Unexpected return carrier", returnTrackingNumber: `Return-${randomUUID()}` },
        { returnShippedAt: now },
        { returnReceivedAt: now },
        { refundedAt: now },
        { returnReceivedAt: now, restockDecision: "DO_NOT_RESTOCK" },
        { returnReceivedAt: now, restockDecision: "RESTOCK", restockedAt: now },
      ];
      // Block 13 rejects these contradictory facts at the database boundary.
      // Keep every old corruption attempt and prove the failed write preserves
      // all checkout effects; active Return guards are covered independently.
      const before = await Promise.all(checkoutIds.map(businessState));
      for (const patch of contradictions) {
        await assert.rejects(
          db.returnRequest.updateMany({ where: { id: { in: returnIds } }, data: { ...clean, ...patch } }),
          (failure: unknown) => {
            const error = failure as { code?: string; message?: string };
            assert.match(error.message ?? "", /Code: `23514`/);
            assert.match(error.message ?? "", /ReturnRequest_/);
            return true;
          });
        assert.deepEqual(await Promise.all(checkoutIds.map(businessState)), before);
      }
      assert.equal((await buyerOrder(buyer, paidOrder.id)).resolution.canCancel, true);
      assert.equal((await buyerOrder(buyer, openingOrder.id)).resolution.canOpenDispute, true);
      assert.equal((await buyerOrder(buyer, receiptOrder.id)).canConfirmReceipt, true);
      assert.ok((await dispute(admin, opened.disputeId, "ADMIN")).availableAdminActions.includes("RESOLVE_STORE"));
      await post(`/orders/${paidOrder.id}/cancel`, buyer, cancelInput).expect(200);
      await post(`/orders/${openingOrder.id}/disputes`, buyer, openInput).expect(201);
      await post(`/admin/disputes/${opened.disputeId}/resolve`, admin, resolveInput).expect(200);
      await post(`/orders/${receiptOrder.id}/confirm-receipt`, buyer, receiptInput).expect(200);
      const preserved = await db.returnRequest.findMany({ where: { id: { in: returnIds } } });
      assert.ok(preserved.every(row => row.status === terminalStatus && row.approvedAt?.getTime() === now.getTime()
        && row.rejectedAt?.getTime() === now.getTime() && row.returnReceivedAt === null && row.restockDecision === "PENDING"));
    });
  }
});
after(async () => { await db.$disconnect(); });
