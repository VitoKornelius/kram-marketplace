import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import type { AdminReportDetail, ChatConversation, ChatMessage, CreateReportInput, OwnReport, ReportReceipt } from "@marketplace/shared";
import { errorCode, resolutionFixtures, type ResolutionActor } from "./helpers/resolution-fixtures.js";

const testDatabase = process.env.DATABASE_TEST_URL;
if (testDatabase) assert.match(new URL(testDatabase).pathname, /(?:^|[_/-])test(?:ing)?(?:$|[_-])/i, "Chat reports require an isolated test database");
process.env.DATABASE_URL = testDatabase ?? "postgresql://test:test@127.0.0.1:1/chat_reports_test";
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "chat-reports-integration-only-secret-".repeat(4);
process.env.APP_ORIGIN = "http://localhost:8088";
process.env.LOG_LEVEL = "silent";
const { createApp } = await import("../src/app.js");
const { db } = await import("../src/db.js");
const { signAccess } = await import("../src/auth/crypto.js");
const validation = await import("../src/reports/validation.js");
const app = createApp({ credentialLimit: 1000, mailer: async () => {} });
const f = resolutionFixtures(db, app, signAccess, testDatabase ?? process.env.DATABASE_URL);
const bodyFor = (targetId: string): CreateReportInput => ({ targetType: "MESSAGE", targetId, reason: "SPAM", description: "Прошу перевірити це повідомлення." });
async function conversation(buyer: ResolutionActor, storeId: string) {
  return (await f.post("/conversations", buyer, { storeId }).expect(201)).body.data as ChatConversation;
}
async function message(actor: ResolutionActor, conversationId: string, text = `Приватний текст ${randomUUID()}`) {
  return (await f.post(`/conversations/${conversationId}/messages`, actor,
    { text, productId: null, storeOrderId: null, uploadIds: [] }).expect(201)).body.data as ChatMessage;
}
async function report(actor: ResolutionActor, messageId: string, key = randomUUID()) {
  return (await f.post("/reports", actor, bodyFor(messageId), key).expect(201)).body.data as ReportReceipt;
}

describe("MESSAGE report wire contract", () => {
  test("accepts the private-message reason matrix and rejects unrelated public-content reasons", () => {
    const input = bodyFor(randomUUID());
    for (const reason of ["ABUSIVE_CONTENT", "SPAM", "PERSONAL_DATA", "POLICY_VIOLATION", "OTHER"])
      assert.equal(validation.createInput.safeParse({ ...input, reason }).success, true);
    for (const reason of ["FRAUD", "PROHIBITED_ITEM", "WRONG_CATEGORY", "MISLEADING_DESCRIPTION", "IRRELEVANT_CONTENT"])
      assert.equal(validation.createInput.safeParse({ ...input, reason }).success, false);
    assert.equal(validation.adminInput.safeParse({ targetType: "MESSAGE", targetId: input.targetId, reason: "SPAM" }).success, true);
    assert.equal(validation.createInput.safeParse({ ...input, conversationId: randomUUID() }).success, false);
  });
});

