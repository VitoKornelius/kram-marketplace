import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { before, after, describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { resolve } from "node:path";
import request from "supertest";
import sharp from "sharp";
import type { ChatMessage, ChatMessagePage, ChatSystemEvent } from "@marketplace/shared";
import { resolutionFixtures, type ResolutionActor } from "./helpers/resolution-fixtures.js";

const testDatabase = process.env.DATABASE_TEST_URL;
if (testDatabase) assert.match(new URL(testDatabase).pathname, /(?:^|[_/-])test(?:ing)?(?:$|[_-])/i, "Chat requires an isolated test database");
process.env.DATABASE_URL = testDatabase ?? "postgresql://test:test@127.0.0.1:1/chat_test";
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "chat-integration-only-secret-".repeat(4);
process.env.APP_ORIGIN = "http://localhost:8088";
process.env.LOG_LEVEL = "silent";
process.env.UPLOAD_DIR = resolve(".local", `chat-test-images-${randomUUID()}`);
const { createApp } = await import("../src/app.js");
const { db } = await import("../src/db.js");
const { signAccess } = await import("../src/auth/crypto.js");
const validation = await import("../src/chat/validation.js");
const { appendSystemMessage, lockConversation, imageMaxBytes } = await import("../src/chat/service.js");
const app = createApp({ credentialLimit: 1000, mailer: async () => {} });
const f = resolutionFixtures(db, app, signAccess, testDatabase ?? process.env.DATABASE_URL);
const body = (text: string | null = "Повідомлення", uploadIds: string[] = [], storeOrderId: string | null = null, productId: string | null = null) => ({ text, productId, storeOrderId, uploadIds });
async function conversation() {
  const buyer = await f.actor(), seller = await f.shop();
  const c = (await f.post("/conversations", buyer, { storeId: seller.store.id }).expect(201)).body.data;
  return { buyer, seller, id: c.id as string };
}
function send(as: ResolutionActor, id: string, value = body(), key = randomUUID()) { return f.post(`/conversations/${id}/messages`, as, value, key); }
function read(as: ResolutionActor, id: string, lastReadMessageId: string) { return request(app).put(`/api/v1/conversations/${id}/read`).set("Authorization", as.bearer).set("Origin", process.env.APP_ORIGIN!).send({ lastReadMessageId }); }
function upload(as: ResolutionActor, id: string, bytes: Buffer, key = randomUUID(), mime = "image/png") {
  return request(app).post(`/api/v1/conversations/${id}/uploads`).set("Authorization", as.bearer).set("Origin", process.env.APP_ORIGIN!).set("Idempotency-Key", key).set("Content-Type", mime).send(bytes);
}

test("strict chat grammar validates text/images, UUIDs, exact queries and admin context", () => {
  const id = randomUUID(); assert.equal(validation.sendInput.parse(body("  текст  ")).text, "текст");
  for (const value of [body(" "), body(null), body("x", Array.from({ length: 6 }, () => randomUUID())), body("x", [id, id]), { ...body(), senderUserId: id }, body("a\0b")]) assert.throws(() => validation.sendInput.parse(value));
  for (const q of ["?scope=BUYER&scope=STORE", "?__proto__=x"]) assert.throws(() => validation.query(q));
  for (const page of ["0", "01", "1e1", " 1", "0x10", "100001"]) assert.throws(() => validation.listInput.parse({ scope: "BUYER", page }));
  assert.throws(() => validation.adminInput.parse({})); assert.throws(() => validation.adminInput.parse({ reportId: id, disputeId: id }));
  assert.throws(() => validation.pageInput.parse({ before: "x", after: "y" }));
});
test("image cap defaults only on missing value and rejects malformed configuration", async () => {
  const tx = (value: unknown, absent = false) => ({ platformSetting: { findUnique: async () => absent ? null : { value } } }) as unknown as Parameters<typeof imageMaxBytes>[0];
  assert.equal(await imageMaxBytes(tx(undefined, true)), 5242880); assert.equal(await imageMaxBytes(tx(1024)), 1024);
  for (const value of [null, "5242880", 1023, 5242881, 2048.5, {}, []]) await assert.rejects(imageMaxBytes(tx(value)), { status: 503 });
});

describe("chat DB and HTTP isolation, ordering and immutable history", { skip: !testDatabase, concurrency: false }, () => {
  before(() => f.setup());
  after(async () => { await f.retire(); await db.$disconnect(); });
  test("simultaneous creation is unique; participants read; strangers/admin have no implicit access", async () => {
    const buyer = await f.actor(), seller = await f.shop(), outsider = await f.actor(), admin = await f.actor("ADMIN");
    const replies = await Promise.all([1, 2].map(() => f.post("/conversations", buyer, { storeId: seller.store.id })));
    assert.deepEqual(replies.map(r => r.status).sort(), [200, 201]); const id = replies[0]!.body.data.id;
    assert.equal(replies[1]!.body.data.id, id);
    await f.get(`/conversations/${id}`, seller.owner).expect(200);
    for (const actor of [outsider, admin]) { await f.get(`/conversations/${id}`, actor).expect(404); await send(actor, id).expect(404); }
    await f.post("/conversations", seller.owner, { storeId: seller.store.id }).expect(404);
    await f.post("/conversations", seller.owner, { buyerId: buyer.id, storeId: seller.store.id }).expect(400);
    await request(app).get("/api/v1/conversations?scope=BUYER").expect("Cache-Control", "no-store").expect(401);
    await request(app).post(`/api/v1/conversations/${id}/messages`).set("Authorization", buyer.bearer).send(body()).expect("Cache-Control", "no-store").expect(403);
    await f.get(`/conversations/${id}?extra=x`, buyer).expect(400);
    await f.get("/conversations?scope=BUYER&scope=STORE", buyer).expect(400);
  });
  test("durable dedup survives helper-cache removal and changed payload conflicts; no user IDs leak", async () => {
    const c = await conversation(), key = randomUUID();
    const replies = await Promise.all([1, 2].map(() => send(c.buyer, c.id, body("same"), key)));
    assert.deepEqual(replies.map(r => r.status), [201, 201]); assert.equal(replies[0]!.body.data.id, replies[1]!.body.data.id);
    await db.idempotencyRecord.deleteMany({ where: { actorUserId: c.buyer.id, key } });
    const replay = await send(c.buyer, c.id, body("same"), key).expect(201);
    assert.deepEqual(replay.body, replies[0]!.body);
    await send(c.buyer, c.id, body("changed"), key).expect(409);
    assert.equal(await db.message.count({ where: { conversationId: c.id } }), 1);
    for (const privateField of ["senderUserId", "deduplicationKey", "metadata", "passwordHash", "email", "phone"]) assert.equal(privateField in replay.body.data, false);
    await db.user.update({ where: { id: c.buyer.id }, data: { status: "BLOCKED" } });
    await send(c.buyer, c.id, body("same"), key).expect(201); await send(c.buyer, c.id).expect(403);
  });
  test("pagination has exact stable tuples and read advances only to explicit delivered messages", async () => {
    const c = await conversation(), sent: ChatMessage[] = [];
    for (let n = 0; n < 7; n++) sent.push((await send(c.seller.owner, c.id, body(`m${n}`)).expect(201)).body.data);
    for (let n = 1; n < sent.length; n++) assert.ok(Date.parse(sent[n]!.createdAt) > Date.parse(sent[n - 1]!.createdAt));
    const tail: ChatMessagePage = (await f.get(`/conversations/${c.id}/messages?limit=3`, c.buyer).expect(200)).body.data;
    assert.deepEqual(tail.items.map(m => m.id), sent.slice(-3).map(m => m.id)); assert.equal(tail.nextAfter, null);
    const older: ChatMessagePage = (await f.get(`/conversations/${c.id}/messages?limit=3&before=${tail.nextBefore}`, c.buyer).expect(200)).body.data;
    assert.deepEqual(older.items.map(m => m.id), sent.slice(1, 4).map(m => m.id));
    assert.equal((await f.get(`/conversations/${c.id}`, c.buyer).expect(200)).body.data.unreadCount, 7);
    assert.equal((await read(c.buyer, c.id, older.items.at(-1)!.id).expect(200)).body.data.unreadCount, 3);
    const results = await Promise.all([sent[0]!.id, sent.at(-1)!.id].map(id => read(c.buyer, c.id, id)));
    assert.ok(results.every(r => r.status === 200)); assert.equal((await f.get(`/conversations/${c.id}`, c.buyer).expect(200)).body.data.unreadCount, 0);
    const peer = (await f.get(`/conversations/${c.id}`, c.seller.owner).expect(200)).body.data;
    assert.equal(peer.peerLastReadMessageId, sent.at(-1)!.id); assert.equal(peer.peerLastReadCreatedAt, sent.at(-1)!.createdAt);
    const after: ChatMessagePage = (await f.get(`/conversations/${c.id}/messages?limit=2&after=${sent[1]!.cursor}`, c.buyer).expect(200)).body.data;
    assert.deepEqual(after.items.map(m => m.id), sent.slice(2, 4).map(m => m.id)); assert.ok(after.nextAfter);
    const empty: ChatMessagePage = (await f.get(`/conversations/${c.id}/messages?after=${sent.at(-1)!.cursor}`, c.buyer).expect(200)).body.data;
    assert.equal(empty.latestCursor, null); assert.deepEqual(empty.items, []);
    const other = await conversation(); await f.get(`/conversations/${other.id}/messages?after=${sent[0]!.cursor}`, other.buyer).expect(400);
    await read(other.buyer, other.id, sent[0]!.id).expect(404);
  });
  test("conversation lock serializes delayed commits so polling never skips a late message", async () => {
    const c = await conversation(); let release!: () => void, locked!: () => void;
    const gate = new Promise<void>(r => { release = r; }), ready = new Promise<void>(r => { locked = r; });
    const slow = db.$transaction(async tx => {
      await lockConversation(tx, c.id); locked(); await gate;
      return tx.message.create({ data: { conversationId: c.id, senderType: "BUYER", senderUserId: c.buyer.id, type: "USER_CONTENT", text: "slow", createdAt: new Date(0) } });
    });
    await ready;
    const later = send(c.seller.owner, c.id, body("later")).then(r => r);
    await delay(30); release();
    const [first, response] = await Promise.all([slow, later]); assert.equal(response.status, 201);
    assert.ok(Date.parse(response.body.data.createdAt) > first.createdAt.getTime());
    const page = (await f.get(`/conversations/${c.id}/messages`, c.buyer).expect(200)).body.data;
    assert.deepEqual(page.items.map((m: ChatMessage) => m.text), ["slow", "later"]);
  });
  test("private images require owner/conversation scope, exact replay and single attachment", async () => {
    const c = await conversation(), other = await conversation(), bytes = await sharp({ create: { width: 20, height: 12, channels: 3, background: "red" } }).png().toBuffer(), key = randomUUID();
    const staged = (await upload(c.buyer, c.id, bytes, key).expect(201)).body.data;
    assert.deepEqual((await upload(c.buyer, c.id, bytes, key).expect(201)).body.data, staged);
    const different = await sharp({ create: { width: 21, height: 12, channels: 3, background: "blue" } }).png().toBuffer();
    await upload(c.buyer, c.id, different, key).expect(409);
    await upload(c.buyer, c.id, bytes, randomUUID(), "image/jpeg").expect(400);
    await upload(c.buyer, c.id, bytes, randomUUID(), "text/html").expect(415);
    await f.get(staged.previewPath, c.buyer).expect("Cache-Control", "no-store").expect("Content-Type", /image\/webp/).expect(200);
    await f.get(staged.previewPath, c.seller.owner).expect(404);
    await send(c.seller.owner, c.id, body(null, [staged.uploadId])).expect(409);
    await send(other.buyer, other.id, body(null, [staged.uploadId])).expect(409);
    const message = (await send(c.buyer, c.id, body(null, [staged.uploadId])).expect(201)).body.data;
    assert.equal(message.attachments[0].uploadId, staged.uploadId); assert.equal(message.attachments[0].position, 0);
    await f.get(staged.previewPath, c.seller.owner).expect(200); await send(c.buyer, c.id, body(null, [staged.uploadId])).expect(409);
    await f.get(staged.previewPath, other.buyer).expect(404);
    await assert.rejects(db.messageAttachment.update({ where: { id: message.attachments[0].id }, data: { position: 1 } }));
    await assert.rejects(db.chatUpload.update({ where: { id: staged.uploadId }, data: { deletedAt: new Date() } }));
    const fresh = (await upload(c.buyer, c.id, bytes).expect(201)).body.data;
    const freshRow = await db.chatUpload.findUniqueOrThrow({ where: { id: fresh.uploadId } });
    await assert.rejects(db.messageAttachment.create({ data: { messageId: message.id, uploadId: fresh.uploadId, position: 1, url: fresh.previewPath, storageKey: freshRow.storageKey, mimeType: freshRow.mimeType, sizeBytes: freshRow.sizeBytes } }));
    await db.user.update({ where: { id: c.buyer.id }, data: { status: "BLOCKED" } });
    assert.deepEqual((await upload(c.buyer, c.id, bytes, key).expect(201)).body.data, staged);
  });
  test("five images attach atomically; six reject and leave every upload staged", async () => {
    const c = await conversation(), bytes = await sharp({ create: { width: 4, height: 4, channels: 3, background: "red" } }).png().toBuffer(), ids: string[] = [];
    for (let i = 0; i < 6; i++) ids.push((await upload(c.buyer, c.id, bytes).expect(201)).body.data.uploadId);
    await send(c.buyer, c.id, body(null, ids)).expect(400);
    assert.equal(await db.chatUpload.count({ where: { id: { in: ids }, attachment: null } }), 6);
    const row = (await send(c.buyer, c.id, body(null, ids.slice(0, 5))).expect(201)).body.data;
    assert.deepEqual(row.attachments.map((a: { position: number }) => a.position), [0, 1, 2, 3, 4]);
    assert.equal(await db.chatUpload.count({ where: { id: { in: ids }, attachment: null } }), 1);
  });
  test("contextual admin reads audit the exact report and never see staging; foreign context is 404", async () => {
    const c = await conversation(), admin = await f.actor("ADMIN"), outsider = await f.actor(), other = await conversation();
    const message = (await send(c.buyer, c.id).expect(201)).body.data;
    const reportId = randomUUID(); await db.moderationReport.create({ data: { id: reportId, publicNumber: `R-${reportId}`, reporterUserId: c.seller.owner.id, targetType: "MESSAGE", messageId: message.id, reason: "SPAM", description: "Контекст перевірки" } });
    const path = `/admin/conversations/${c.id}?reportId=${reportId}`;
    await f.get(path, admin).expect(200); await f.get(`/admin/conversations/${c.id}/messages?reportId=${reportId}`, admin).expect(200);
    assert.equal(await db.adminAuditLog.count({ where: { adminId: admin.id, action: "CHAT_CONTEXT_READ", entityId: c.id } }), 2);
    await f.get(path, outsider).expect(404); await f.get(`/admin/conversations/${other.id}?reportId=${reportId}`, admin).expect(404);
    await f.get(`/admin/conversations/${c.id}`, admin).expect(400);
    const bytes = await sharp({ create: { width: 4, height: 4, channels: 3, background: "red" } }).png().toBuffer();
    const u = (await upload(c.buyer, c.id, bytes).expect(201)).body.data;
    await f.get(`/admin${u.previewPath}?reportId=${reportId}`, admin).expect(404);
    assert.equal(await db.conversationReadState.count({ where: { conversationId: c.id } }), 0);
  });
  test("blocked exception requires explicit paid order; pending and completed do not qualify", async () => {
    const buyer = await f.actor(), seller = await f.shop(), item = await f.product(seller), checkout = await f.checkout(buyer, [{ product: item }], false), order = checkout.read.storeOrders[0]!;
    const c = (await f.post("/conversations", buyer, { storeId: seller.store.id }).expect(200)).body.data;
    await db.user.update({ where: { id: buyer.id }, data: { status: "BLOCKED" } });
    await f.get(`/conversations/${c.id}`, buyer).expect(200); await send(buyer, c.id, body("pending", [], order.id)).expect(403);
    await db.user.update({ where: { id: buyer.id }, data: { status: "ACTIVE" } });
    await f.post(`/payments/${checkout.created.paymentId}/confirm-demo`, buyer, { outcome: "SUCCESS" }).expect(200);
    await db.user.update({ where: { id: buyer.id }, data: { status: "BLOCKED" } });
    await send(buyer, c.id).expect(403); await send(buyer, c.id, body("paid", [], order.id)).expect(201);
    const state = await f.buyerOrder(buyer, order.id), version = await f.advance(seller.owner, order.id, state.version, "SHIPPED");
    await f.post(`/orders/${order.id}/confirm-receipt`, buyer, { expectedVersion: version, acknowledged: true }).expect(200);
    await send(buyer, c.id, body("completed", [], order.id)).expect(403);
  });
  test("live public product cards hide private details and SQL protects sender, contexts and history", async () => {
    const c = await conversation(), item = await f.product(c.seller), foreign = await f.shop(), foreignItem = await f.product(foreign);
    const message = (await send(c.buyer, c.id, body("товар", [], null, item.id)).expect(201)).body.data;
    assert.equal(message.product.available, true);
    await send(c.buyer, c.id, body("чужий", [], null, foreignItem.id)).expect(404);
    await db.product.update({ where: { id: item.id }, data: { publicationStatus: "ARCHIVED" } });
    const page = (await f.get(`/conversations/${c.id}/messages`, c.buyer).expect(200)).body.data;
    assert.deepEqual(page.items[0].product, { id: item.id, available: false, name: null, priceMinor: null, imageUrl: null, href: null });
    await assert.rejects(db.message.update({ where: { id: message.id }, data: { text: "changed" } }));
    await assert.rejects(db.message.delete({ where: { id: message.id } }));
    await assert.rejects(db.message.create({ data: { conversationId: c.id, type: "USER_CONTENT", senderType: "STORE", senderUserId: c.buyer.id, text: "spoof" } }));
    await assert.rejects(db.message.create({ data: { conversationId: c.id, type: "USER_CONTENT", senderType: "BUYER", senderUserId: c.buyer.id, text: "scope", productId: foreignItem.id } }));
    await assert.rejects(db.conversation.update({ where: { id: c.id }, data: { buyerId: foreign.owner.id } }));
  });
  test("all eight system append types are transactional, deduplicated and ordered by transport time", async () => {
    const buyer = await f.actor(), seller = await f.shop(), item = await f.product(seller), checkout = await f.checkout(buyer, [{ product: item }]), order = checkout.read.storeOrders[0]!;
    const types: ChatSystemEvent[] = ["ORDER_CREATED", "ORDER_CONFIRMED", "ORDER_SHIPPED", "DISPUTE_OPENED", "DISPUTE_RESOLVED", "RETURN_APPROVED", "RETURN_SHIPPED", "RETURN_RECEIVED"];
    const ids: string[] = [];
    for (const type of types) {
      const input = { storeOrderId: order.id, type, entityId: randomUUID(), eventVersionOrId: 3, occurredAt: new Date(0) };
      const first = await db.$transaction(tx => appendSystemMessage(tx, input));
      const replay = await db.$transaction(tx => appendSystemMessage(tx, input)); assert.equal(first.id, replay.id); ids.push(first.id);
      assert.ok(first.createdAt.getTime() > 1000000);
      const rolledBackId = randomUUID();
      await assert.rejects(db.$transaction(async tx => { await appendSystemMessage(tx, { ...input, entityId: rolledBackId }); throw Error("rollback"); }));
      assert.equal(await db.message.count({ where: { deduplicationKey: `${type}:${rolledBackId}:3` } }), 0);
    }
    const rows = await db.message.findMany({ where: { id: { in: ids } }, orderBy: { createdAt: "asc" } });
    assert.deepEqual(rows.map(r => r.systemEventType), types);
    for (let n = 1; n < rows.length; n++) assert.ok(rows[n]!.createdAt > rows[n - 1]!.createdAt);
  });
});
