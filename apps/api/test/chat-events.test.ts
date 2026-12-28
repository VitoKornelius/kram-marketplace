import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { returnsFixtures } from "./helpers/returns-fixtures.js";

const database = process.env.DATABASE_TEST_URL;
if (database) assert.match(new URL(database).pathname, /(?:^|[_/-])test(?:ing)?(?:$|[_-])/i);
process.env.DATABASE_URL = database ?? "postgresql://test:test@127.0.0.1:1/chat_events_test";
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "chat-events-integration-secret-".repeat(4);
process.env.APP_ORIGIN = "http://localhost:8088";
process.env.LOG_LEVEL = "silent";
const { createApp } = await import("../src/app.js");
const { db } = await import("../src/db.js");
const { signAccess } = await import("../src/auth/crypto.js");
const f = returnsFixtures(db, createApp({ credentialLimit: 1000, mailer: async () => {} }), signAccess, process.env.DATABASE_URL);
const events = (storeOrderId: string) => db.message.findMany({ where: { storeOrderId, type: "SYSTEM_EVENT" }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
async function types(id: string) {
  const rows = await events(id);
  for (let index = 1; index < rows.length; index++) assert.ok(rows[index]!.createdAt > rows[index - 1]!.createdAt, "transport order is strictly monotonic");
  assert.equal(new Set(rows.map(row => row.deduplicationKey)).size, rows.length);
  assert.ok(rows.every(row => row.senderType === "SYSTEM" && row.senderUserId === null));
  return rows.map(row => row.systemEventType);
}
const outbound = ["ORDER_CREATED", "ORDER_CONFIRMED", "ORDER_SHIPPED"];

describe("chat events belong to actual commerce transactions", { skip: !database }, () => {
  before(() => f.setup());
  after(async () => { await f.retire(); await db.$disconnect(); });

  test("self-store commerce retains its business history without a self-conversation", async () => {
    const seller = await f.shop(), item = await f.product(seller);
    const checkout = await f.checkout(seller.owner, [{ product: item }]);
    const initial = checkout.read.storeOrders[0]!;
    const dispute = await f.open(seller.owner, seller.owner, initial);
    assert.ok(dispute.disputeId);
    assert.equal((await f.buyerOrder(seller.owner, initial.id)).isOwnStore, true);
    assert.equal((await f.sellerOrder(seller.owner, initial.id)).isOwnStore, true);
    assert.equal(await db.conversation.count({ where: { buyerId: seller.owner.id, storeId: seller.store.id } }), 0);
    assert.deepEqual(await events(initial.id), []);
    assert.equal((await f.buyerOrder(seller.owner, initial.id)).status, "DISPUTED");
  });

  test("ordinary return emits receipt before REFUNDED and replay leaves exact message history", async () => {
    const flow = await f.dispatched(), key = randomUUID();
    assert.equal((await f.buyerOrder(flow.buyer, flow.order.id)).isOwnStore, false);
    assert.equal((await f.sellerOrder(flow.seller.owner, flow.order.id)).isOwnStore, false);
    const body = { expectedVersion: flow.row.version, restockDecision: "RESTOCK", reason: "Повернення перевірено." };
    const response = await f.post(`/seller/returns/${flow.row.returnId}/receive-and-refund`, flow.seller.owner, body, key).expect(200);
    assert.deepEqual(await types(flow.order.id), [...outbound, "RETURN_APPROVED", "RETURN_SHIPPED", "RETURN_RECEIVED"]);
    const before = await events(flow.order.id);
    assert.deepEqual((await f.post(`/seller/returns/${flow.row.returnId}/receive-and-refund`, flow.seller.owner, body, key).expect(200)).body, response.body);
    assert.deepEqual(await events(flow.order.id), before);
    const conversationId = before[0]!.conversationId;
    const buyer = (await f.get(`/conversations/${conversationId}/messages`, flow.buyer).expect(200)).body.data;
    const seller = (await f.get(`/conversations/${conversationId}/messages`, flow.seller.owner).expect(200)).body.data;
    assert.deepEqual(buyer.items.map((row: { id: string }) => row.id), seller.items.map((row: { id: string }) => row.id));
    assert.equal(await db.conversation.count({ where: { buyerId: flow.buyer.id, storeId: flow.seller.store.id } }), 1);
  });

  test("compulsory return emits dispute decision and approval, then once-only shipment/receipt", async () => {
    const flow = await f.required();
    assert.deepEqual(await types(flow.order.id), [...outbound, "DISPUTE_OPENED", "DISPUTE_RESOLVED", "RETURN_APPROVED", "RETURN_SHIPPED"]);
    await f.post(`/seller/returns/${flow.row.returnId}/receive-and-refund`, flow.seller.owner,
      { expectedVersion: flow.row.version, restockDecision: "DO_NOT_RESTOCK", reason: "Отримання підтверджено." }).expect(200);
    assert.deepEqual(await types(flow.order.id), [...outbound, "DISPUTE_OPENED", "DISPUTE_RESOLVED", "RETURN_APPROVED", "RETURN_SHIPPED", "RETURN_RECEIVED"]);
  });

  test("ordinary dispute resolution produces one event despite replay", async () => {
    const flow = await f.shipped(), admin = await f.actor("ADMIN");
    const dispute = (await f.post(`/orders/${flow.order.id}/disputes`, flow.buyer,
      { expectedVersion: flow.order.version, reason: "WRONG_ITEM", description: "Перевірте комплектацію." }).expect(201)).body.data;
    const key = randomUUID(), body = { expectedVersion: dispute.version, decision: "STORE", returnRequired: false, decisionReason: "Докази перевірено." };
    await f.post(`/admin/disputes/${dispute.disputeId}/resolve`, admin, body, key).expect(200);
    const before = await events(flow.order.id);
    await f.post(`/admin/disputes/${dispute.disputeId}/resolve`, admin, body, key).expect(200);
    assert.deepEqual(await events(flow.order.id), before);
    assert.deepEqual(await types(flow.order.id), [...outbound, "DISPUTE_OPENED", "DISPUTE_RESOLVED"]);
  });

  for (const conditional of [false, true]) test(`return denial ${conditional ? "preserves prior decision without duplicate" : "emits newly resolved dispute"}`, async () => {
    const flow = conditional ? await f.required() : await f.dispatched();
    const admin = "admin" in flow ? flow.admin : await f.actor("ADMIN");
    let disputeId: string, disputeVersion: number, returnVersion = flow.row.version;
    if ("decision" in flow) { disputeId = flow.decision.disputeId!; disputeVersion = flow.decision.disputeVersion!; }
    else {
      const opened = (await f.post(`/orders/${flow.order.id}/disputes`, flow.buyer, { expectedVersion: flow.order.version,
        expectedReturnVersion: flow.row.version, reason: "OTHER", description: "Не підтверджено отримання повернення." }).expect(201)).body.data;
      disputeId = opened.disputeId; disputeVersion = opened.version; returnVersion = opened.returnRequest.version;
    }
    const before = await db.message.count({ where: { storeOrderId: flow.order.id, systemEventType: "DISPUTE_RESOLVED" } });
    await f.post(`/admin/returns/${flow.row.returnId}/deny-receipt-and-release`, admin, {
      expectedVersion: returnVersion, expectedDisputeVersion: disputeVersion, finding: "RECEIPT_NOT_PROVEN",
      reason: "Отримання не доведено.", evidenceIds: [], evidenceReviewed: true,
    }).expect(200);
    assert.equal(await db.message.count({ where: { storeOrderId: flow.order.id, systemEventType: "DISPUTE_RESOLVED" } }), before + (conditional ? 0 : 1));
    assert.equal(await db.message.count({ where: { storeOrderId: flow.order.id, systemEventType: "RETURN_RECEIVED" } }), 0);
    const c = await db.conversation.findUniqueOrThrow({ where: { buyerId_storeId: { buyerId: flow.buyer.id, storeId: flow.seller.store.id } } });
    await db.user.update({ where: { id: flow.buyer.id }, data: { status: "BLOCKED" } });
    await f.post(`/conversations/${c.id}/messages`, flow.buyer, { text: "Пізня відповідь", productId: null, storeOrderId: flow.order.id, uploadIds: [] }).expect(403);
    await f.get(`/admin/conversations/${c.id}?disputeId=${disputeId}`, admin).expect(200);
  });

  test("failed system append rolls business state back with no phantom message", async () => {
    const buyer = await f.actor(), seller = await f.shop(), item = await f.product(seller);
    const checkout = await f.checkout(buyer, [{ product: item }]);
    const order = checkout.read.storeOrders[0]!, frozen = await f.businessState(checkout.created.checkoutId), before = await events(order.id);
    assert.match(order.id, /^[0-9a-f-]{36}$/);
    // Narrow failure injection into this test's own order, using an owner-only isolated test DB.
    await db.$executeRawUnsafe(`CREATE FUNCTION chat_test_fail_event() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF NEW."storeOrderId"='${order.id}'::uuid AND NEW."systemEventType"='ORDER_CONFIRMED' THEN RAISE EXCEPTION 'chat test injected failure'; END IF;
      RETURN NEW; END $$`);
    await db.$executeRawUnsafe('CREATE TRIGGER "chat_test_fail_event" BEFORE INSERT ON "Message" FOR EACH ROW EXECUTE FUNCTION chat_test_fail_event()');
    try {
      await f.post(`/seller/orders/${order.id}/confirm`, seller.owner, { expectedVersion: order.version }).expect(500);
      assert.equal(await f.businessState(checkout.created.checkoutId), frozen);
      assert.deepEqual(await events(order.id), before);
    } finally {
      await db.$executeRawUnsafe('DROP TRIGGER "chat_test_fail_event" ON "Message"');
      await db.$executeRawUnsafe('DROP FUNCTION chat_test_fail_event()');
    }
  });
});
