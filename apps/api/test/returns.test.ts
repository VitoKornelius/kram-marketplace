import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import type { ReturnReceipt, ResolutionReceipt } from "@marketplace/shared";
import { errorCode } from "./helpers/resolution-fixtures.js";
import { returnsFixtures } from "./helpers/returns-fixtures.js";

const testDatabase = process.env.DATABASE_TEST_URL;
if (testDatabase) assert.match(new URL(testDatabase).pathname, /(?:^|[_/-])test(?:ing)?(?:$|[_-])/i, "Returns require an isolated test database");
process.env.DATABASE_URL = testDatabase ?? "postgresql://test:test@127.0.0.1:1/returns_test";
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "returns-integration-only-secret-".repeat(4);
process.env.APP_ORIGIN = "http://localhost:8088";
process.env.LOG_LEVEL = "silent";
const { createApp } = await import("../src/app.js");
const { db } = await import("../src/db.js");
const { signAccess } = await import("../src/auth/crypto.js");
const validation = await import("../src/returns/validation.js");
const resolutionValidation = await import("../src/resolution/validation.js");
const f = returnsFixtures(db, createApp({ credentialLimit: 1000, mailer: async () => {} }), signAccess, testDatabase ?? process.env.DATABASE_URL);

describe("physical return wire boundaries", () => {
  test("explicit whole-order choices, strict versions and bounded text", () => {
    assert.deepEqual(validation.requestInput.parse({ expectedVersion: 0, reason: "OTHER", comment: "  Причина  " }),
      { expectedVersion: 0, reason: "OTHER", comment: "Причина" });
    for (const patch of [{ reason: "OTHER" }, { expectedVersion: "0" }, { expectedVersion: -1 }, { expectedVersion: 2147483648 },
      { reason: "NOT_RECEIVED" }, { status: "APPROVED" }, { amountMinor: "1" }, { actorId: randomUUID() }])
      assert.equal(validation.requestInput.safeParse({ expectedVersion: 0, reason: "WRONG_ITEM", ...patch }).success, false);
    assert.equal(validation.receiveInput.safeParse({ expectedVersion: 1, restockDecision: "PENDING", reason: "Причина" }).success, false);
    assert.equal(validation.receiveInput.safeParse({ expectedVersion: 1, restockDecision: "RESTOCK", reason: " " }).success, false);
    assert.equal(validation.shipInput.safeParse({ expectedVersion: 0, returnCarrier: "x".repeat(81), returnTrackingNumber: "x" }).success, false);
    for (const extra of [{ evidenceReviewed: false }, { evidenceIds: [] }, { restockDecision: "RESTOCK" }])
      assert.equal(validation.adminReceiveInput.safeParse({ expectedVersion: 0, expectedDisputeVersion: 0, restockDecision: "DO_NOT_RESTOCK",
        reason: "Докази отримання", evidenceIds: [randomUUID()], evidenceReviewed: true, ...extra }).success, false);
    const duplicate = randomUUID();
    assert.equal(validation.denyInput.safeParse({ expectedVersion: 0, expectedDisputeVersion: 0, finding: "NOT_RECEIVED",
      reason: "Отримання не доведено", evidenceIds: [duplicate, duplicate], evidenceReviewed: true }).success, false);
    assert.equal(validation.denyInput.safeParse({ expectedVersion: 0, expectedDisputeVersion: 0, finding: "NOT_RECEIVED",
      reason: "Отримання не доведено", evidenceIds: [], evidenceReviewed: true }).success, true);
  });
  test("legacy required-return normalization remains byte-shape compatible and new forms are disjoint", () => {
    const legacy = { expectedVersion: 4, decision: "BUYER", returnRequired: true, decisionReason: "Потрібне повернення" };
    assert.deepEqual(resolutionValidation.resolveInput.parse(legacy), legacy);
    assert.equal(resolutionValidation.resolveInput.safeParse({ ...legacy, expectedReturnVersion: null }).success, false);
    assert.equal(resolutionValidation.resolveInput.safeParse({ ...legacy, expectedReturnVersion: 2, returnRequest: { reason: "WRONG_ITEM" } }).success, false);
    assert.equal(resolutionValidation.resolveInput.safeParse({ ...legacy, expectedReturnVersion: null, returnRequest: { reason: "OTHER" } }).success, false);
    assert.equal(resolutionValidation.resolveInput.safeParse({ ...legacy, returnRequired: false, expectedReturnVersion: 2 }).success, false);
    assert.equal(resolutionValidation.evidenceInput.safeParse({ expectedVersion: 0, description: "Доказ", phase: "RETURN_RECEIPT" }).success, false);
  });
});