describe("MESSAGE report private eligibility, context and immutable resolution", { skip: !testDatabase }, () => {
  before(() => f.setup());
  after(async () => { await f.retire(); await db.$disconnect(); });

  test("dashboard counts message reports in both open and under-review queues", async () => {
    const seller = await f.shop(), buyer = await f.actor(), admin = await f.actor("ADMIN");
    const chat = await conversation(buyer, seller.store.id), target = await message(seller.owner, chat.id);
    const counts = async () => {
      const dashboard = (await f.get("/admin/dashboard", admin).expect(200)).body.data;
      return Object.fromEntries(dashboard.actions.map((row: { key: string; count: number }) => [row.key, row.count]));
    };
    const before = await counts(), opened = await report(buyer, target.id), open = await counts();
    assert.equal(open.OPEN_REPORTS, before.OPEN_REPORTS + 1);
    assert.equal(open.UNDER_REVIEW_REPORTS, before.UNDER_REVIEW_REPORTS);
    await f.post(`/admin/reports/${opened.id}/take`, admin, { expectedVersion: 0, reason: "Перевіряємо повідомлення." }).expect(200);
    const taken = await counts();
    assert.equal(taken.OPEN_REPORTS, before.OPEN_REPORTS);
    assert.equal(taken.UNDER_REVIEW_REPORTS, before.UNDER_REVIEW_REPORTS + 1);
  });

  test("only the opposite participant can report; admin role, own messages, another chat and system messages grant no eligibility", async () => {
    const seller = await f.shop(), buyer = await f.actor(), otherBuyer = await f.actor(), outsider = await f.actor(), admin = await f.actor("ADMIN");
    const chat = await conversation(buyer, seller.store.id), otherChat = await conversation(otherBuyer, seller.store.id);
    const sentByBuyer = await message(buyer, chat.id), sentByStore = await message(seller.owner, chat.id);
    const otherMessage = await message(otherBuyer, otherChat.id);
    for (const [actor, id] of [[buyer, sentByBuyer.id], [seller.owner, sentByStore.id], [outsider, sentByBuyer.id],
      [admin, sentByBuyer.id], [buyer, otherMessage.id], [otherBuyer, sentByStore.id], [buyer, randomUUID()]] as const)
      errorCode(await f.post("/reports", actor, bodyFor(id)).expect(404), "RESOURCE_NOT_FOUND");
    const buyerReport = await report(buyer, sentByStore.id), sellerReport = await report(seller.owner, sentByBuyer.id);
    const buyerOwn = (await f.get(`/reports/${buyerReport.id}`, buyer).expect(200)).body.data as OwnReport;
    const sellerOwn = (await f.get(`/reports/${sellerReport.id}`, seller.owner).expect(200)).body.data as OwnReport;
    assert.equal(buyerOwn.target.url, `/messages/${chat.id}`);
    assert.equal(sellerOwn.target.url, `/seller/messages/${chat.id}`);
    await f.get(`/reports/${buyerReport.id}`, outsider).expect(404);
    await f.get(`/reports/${buyerReport.id}`, seller.owner).expect(404);
    const item = await f.product(seller);
    await f.checkout(buyer, [{ product: item }], false);
    const system = await db.message.findFirstOrThrow({ where: { conversationId: chat.id, type: "SYSTEM_EVENT" } });
    await f.post("/reports", buyer, bodyFor(system.id)).expect(404);
    await f.post("/reports", seller.owner, bodyFor(system.id)).expect(404);
  });

  test("store blocking retains private visibility, but a blocked reporter cannot create a new case", async () => {
    const seller = await f.shop(), buyer = await f.actor(), admin = await f.actor("ADMIN"), chat = await conversation(buyer, seller.store.id);
    const first = await message(seller.owner, chat.id), second = await message(seller.owner, chat.id);
    const incoming = await message(buyer, chat.id);
    await db.store.update({ where: { id: seller.store.id }, data: { status: "BLOCKED" } });
    const opened = await report(buyer, first.id);
    await report(seller.owner, incoming.id);
    await db.user.update({ where: { id: buyer.id }, data: { status: "BLOCKED", blockedAt: new Date(), blockedReason: "Fixture moderation" } });
    errorCode(await f.post("/reports", buyer, bodyFor(second.id)).expect(403), "ACCOUNT_BLOCKED");
    const own = (await f.get(`/reports/${opened.id}`, buyer).expect(200)).body.data as OwnReport;
    assert.equal(own.target.available, true); assert.equal(own.target.url, `/messages/${chat.id}`);
    const detail = (await f.get(`/admin/reports/${opened.id}`, admin).expect(200)).body.data as AdminReportDetail;
    assert.equal(detail.target.available, true); assert.ok(detail.actions.includes("RESOLVE"));
    assert.deepEqual(detail.targetState, { status: "USER_CONTENT", version: 0 });
  });

  test("admin report links bind the actual case to one conversation, and generic summaries exclude message text", async () => {
    const seller = await f.shop(), buyer = await f.actor(), secondBuyer = await f.actor(), admin = await f.actor("ADMIN");
    const firstChat = await conversation(buyer, seller.store.id), secondChat = await conversation(secondBuyer, seller.store.id);
    const firstMessage = await message(seller.owner, firstChat.id), secondMessage = await message(seller.owner, secondChat.id);
    const first = await report(buyer, firstMessage.id), second = await report(secondBuyer, secondMessage.id);
    const detail = (await f.get(`/admin/reports/${first.id}`, admin).expect(200)).body.data as AdminReportDetail;
    assert.equal(detail.target.url, `/admin/conversations/${firstChat.id}?reportId=${first.id}`);
    assert.equal(JSON.stringify(detail).includes(firstMessage.text!), false);
    const listed = await f.get(`/admin/reports?targetType=MESSAGE&targetId=${firstMessage.id}`, admin).expect(200);
    assert.equal(JSON.stringify(listed.body).includes(firstMessage.text!), false);
    assert.equal(listed.body.data.items[0].target.url, detail.target.url);
    const context = await f.get(`/admin/conversations/${firstChat.id}/messages?reportId=${first.id}`, admin).expect(200);
    assert.ok(context.body.data.items.some((item: { id: string }) => item.id === firstMessage.id));
    await f.get(`/admin/conversations/${firstChat.id}/messages?reportId=${second.id}`, admin).expect(404);
    await f.get(`/admin/conversations/${secondChat.id}?reportId=${first.id}`, admin).expect(404);
    await f.get(`/admin/conversations/${firstChat.id}/messages?reportId=${first.id}`, buyer).expect(404);
  });

  test("resolution records the violation once without changing message, attachments, users or store; stale target version is atomic", async () => {
    const seller = await f.shop(), buyer = await f.actor(), admin = await f.actor("ADMIN"), chat = await conversation(buyer, seller.store.id);
    const target = await message(seller.owner, chat.id), createKey = randomUUID(), opened = await report(buyer, target.id, createKey);
    assert.deepEqual(await report(buyer, target.id, createKey), opened);
    errorCode(await f.post("/reports", buyer, bodyFor(target.id)).expect(409), "REPORT_ALREADY_OPEN");
    errorCode(await f.post("/reports", buyer, { ...bodyFor(target.id), description: "Інший зміст" }, createKey).expect(409), "IDEMPOTENCY_CONFLICT");
    const beforeMessage = await db.message.findUniqueOrThrow({ where: { id: target.id }, include: { attachments: true } });
    const action = { expectedVersion: 0, expectedTargetVersion: 0, reason: "Повідомлення порушує правила спілкування." };
    errorCode(await f.post(`/admin/reports/${opened.id}/resolve`, admin, { ...action, expectedTargetVersion: 1 }).expect(409), "VERSION_CONFLICT");
    assert.equal(await db.adminAuditLog.count({ where: { entityType: "MESSAGE", entityId: target.id } }), 0);
    assert.equal((await db.moderationReport.findUniqueOrThrow({ where: { id: opened.id } })).status, "OPEN");
    const key = randomUUID(), resolved = await f.post(`/admin/reports/${opened.id}/resolve`, admin, action, key).expect(200);
    assert.equal(resolved.body.data.resolutionAction, "MESSAGE_VIOLATION_RECORDED"); assert.equal(resolved.body.data.targetVersion, 0);
    assert.deepEqual((await f.post(`/admin/reports/${opened.id}/resolve`, admin, action, key).expect(200)).body, resolved.body);
    assert.deepEqual(await db.message.findUniqueOrThrow({ where: { id: target.id }, include: { attachments: true } }), beforeMessage);
    assert.equal((await db.store.findUniqueOrThrow({ where: { id: seller.store.id } })).status, "ACTIVE");
    for (const actor of [buyer, seller.owner]) assert.equal((await db.user.findUniqueOrThrow({ where: { id: actor.id } })).status, "ACTIVE");
    assert.equal(await db.adminAuditLog.count({ where: { entityType: "MESSAGE", entityId: target.id, action: "MESSAGE_VIOLATION_RECORDED" } }), 1);
    assert.equal(await db.adminAuditLog.count({ where: { entityType: "MODERATION_REPORT", entityId: opened.id, action: "REPORT_RESOLVED" } }), 1);
    assert.equal(await db.notification.count({ where: { entityId: opened.id, type: "REPORT_RESOLVED" } }), 1);
    const detail = (await f.get(`/admin/reports/${opened.id}`, admin).expect(200)).body.data as AdminReportDetail;
    assert.equal(detail.moderationHistory[0]?.action, "MESSAGE_VIOLATION_RECORDED"); assert.deepEqual(detail.actions, []);
  });
});