describe("physical returns HTTP", { skip: !testDatabase }, () => {
  before(() => f.setup());
  after(async () => { await f.retire(); await db.$disconnect(); });

  for (const restockDecision of ["RESTOCK", "DO_NOT_RESTOCK"] as const) for (const variant of [false, true]) {
    test(`ordinary ${variant ? "variant" : "simple"} receive ${restockDecision} refunds all snapshots and preserves outbound facts`, async () => {
      const flow = await f.dispatched({ variant, quantity: 2 }), id = flow.row.returnId;
      const productBefore = await db.product.findUniqueOrThrow({ where: { id: flow.item.id }, include: { variants: true } });
      const outbound = await db.shipment.findUniqueOrThrow({ where: { storeOrderId: flow.order.id } });
      const before = await db.paymentAllocation.findUniqueOrThrow({ where: { storeOrderId: flow.order.id } });
      const body = { expectedVersion: flow.row.version, restockDecision, reason: "Усі повернуті товари перевірено." }, key = randomUUID();
      const response = await f.post(`/seller/returns/${id}/receive-and-refund`, flow.seller.owner, body, key).expect(200);
      const receipt = response.body.data as ReturnReceipt;
      assert.equal(receipt.refundAmountMinor, "20000"); assert.equal(receipt.status, "REFUNDED"); assert.equal(receipt.version, flow.row.version + 2);
      const detail = await f.detail(flow.buyer, id);
      assert.deepEqual(detail.history.map(event => event.action), ["REQUEST", "APPROVE", "SHIP", "RECEIVE", "REFUND"]);
      assert.deepEqual(detail.history.map(event => event.version), [0, 1, 2, 3, 4]);
      assert.equal(detail.history[3]!.occurredAt, detail.history[4]!.occurredAt);
      const returnNotices = await db.notification.findMany({ where: { entityId: id, entityType: "RETURN_REQUEST" } });
      const noticeTypes = ["RETURN_REQUESTED", "RETURN_APPROVED", "RETURN_SHIPPED", "RETURN_RECEIVED", "RETURN_REFUNDED"];
      assert.equal(returnNotices.length, 10);
      for (const [index, event] of detail.history.entries()) {
        const type = noticeTypes[index]!;
        for (const [context, recipientUserId, prefix] of [["BUYER", flow.buyer.id, ""], ["SELLER", flow.seller.owner.id, "/seller"]] as const) {
          const sent = returnNotices.filter(notice => notice.type === type && notice.context === context && notice.recipientUserId === recipientUserId);
          assert.equal(sent.length, 1);
          assert.equal(sent[0]!.deduplicationKey, `RETURN:${id}:${event.id}:${context}:${recipientUserId}:${type}`);
          assert.equal(sent[0]!.actionUrl, `${prefix}/returns/${id}`);
        }
      }
      assert.equal(detail.restockDecision, restockDecision); assert.equal(detail.availableActions.length, 0);
      assert.equal(detail.order.items[0]!.lineTotalMinor, "20000");
      assert.deepEqual(await db.shipment.findUniqueOrThrow({ where: { storeOrderId: flow.order.id } }), outbound);
      const after = await db.paymentAllocation.findUniqueOrThrow({ where: { storeOrderId: flow.order.id } });
      assert.equal(after.status, "REFUNDED"); assert.equal(after.grossAmountMinor, before.grossAmountMinor);
      assert.equal(after.platformFeeMinor, before.platformFeeMinor); assert.equal(after.sellerAmountMinor, before.sellerAmountMinor);
      const productAfter = await db.product.findUniqueOrThrow({ where: { id: flow.item.id }, include: { variants: true } });
      assert.equal(productAfter.version, productBefore.version + (restockDecision === "RESTOCK" ? 1 : 0));
      const stock = variant ? productAfter.variants[0]!.stockQuantity : productAfter.stockQuantity;
      assert.equal(stock, restockDecision === "RESTOCK" ? 20 : 18);
      const movements = await db.inventoryMovement.findMany({ where: { orderItem: { storeOrderId: flow.order.id }, reason: "RETURN_RESTOCK" } });
      assert.equal(movements.length, restockDecision === "RESTOCK" ? 1 : 0);
      if (movements.length) { assert.equal(movements[0]!.quantityDelta, 2); assert.equal(movements[0]!.operationKey, `return:${id}:${movements[0]!.orderItemId}`); }
      const frozen = await f.businessState(flow.created.checkoutId);
      assert.deepEqual((await f.post(`/seller/returns/${id}/receive-and-refund`, flow.seller.owner, body, key).expect(200)).body, response.body);
      assert.equal(await f.businessState(flow.created.checkoutId), frozen);
      await f.post(`/seller/returns/${id}/receive-and-refund`, flow.seller.owner, { ...body, expectedVersion: receipt.version }).expect(409);
      assert.equal((await f.buyerOrder(flow.buyer, flow.order.id)).canConfirmReceipt, false);
    });
  }
  test("ordinary reject/cancel keep lifetime identity and explicitly permit dispute after closure", async () => {
    for (const action of ["reject", "cancel"] as const) {
      const flow = action === "cancel" ? await f.approved() : await f.requested();
      const path = action === "cancel" ? `/returns/${flow.row.returnId}/cancel` : `/seller/returns/${flow.row.returnId}/reject`;
      const input = action === "cancel" ? { expectedVersion: flow.row.version, reason: "Вирішено звернутись зі спором." }
        : { expectedVersion: flow.row.version, decisionReason: "Магазин відхилив запит." };
      const result = (await f.post(path, action === "cancel" ? flow.buyer : flow.seller.owner, input).expect(200)).body.data;
      assert.equal(result.status, action === "cancel" ? "CANCELLED" : "REJECTED");
      const event = (await f.detail(flow.buyer, flow.row.returnId)).history.at(-1)!;
      const notices = await db.notification.findMany({ where: { entityId: flow.row.returnId, type: action === "cancel" ? "RETURN_CANCELLED" : "RETURN_REJECTED" } });
      assert.equal(notices.length, 2); assert.ok(notices.every(notice => notice.deduplicationKey!.includes(`:${event.id}:`)));
      errorCode(await f.post(`/orders/${flow.order.id}/returns`, flow.buyer, flow.requestBody).expect(409), "RETURN_ALREADY_EXISTS");
      const current = await f.buyerOrder(flow.buyer, flow.order.id);
      assert.equal(current.resolution.canOpenDispute, true); assert.equal(current.canConfirmReceipt, true);
      await f.post(`/orders/${flow.order.id}/disputes`, flow.buyer, { expectedVersion: current.version, reason: "WRONG_ITEM", description: "Прошу розгляд спору." }).expect(201);
      assert.equal((await f.detail(flow.buyer, flow.row.returnId)).disputeId, null);
    }
  });
  test("pre-dispatch return freezes dispute and outbound receipt until buyer explicitly cancels", async () => {
    const flow = await f.requested(), frozen = await f.businessState(flow.created.checkoutId);
    errorCode(await f.post(`/orders/${flow.order.id}/disputes`, flow.buyer, { expectedVersion: flow.order.version,
      reason: "WRONG_ITEM", description: "Спір" }).expect(409), "ORDER_HAS_ACTIVE_RETURN");
    await f.post(`/orders/${flow.order.id}/confirm-receipt`, flow.buyer, { expectedVersion: flow.order.version, acknowledged: true }).expect(409);
    assert.equal(await f.businessState(flow.created.checkoutId), frozen);
    await f.post(`/returns/${flow.row.returnId}/ship`, flow.buyer, { expectedVersion: flow.row.version, returnCarrier: "X", returnTrackingNumber: "Y" }).expect(409);
  });
  test("required return is explicit and leaves funds and order versions pending until receipt", async () => {
    const flow = await f.required(), id = flow.row.returnId;
    assert.equal(flow.decision.action, "RESOLVE_BUYER_RETURN_REQUIRED"); assert.equal(flow.decision.refundAmountMinor, "0");
    assert.equal(flow.decision.status, "DISPUTED"); assert.equal(flow.decision.version, flow.order.version + 1);
    assert.equal((await f.detail(flow.buyer, id)).mode, "DISPUTE_REQUIRED");
    assert.equal((await f.dispute(flow.buyer, flow.row.disputeId!)).activeEvidencePhase, "RETURN_RECEIPT");
    await f.post(`/returns/${id}/cancel`, flow.buyer, { expectedVersion: flow.row.version, reason: "Відмова" }).expect(409);
    await f.post(`/seller/returns/${id}/reject`, flow.seller.owner, { expectedVersion: flow.row.version, decisionReason: "Відмова" }).expect(409);
    await f.post(`/seller/returns/${id}/receive-and-refund`, flow.seller.owner, { expectedVersion: flow.row.version, restockDecision: "DO_NOT_RESTOCK", reason: "Отримано." }).expect(200);
    const dispute = await f.dispute(flow.buyer, flow.row.disputeId!);
    assert.equal(dispute.requiredReturnOutcome, "REFUNDED"); assert.equal(dispute.requiredReturnPending, false); assert.equal(dispute.canAddEvidence, false);
    await f.post(`/disputes/${dispute.id}/evidence`, flow.buyer, { expectedVersion: dispute.version, description: "Пізній доказ" }).expect(409);
  });
  test("Admin reuses clean rejected or cancelled identity without rewriting original facts", async () => {
    for (const action of ["reject", "cancel"] as const) {
      const flow = action === "cancel" ? await f.approved() : await f.requested(), admin = await f.actor("ADMIN");
      const closed = (await f.post(`${action === "reject" ? "/seller" : ""}/returns/${flow.row.returnId}/${action}`,
        action === "reject" ? flow.seller.owner : flow.buyer, action === "reject" ? { expectedVersion: flow.row.version, decisionReason: "Відхилено" }
          : { expectedVersion: flow.row.version, reason: "Скасовано" }).expect(200)).body.data;
      const previous = await db.returnRequest.findUniqueOrThrow({ where: { id: flow.row.returnId } });
      const opened = (await f.post(`/orders/${flow.order.id}/disputes`, flow.buyer, { expectedVersion: flow.order.version,
        reason: "WRONG_ITEM", description: "Прошу переглянути" }).expect(201)).body.data;
      const result = (await f.post(`/admin/disputes/${opened.disputeId}/resolve`, admin, { expectedVersion: opened.version,
        decision: "BUYER", returnRequired: true, expectedReturnVersion: closed.version, decisionReason: "Повернення необхідне" }).expect(200)).body.data as ResolutionReceipt;
      assert.equal(result.returnRequest!.id, previous.id); assert.equal(result.returnRequest!.status, "APPROVED");
      const row = await db.returnRequest.findUniqueOrThrow({ where: { id: previous.id } });
      assert.equal(row.reason, previous.reason); assert.equal(row.comment, previous.comment); assert.deepEqual(row.requestedAt, previous.requestedAt);
      assert.deepEqual(row.rejectedAt, previous.rejectedAt);
      if (previous.approvedAt) { assert.deepEqual(row.approvedAt, previous.approvedAt); assert.equal(row.approvedByUserId, previous.approvedByUserId); }
    }
  });
  for (const status of ["REJECTED", "CANCELLED"] as const) test(`legacy ${status} approval with unknown actor survives required reuse, shipping and refund`, async () => {
    const flow = await f.legacyApprovedTerminal(status), admin = await f.actor("ADMIN");
    const opened = (await f.post(`/orders/${flow.order.id}/disputes`, flow.buyer, { expectedVersion: flow.order.version,
      reason: "WRONG_ITEM", description: "Прошу розглянути історичне повернення." }).expect(201)).body.data;
    const required = (await f.post(`/admin/disputes/${opened.disputeId}/resolve`, admin, { expectedVersion: opened.version,
      decision: "BUYER", returnRequired: true, expectedReturnVersion: flow.legacy.version,
      decisionReason: "Повернення погоджено за результатами розгляду спору." }).expect(200)).body.data as ResolutionReceipt;
    const approved = await db.returnRequest.findUniqueOrThrow({ where: { id: flow.legacy.id } });
    assert.equal(required.returnRequest!.id, flow.legacy.id); assert.equal(approved.status, "APPROVED");
    assert.deepEqual(approved.approvedAt, flow.legacy.approvedAt); assert.equal(approved.approvedByUserId, null);
    assert.deepEqual(approved.rejectedAt, flow.legacy.rejectedAt);
    const authorization = await db.returnRequestEvent.findFirstOrThrow({ where: { returnRequestId: flow.legacy.id, action: "ADMIN_RETURN_REQUIRED" } });
    assert.equal(authorization.actorType, "ADMIN"); assert.equal(authorization.actorUserId, admin.id);
    assert.ok(authorization.createdAt >= flow.legacy.approvedAt!);
    assert.ok((await f.detail(flow.buyer, approved.id)).availableActions.includes("SHIP"));
    const shipped = (await f.post(`/returns/${approved.id}/ship`, flow.buyer, { expectedVersion: approved.version,
      returnCarrier: "Перевізник", returnTrackingNumber: `LEGACY-${randomUUID()}` }).expect(200)).body.data as ReturnReceipt;
    await f.post(`/seller/returns/${approved.id}/receive-and-refund`, flow.seller.owner, { expectedVersion: shipped.version,
      restockDecision: "DO_NOT_RESTOCK", reason: "Отримано всі повернуті товари." }).expect(200);
    const completed = await db.returnRequest.findUniqueOrThrow({ where: { id: approved.id } });
    assert.equal(completed.status, "REFUNDED"); assert.equal(completed.approvedByUserId, null); assert.deepEqual(completed.approvedAt, flow.legacy.approvedAt);
    assert.deepEqual(completed.requestedAt, flow.legacy.requestedAt); assert.equal(completed.comment, flow.legacy.comment);
    assert.deepEqual((await f.detail(flow.buyer, approved.id)).history.map(event => event.action), ["ADMIN_RETURN_REQUIRED", "SHIP", "RECEIVE", "REFUND"]);
  });
  test("dispatched ordinary escalation preserves dispatch and supports the Admin required decision", async () => {
    const flow = await f.dispatched(), admin = await f.actor("ADMIN"), before = await db.returnRequest.findUniqueOrThrow({ where: { id: flow.row.returnId } });
    const opened = (await f.post(`/orders/${flow.order.id}/disputes`, flow.buyer, { expectedVersion: flow.order.version,
      expectedReturnVersion: flow.row.version, reason: "WRONG_ITEM", description: "Магазин заперечує отримання повернення." }).expect(201)).body.data;
    const pending = await f.detail(flow.buyer, flow.row.returnId); assert.equal(pending.status, "RETURN_SHIPPED"); assert.equal(pending.mode, "DISPUTE_PENDING");
    await f.post(`/seller/returns/${flow.row.returnId}/receive-and-refund`, flow.seller.owner,
      { expectedVersion: pending.version, restockDecision: "RESTOCK", reason: "Отримано" }).expect(409);
    errorCode(await f.post(`/admin/disputes/${opened.disputeId}/resolve`, admin, { expectedVersion: opened.version,
      decision: "STORE", returnRequired: false, decisionReason: "Рішення" }).expect(409), "RETURN_DISPATCHED_REQUIRES_ADJUDICATION");
    const result = (await f.post(`/admin/disputes/${opened.disputeId}/resolve`, admin, { expectedVersion: opened.version,
      decision: "BUYER", returnRequired: true, expectedReturnVersion: pending.version, decisionReason: "Потрібно підтвердити отримання." }).expect(200)).body.data;
    assert.equal(result.returnRequest.status, "RETURN_SHIPPED");
    const after = await db.returnRequest.findUniqueOrThrow({ where: { id: before.id } });
    assert.equal(after.returnCarrier, before.returnCarrier); assert.equal(after.returnTrackingNumber, before.returnTrackingNumber); assert.deepEqual(after.returnShippedAt, before.returnShippedAt);
    assert.deepEqual((await f.detail(flow.buyer, before.id)).history.map(event => event.action), ["REQUEST", "APPROVE", "SHIP", "DISPUTE_LINKED", "ADMIN_RETURN_REQUIRED"]);
  });
  test("Admin receipt requires attached current evidence and can only refund without restocking", async () => {
    const flow = await f.required(), disputeId = flow.row.disputeId!;
    const evidence = (await f.post(`/disputes/${disputeId}/evidence`, flow.buyer,
      { expectedVersion: flow.row.disputeVersion, description: "Магазин письмово підтвердив отримання всіх товарів." }).expect(201)).body.data;
    const detail = await f.dispute(flow.admin, disputeId, "ADMIN"); assert.equal(detail.evidence[0]!.phase, "RETURN_RECEIPT");
    const body = { expectedVersion: flow.row.version, expectedDisputeVersion: evidence.version, restockDecision: "DO_NOT_RESTOCK",
      reason: "Перевірено доказ фактичного отримання.", evidenceIds: [evidence.evidenceId], evidenceReviewed: true };
    errorCode(await f.post(`/admin/returns/${flow.row.returnId}/receive-and-refund`, flow.admin,
      { ...body, expectedDisputeVersion: flow.row.disputeVersion }).expect(409), "VERSION_CONFLICT");
    errorCode(await f.post(`/admin/returns/${flow.row.returnId}/receive-and-refund`, flow.admin,
      { ...body, evidenceIds: [randomUUID()] }).expect(409), "EVIDENCE_NOT_AVAILABLE");
    await f.post(`/admin/returns/${flow.row.returnId}/receive-and-refund`, flow.admin, body).expect(200);
    const saved = await f.detail(flow.admin, flow.row.returnId, "ADMIN"); assert.equal(saved.restockedAt, null);
    assert.equal(saved.history.at(-2)!.actorType, "ADMIN"); assert.equal(saved.history.at(-1)!.actorType, "ADMIN");
    assert.equal(await db.adminAuditLog.count({ where: { entityId: flow.row.returnId, action: "RETURN_RECEIVE_AND_REFUND" } }), 1);
  });
  for (const conditional of [false, true]) test(`Admin denial ${conditional ? "preserves conditional BUYER decision" : "resolves pending dispute STORE"} without a fabricated receipt`, async () => {
    const flow = conditional ? await f.required() : await f.dispatched(), admin = "admin" in flow ? flow.admin : await f.actor("ADMIN");
    let disputeId = flow.row.disputeId, disputeVersion = flow.row.disputeVersion, returnVersion = flow.row.version;
    if (!disputeId) {
      const opened = (await f.post(`/orders/${flow.order.id}/disputes`, flow.buyer, { expectedVersion: flow.order.version,
        expectedReturnVersion: returnVersion, reason: "WRONG_ITEM", description: "Отримання повернення не підтверджено." }).expect(201)).body.data;
      disputeId = opened.disputeId; disputeVersion = opened.version; returnVersion = opened.returnRequest.version;
    }
    const priorDecision = await db.dispute.findUniqueOrThrow({ where: { id: disputeId! } });
    const resolutionAuditsBefore = await db.adminAuditLog.findMany({ where: { entityId: disputeId!, action: "DISPUTE_RESOLVE" } });
    const resolvedNoticesBefore = await db.notification.findMany({ where: { entityId: disputeId!, type: "DISPUTE_RESOLVED" } });
    const priorReturn = await db.returnRequest.findUniqueOrThrow({ where: { id: flow.row.returnId } });
    const priorOrder = await db.storeOrder.findUniqueOrThrow({ where: { id: flow.order.id } });
    const priorAllocation = await db.paymentAllocation.findUniqueOrThrow({ where: { storeOrderId: flow.order.id } });
    const outbound = await db.shipment.findUniqueOrThrow({ where: { storeOrderId: flow.order.id } });
    const payment = await db.payment.findUniqueOrThrow({ where: { id: flow.created.paymentId } });
    const stock = await f.stock([flow.item]);
    const denialBody = { expectedVersion: returnVersion, expectedDisputeVersion: disputeVersion, finding: "RECEIPT_NOT_PROVEN",
      reason: "Розглянуто матеріали; фактичне отримання повернення не доведено.", evidenceIds: [], evidenceReviewed: true }, denialKey = randomUUID();
    const denialResponse = await f.post(`/admin/returns/${flow.row.returnId}/deny-receipt-and-release`, admin, denialBody, denialKey).expect(200);
    const result = denialResponse.body.data as ReturnReceipt;
    assert.equal(result.status, "REJECTED"); assert.equal(result.orderStatus, "COMPLETED"); assert.equal(result.allocationStatus, "RELEASED"); assert.equal(result.refundAmountMinor, "0");
    const row = await db.returnRequest.findUniqueOrThrow({ where: { id: result.returnId } });
    assert.deepEqual(row.returnShippedAt, priorReturn.returnShippedAt); assert.equal(row.returnTrackingNumber, priorReturn.returnTrackingNumber);
    assert.equal(row.returnReceivedAt, null); assert.equal(row.refundedAt, null); assert.equal(row.restockedAt, null); assert.equal(row.restockDecision, "PENDING");
    assert.deepEqual(await db.shipment.findUniqueOrThrow({ where: { storeOrderId: flow.order.id } }), outbound);
    assert.deepEqual(await db.payment.findUniqueOrThrow({ where: { id: flow.created.paymentId } }), payment); assert.equal(await f.stock([flow.item]), stock);
    const decision = await db.dispute.findUniqueOrThrow({ where: { id: disputeId! } });
    assert.equal(decision.decision, conditional ? "BUYER" : "STORE"); assert.equal(decision.returnRequired, conditional);
    if (conditional) { assert.equal(decision.decisionReason, priorDecision.decisionReason); assert.deepEqual(decision.resolvedAt, priorDecision.resolvedAt); }
    assert.equal((await f.buyerOrder(flow.buyer, flow.order.id)).completionAuthority, "ADMIN");
    assert.equal((await f.sellerOrder(flow.seller.owner, flow.order.id)).completionAuthority, "ADMIN");
    assert.equal((await f.get(`/admin/orders/${flow.order.id}`, admin).expect(200)).body.data.completionAuthority, "ADMIN");
    const detail = await f.detail(flow.buyer, row.id); assert.equal(detail.receiptAdjudication!.finding, "RECEIPT_NOT_PROVEN"); assert.equal(detail.mode, "DISPUTE_CLOSED");
    assert.equal(detail.history.some(event => event.action === "RECEIVE"), false);
    const denialEvent = detail.history.find(event => event.action === "ADMIN_RETURN_DENIED")!;
    const resolutionAuditsAfter = await db.adminAuditLog.findMany({ where: { entityId: disputeId!, action: "DISPUTE_RESOLVE" } });
    const resolvedNoticesAfter = await db.notification.findMany({ where: { entityId: disputeId!, type: "DISPUTE_RESOLVED" } });
    if (conditional) {
      assert.deepEqual(resolutionAuditsAfter, resolutionAuditsBefore); assert.deepEqual(resolvedNoticesAfter, resolvedNoticesBefore);
    } else {
      assert.equal(resolutionAuditsAfter.length, resolutionAuditsBefore.length + 1);
      assert.equal(resolvedNoticesAfter.length, resolvedNoticesBefore.length + 2);
      assert.deepEqual(resolvedNoticesAfter.map(notice => notice.context).sort(), ["BUYER", "SELLER"]);
      assert.ok(resolvedNoticesAfter.every(notice => notice.deduplicationKey!.includes(`:${denialEvent.id}:`)));
      assert.equal((resolutionAuditsAfter[0]!.metadata as { returnEventId: string }).returnEventId, denialEvent.id);
    }
    const denialAudit = await db.adminAuditLog.findFirstOrThrow({ where: { entityId: row.id, action: "RETURN_DENY_RECEIPT_AND_RELEASE" } });
    const metadata = denialAudit.metadata as Record<string, unknown>;
    assert.equal(metadata.returnEventId, denialEvent.id);
    assert.equal(metadata.previousOrderStatus, priorOrder.status); assert.equal(metadata.nextOrderStatus, "COMPLETED");
    assert.equal(metadata.previousOrderVersion, priorOrder.version); assert.equal(metadata.nextOrderVersion, priorOrder.version + 1);
    assert.equal(metadata.paymentAllocationId, priorAllocation.id);
    assert.equal(metadata.previousAllocationStatus, priorAllocation.status); assert.equal(metadata.nextAllocationStatus, "RELEASED");
    assert.equal(metadata.previousAllocationVersion, priorAllocation.version); assert.equal(metadata.nextAllocationVersion, priorAllocation.version + 1);
    const denialNotices = await db.notification.findMany({ where: { entityId: row.id, type: "RETURN_RECEIPT_DENIED", context: { in: ["BUYER", "SELLER"] } } });
    assert.equal(denialNotices.length, 2);
    assert.ok(denialNotices.every(notice => notice.deduplicationKey === `RETURN:${row.id}:${denialEvent.id}:${notice.context}:${notice.recipientUserId}:RETURN_RECEIPT_DENIED`));
    assert.equal(await db.notification.count({ where: { entityId: row.id, type: { in: ["RETURN_RECEIVED", "RETURN_REFUNDED"] } } }), 0);
    const dispute = await f.dispute(flow.buyer, disputeId!); assert.equal(dispute.canAddEvidence, false); assert.equal(dispute.requiredReturnPending, false);
    assert.equal(dispute.requiredReturnOutcome, conditional ? "DENIED_RECEIPT" : null);
    await f.post(`/disputes/${disputeId}/evidence`, flow.buyer, { expectedVersion: dispute.version, description: "Пізній доказ" }).expect(409);
    const frozen = await f.businessState(flow.created.checkoutId);
    assert.deepEqual((await f.post(`/admin/returns/${flow.row.returnId}/deny-receipt-and-release`, admin, denialBody, denialKey).expect(200)).body, denialResponse.body);
    assert.equal(await f.businessState(flow.created.checkoutId), frozen);
  });
  test("separate receipt phase budgets count persisted uploads/entries without resetting initial proof", async () => {
    const flow = await f.shipped(), admin = await f.actor("ADMIN");
    const opened = (await f.post(`/orders/${flow.order.id}/disputes`, flow.buyer, { expectedVersion: flow.order.version,
      reason: "WRONG_ITEM", description: "Спір з доказами" }).expect(201)).body.data;
    const initial = (await f.post(`/disputes/${opened.disputeId}/evidence`, flow.buyer, { expectedVersion: opened.version, description: "Початковий доказ" }).expect(201)).body.data;
    await f.post(`/admin/disputes/${opened.disputeId}/resolve`, admin, { expectedVersion: initial.version, decision: "BUYER", returnRequired: true,
      expectedReturnVersion: null, returnRequest: { reason: "WRONG_ITEM" }, decisionReason: "Необхідно повернути товар" }).expect(200);
    let detail = await f.dispute(flow.buyer, opened.disputeId);
    for (let index = 0; index < 30; index++) {
      const value = (await f.post(`/disputes/${opened.disputeId}/evidence`, flow.buyer,
        { expectedVersion: detail.version, description: `Доказ повернення ${index}` }).expect(201)).body.data;
      detail = { ...detail, version: value.version };
    }
    errorCode(await f.post(`/disputes/${opened.disputeId}/evidence`, flow.buyer,
      { expectedVersion: detail.version, description: "Понад межу" }).expect(409), "EVIDENCE_LIMIT_REACHED");
    detail = await f.dispute(flow.buyer, opened.disputeId);
    assert.equal(detail.evidence.filter(entry => entry.phase === "DISPUTE").length, 1);
    assert.equal(detail.evidence.filter(entry => entry.phase === "RETURN_RECEIPT").length, 30);
    assert.equal(detail.evidencePhases[0]!.ownEntryLimit, 100); assert.equal(detail.evidencePhases[1]!.ownEntryLimit, 30);
    assert.equal(detail.evidencePhases[1]!.ownImageLimit, 10); assert.equal(detail.canAddEvidence, false);
    const seller = await f.dispute(flow.seller.owner, opened.disputeId, "SELLER"); assert.equal(seller.canAddEvidence, true);
  });
  test("foreign access is private, blocked participants keep paid obligations, and lists are scoped", async () => {
    const flow = await f.requested(), stranger = await f.actor(), admin = await f.actor("ADMIN");
    for (const prefix of ["", "/seller"]) errorCode(await f.get(`${prefix}/returns/${flow.row.returnId}`, stranger).expect(404), "RESOURCE_NOT_FOUND");
    await f.post(`/seller/returns/${flow.row.returnId}/approve`, admin, { expectedVersion: flow.row.version, decisionReason: "Чужий магазин" }).expect(404);
    await f.get(`/admin/returns/${flow.row.returnId}`, stranger).expect(403);
    assert.equal((await f.get("/returns", stranger).expect(200)).body.data.total, 0);
    assert.equal((await f.get("/seller/returns", flow.seller.owner).expect(200)).body.data.total, 1);
    await db.user.updateMany({ where: { id: { in: [flow.buyer.id, flow.seller.owner.id] } }, data: { status: "BLOCKED", blockedAt: new Date(), blockedReason: "Тест обов'язків" } });
    await db.store.update({ where: { id: flow.seller.store.id }, data: { status: "BLOCKED", blockedAt: new Date(), moderationReason: "Тест обов'язків" } });
    const approved = (await f.post(`/seller/returns/${flow.row.returnId}/approve`, flow.seller.owner,
      { expectedVersion: flow.row.version, decisionReason: "Оплачене зобов'язання" }).expect(200)).body.data;
    await f.post(`/returns/${flow.row.returnId}/ship`, flow.buyer, { expectedVersion: approved.version, returnCarrier: "Перевізник", returnTrackingNumber: "BLOCKED-PAID" }).expect(200);
    const response = await f.get(`/returns/${flow.row.returnId}`, flow.buyer).expect(200); assert.equal(response.headers["cache-control"], "no-store");
    const serialized = JSON.stringify(response.body); assert.equal(serialized.includes("recipientPhone"), false); assert.equal(serialized.includes("actorUserId"), false); assert.equal(serialized.includes("storageKey"), false);
  });
  test("new legacy required execution records a details error without business changes", async () => {
    const flow = await f.shipped(), admin = await f.actor("ADMIN");
    const opened = (await f.post(`/orders/${flow.order.id}/disputes`, flow.buyer, { expectedVersion: flow.order.version,
      reason: "WRONG_ITEM", description: "Спір" }).expect(201)).body.data;
    const state = await f.businessState(flow.created.checkoutId), key = randomUUID();
    const body = { expectedVersion: opened.version, decision: "BUYER", returnRequired: true, decisionReason: "Потрібне повернення" };
    const response = await f.post(`/admin/disputes/${opened.disputeId}/resolve`, admin, body, key).expect(409);
    errorCode(response, "RETURN_DETAILS_REQUIRED"); assert.equal(await f.businessState(flow.created.checkoutId), state);
    assert.deepEqual((await f.post(`/admin/disputes/${opened.disputeId}/resolve`, admin, body, key).expect(409)).body, response.body);
  });
});
