import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { after, before, describe, test } from "node:test";
import { Client } from "pg";
import request, { type Response } from "supertest";
import sharp from "sharp";
import type { ChatMessage, ChatMessagePage, ChatUpload } from "@marketplace/shared";
import { errorCode, resolutionFixtures, type ResolutionActor } from "./helpers/resolution-fixtures.js";

const testDatabase = process.env.DATABASE_TEST_URL;
if (testDatabase) assert.match(new URL(testDatabase).pathname, /(?:^|[_/-])test(?:ing)?(?:$|[_-])/i, "Adversarial chat tests require an isolated test database");
process.env.DATABASE_URL = testDatabase ?? "postgresql://test:test@127.0.0.1:1/chat_adversarial_test";
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "chat-adversarial-integration-secret-".repeat(4);
process.env.APP_ORIGIN = "http://localhost:8088";
process.env.LOG_LEVEL = "silent";
process.env.UPLOAD_DIR = resolve(".local", `chat-adversarial-images-${randomUUID()}`);
const { createApp } = await import("../src/app.js");
const { db } = await import("../src/db.js");
const { signAccess } = await import("../src/auth/crypto.js");
const { Prisma } = await import("../src/generated/prisma/client.js");
const app = createApp({ credentialLimit: 1000, mailer: async () => {} });
const f = resolutionFixtures(db, app, signAccess, testDatabase ?? process.env.DATABASE_URL);
const body = (text: string | null = "Повідомлення", uploadIds: string[] = [], storeOrderId: string | null = null, productId: string | null = null) => ({ text, uploadIds, storeOrderId, productId });
async function conversation() {
  const buyer = await f.actor(), seller = await f.shop();
  const response = await f.post("/conversations", buyer, { storeId: seller.store.id }).expect(201);
  return { buyer, seller, id: response.body.data.id as string };
}
const send = (actor: ResolutionActor, id: string, value = body(), key = randomUUID()) => f.post(`/conversations/${id}/messages`, actor, value, key);
const read = (actor: ResolutionActor, id: string, lastReadMessageId: string) => request(app).put(`/api/v1/conversations/${id}/read`)
  .set("Authorization", actor.bearer).set("Origin", process.env.APP_ORIGIN!).send({ lastReadMessageId });
const upload = (actor: ResolutionActor, id: string, bytes: Buffer, key = randomUUID(), mime = "image/png") => request(app)
  .post(`/api/v1/conversations/${id}/uploads`).set("Authorization", actor.bearer).set("Origin", process.env.APP_ORIGIN!)
  .set("Idempotency-Key", key).set("Content-Type", mime).send(bytes);
const tinyImage = () => sharp({ create: { width: 8, height: 8, channels: 3, background: "red" } }).png().toBuffer();
async function noisyImage() {
  // Deterministic incompressible pixels keep both source and normalized output above 1 KiB.
  const bytes = Buffer.alloc(64 * 64 * 3); let state = 123456789;
  for (let i = 0; i < bytes.length; i++) { state ^= state << 13; state ^= state >>> 17; state ^= state << 5; bytes[i] = state & 255; }
  return sharp(bytes, { raw: { width: 64, height: 64, channels: 3 } }).png().toBuffer();
}
async function withImageLimit(value: number, run: () => Promise<void>) {
  const prior = await db.platformSetting.findUnique({ where: { key: "chatImageMaxBytes" } }), admin = await f.actor("ADMIN");
  await db.platformSetting.upsert({ where: { key: "chatImageMaxBytes" },
    create: { key: "chatImageMaxBytes", value, updatedByAdminId: admin.id }, update: { value, version: { increment: 1 }, updatedByAdminId: admin.id } });
  try { await run(); }
  finally {
    if (prior) await db.platformSetting.update({ where: { id: prior.id }, data: { value: prior.value === null ? Prisma.JsonNull : prior.value,
      version: { increment: 1 }, updatedByAdminId: prior.updatedByAdminId } });
    else await db.platformSetting.delete({ where: { key: "chatImageMaxBytes" } });
  }
}
async function messageCase(message: ChatMessage, reporter: ResolutionActor) {
  const id = randomUUID();
  await db.moderationReport.create({ data: { id, publicNumber: `R-${id}`, reporterUserId: reporter.id,
    targetType: "MESSAGE", messageId: message.id, reason: "SPAM", description: "Службовий контекст тесту доступу." } });
  return id;
}
async function waitForBlocked(blocker: number) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const [row] = await db.$queryRaw<{ blocked: boolean }[]>`SELECT EXISTS (
      SELECT 1 FROM pg_stat_activity a WHERE ${blocker}::int = ANY(pg_blocking_pids(a.pid))) AS blocked`;
    if (row?.blocked) return;
    await delay(20);
  }
  assert.fail("The request did not reach the expected database lock within 2 seconds");
}

describe("independent adversarial chat cases", { skip: !testDatabase, concurrency: false }, () => {
  before(() => f.setup());
  after(async () => { await f.retire(); await db.$disconnect(); });

  test("lost-response replay survives real paid-obligation closure, while new writes and revoked-session replay fail", async () => {
    const buyer = await f.actor(), seller = await f.shop(), item = await f.product(seller);
    const checkout = await f.checkout(buyer, [{ product: item }]), order = checkout.read.storeOrders[0]!;
    const chat = (await f.post("/conversations", buyer, { storeId: seller.store.id }).expect(200)).body.data;
    await db.user.update({ where: { id: buyer.id }, data: { status: "BLOCKED" } });
    const bytes = await tinyImage(), uploadKey = randomUUID(), messageKey = randomUUID();
    const staged = (await upload(buyer, chat.id, bytes, uploadKey).expect(201)).body.data as ChatUpload;
    const intent = body("Уточнення доставки", [staged.uploadId], order.id);
    const accepted = (await send(buyer, chat.id, intent, messageKey).expect(201)).body.data as ChatMessage;
    const version = await f.advance(seller.owner, order.id, order.version, "SHIPPED");
    await f.post(`/orders/${order.id}/confirm-receipt`, buyer, { expectedVersion: version, acknowledged: true }).expect(200);
    assert.equal((await f.get(`/conversations/${chat.id}`, buyer).expect(200)).body.data.canSend, false);
    const replay = (await send(buyer, chat.id, intent, messageKey).expect(201)).body.data as ChatMessage;
    assert.equal(replay.id, accepted.id); assert.equal(replay.attachments[0]?.id, accepted.attachments[0]?.id);
    assert.deepEqual((await upload(buyer, chat.id, bytes, uploadKey).expect(201)).body.data, staged);
    await send(buyer, chat.id, body("Нова дія", [], order.id)).expect(403);
    await upload(buyer, chat.id, bytes).expect(403);
    assert.equal(await db.message.count({ where: { conversationId: chat.id, type: "USER_CONTENT" } }), 1);
    await db.authSession.update({ where: { id: buyer.sessionId }, data: { revokedAt: new Date() } });
    await send(buyer, chat.id, intent, messageKey).expect(401);
    await upload(buyer, chat.id, bytes, uploadKey).expect(401);
  });

  test("a lower cap permits durable upload and attached-message replay but prevents a new oversized attachment", async () => {
    const c = await conversation(), bytes = await noisyImage(), key = randomUUID();
    assert.ok(bytes.length > 1024);
    const staged = (await upload(c.buyer, c.id, bytes, key).expect(201)).body.data as ChatUpload;
    assert.ok(staged.byteSize > 1024);
    const second = (await upload(c.buyer, c.id, bytes).expect(201)).body.data as ChatUpload;
    const sendKey = randomUUID(), intent = body(null, [second.uploadId]);
    const accepted = (await send(c.buyer, c.id, intent, sendKey).expect(201)).body.data as ChatMessage;
    await withImageLimit(1024, async () => {
      assert.deepEqual((await upload(c.buyer, c.id, bytes, key).expect(201)).body.data, staged);
      assert.equal((await send(c.buyer, c.id, intent, sendKey).expect(201)).body.data.id, accepted.id);
      errorCode(await send(c.buyer, c.id, body(null, [staged.uploadId])).expect(409), "UPLOAD_NOT_AVAILABLE");
      await upload(c.buyer, c.id, bytes).expect(413);
      assert.equal(await db.messageAttachment.count({ where: { uploadId: staged.uploadId } }), 0);
    });
  });

  test("raw-byte limits include stripped metadata and durable identity binds original bytes and MIME", async () => {
    const c = await conversation();
    const bytes = await sharp({ create: { width: 8, height: 8, channels: 3, background: "red" } })
      .withMetadata({ exif: { IFD0: { Copyright: "metadata-".repeat(1000) } } }).png().toBuffer();
    assert.ok(bytes.length > 1024);
    await withImageLimit(1024, async () => { await upload(c.buyer, c.id, bytes).expect(413); });
    const key = randomUUID(), staged = (await upload(c.buyer, c.id, bytes, key).expect(201)).body.data as ChatUpload;
    assert.ok(staged.byteSize < 1024, "the small decoded image should not retain the large source metadata");
    const stored = await db.chatUpload.findUniqueOrThrow({ where: { id: staged.uploadId } });
    assert.equal(stored.originalSha256, createHash("sha256").update(bytes).digest("hex"));
    assert.equal(stored.originalMime, "image/png"); assert.equal(stored.mimeType, "image/webp");
    const result = await f.get(staged.previewPath, c.buyer).expect(200);
    const normalizedMetadata = await sharp(result.body as Buffer).metadata();
    assert.equal(normalizedMetadata.exif, undefined); assert.equal(normalizedMetadata.icc, undefined);
    await withImageLimit(1024, async () => {
      assert.equal((await upload(c.buyer, c.id, bytes, key).expect(201)).body.data.uploadId, staged.uploadId);
      errorCode(await upload(c.buyer, c.id, bytes, key, "image/jpeg").expect(409), "IDEMPOTENCY_CONFLICT");
      errorCode(await upload(c.buyer, c.id, await tinyImage(), key).expect(409), "IDEMPOTENCY_CONFLICT");
    });
  });

  test("admin attachment bytes require the matching actual case; foreign context and staging cannot borrow its access", async () => {
    const a = await conversation(), b = await conversation(), admin = await f.actor("ADMIN"), outsider = await f.actor(), bytes = await tinyImage();
    const aUpload = (await upload(a.buyer, a.id, bytes).expect(201)).body.data as ChatUpload;
    const bUpload = (await upload(b.buyer, b.id, bytes).expect(201)).body.data as ChatUpload;
    const aMessage = (await send(a.buyer, a.id, body(null, [aUpload.uploadId])).expect(201)).body.data as ChatMessage;
    const bMessage = (await send(b.buyer, b.id, body(null, [bUpload.uploadId])).expect(201)).body.data as ChatMessage;
    const aCase = await messageCase(aMessage, a.seller.owner), bCase = await messageCase(bMessage, b.seller.owner);
    const path = `/admin/conversations/${a.id}/uploads/${aUpload.uploadId}`;
    await f.get(`${path}?reportId=${aCase}`, admin).expect("Cache-Control", "no-store").expect("Content-Type", /image\/webp/).expect(200);
    await f.get(`${path}?reportId=${bCase}`, admin).expect(404);
    await f.get(`${path}?reportId=${aCase}`, outsider).expect(404);
    await f.get(`/admin/conversations/${a.id}/uploads/${bUpload.uploadId}?reportId=${aCase}`, admin).expect(404);
    const staged = (await upload(a.buyer, a.id, bytes).expect(201)).body.data as ChatUpload;
    await f.get(`/admin/conversations/${a.id}/uploads/${staged.uploadId}?reportId=${aCase}`, admin).expect(404);
    const publicCase = randomUUID();
    await db.moderationReport.create({ data: { id: publicCase, publicNumber: `R-${publicCase}`, reporterUserId: outsider.id,
      targetType: "STORE", storeId: a.seller.store.id, reason: "OTHER", description: "Публічна скарга не відкриває приватний чат." } });
    await f.get(`${path}?reportId=${publicCase}`, admin).expect(404);
    assert.equal(await db.conversationReadState.count({ where: { conversationId: a.id } }), 0);
  });

  test("an old delivered read anchor cannot consume a message committed while that read waits", async () => {
    const c = await conversation();
    const delivered = (await send(c.seller.owner, c.id, body("Вже показано")).expect(201)).body.data as ChatMessage;
    const client = new Client({ connectionString: testDatabase }); await client.connect();
    let pending: Promise<Response> | undefined;
    try {
      await client.query("BEGIN");
      const pid = Number((await client.query("SELECT pg_backend_pid() AS pid")).rows[0].pid), newId = randomUUID();
      await client.query('INSERT INTO "Message" ("id","conversationId","senderType","senderUserId","type","text","createdAt") VALUES ($1,$2,\'STORE\',$3,\'USER_CONTENT\',\'Ще не показано\',\'1970-01-01\')', [newId, c.id, c.seller.owner.id]);
      pending = read(c.buyer, c.id, delivered.id).then(response => response);
      await waitForBlocked(pid);
      const during = (await f.get(`/conversations/${c.id}/messages?after=${delivered.cursor}`, c.buyer).expect(200)).body.data as ChatMessagePage;
      assert.deepEqual(during.items, []); assert.equal(during.latestCursor, null);
      await client.query("COMMIT");
      const marked = await pending; assert.equal(marked.status, 200); assert.equal(marked.body.data.lastReadMessageId, delivered.id);
      assert.equal(marked.body.data.unreadCount, 1);
      const after = (await f.get(`/conversations/${c.id}/messages?after=${delivered.cursor}`, c.buyer).expect(200)).body.data as ChatMessagePage;
      assert.deepEqual(after.items.map(item => item.id), [newId]); assert.ok(Date.parse(after.items[0]!.createdAt) > Date.parse(delivered.createdAt));
      assert.equal((await f.get(`/conversations/${c.id}`, c.buyer).expect(200)).body.data.unreadCount, 1);
    } finally { await client.query("ROLLBACK"); await pending?.catch(() => undefined); await client.end(); }
  });

  test("a durable send replay rechecks session validity after waiting for the conversation lock", async () => {
    const c = await conversation(), key = randomUUID(), intent = body("Прийняте повідомлення");
    const accepted = (await send(c.buyer, c.id, intent, key).expect(201)).body.data as ChatMessage;
    const client = new Client({ connectionString: testDatabase }); await client.connect();
    let pending: Promise<Response> | undefined;
    try {
      await client.query("BEGIN");
      const pid = Number((await client.query("SELECT pg_backend_pid() AS pid")).rows[0].pid);
      await client.query('SELECT "id" FROM "Conversation" WHERE "id"=$1 FOR UPDATE', [c.id]);
      pending = send(c.buyer, c.id, intent, key).then(response => response);
      await waitForBlocked(pid);
      await db.authSession.update({ where: { id: c.buyer.sessionId }, data: { revokedAt: new Date() } });
      await client.query("COMMIT");
      const result = await pending; assert.equal(result.status, 401); errorCode(result, "SESSION_EXPIRED");
      assert.equal(await db.message.count({ where: { conversationId: c.id } }), 1);
      assert.equal((await db.message.findUniqueOrThrow({ where: { id: accepted.id } })).text, intent.text);
    } finally { await client.query("ROLLBACK"); await pending?.catch(() => undefined); await client.end(); }
  });

  test("invented future cursor timestamps and unknown read IDs do not move the persisted read boundary", async () => {
    const c = await conversation();
    const first = (await send(c.seller.owner, c.id, body("Перше")).expect(201)).body.data as ChatMessage;
    await read(c.buyer, c.id, first.id).expect(200);
    const second = (await send(c.seller.owner, c.id, body("Друге")).expect(201)).body.data as ChatMessage;
    const valid = JSON.parse(Buffer.from(first.cursor, "base64url").toString("utf8"));
    for (const mutation of [{ createdAt: "2099-01-01T00:00:00.000Z" }, { id: randomUUID() }, { v: 2 }, { extra: "value" }]) {
      const forged = Buffer.from(JSON.stringify({ ...valid, ...mutation })).toString("base64url");
      errorCode(await f.get(`/conversations/${c.id}/messages?after=${forged}`, c.buyer).expect(400), "INVALID_CURSOR");
    }
    await read(c.buyer, c.id, randomUUID()).expect(404);
    const state = await db.conversationReadState.findUniqueOrThrow({ where: { conversationId_readerType: { conversationId: c.id, readerType: "BUYER" } } });
    assert.equal(state.lastReadMessageId, first.id); assert.equal(state.lastReadAt?.toISOString(), first.createdAt);
    const page = (await f.get(`/conversations/${c.id}/messages?after=${first.cursor}`, c.buyer).expect(200)).body.data as ChatMessagePage;
    assert.deepEqual(page.items.map(item => item.id), [second.id]);
    assert.equal((await f.get(`/conversations/${c.id}`, c.buyer).expect(200)).body.data.unreadCount, 1);
  });

  test("durable send identity includes ordered upload IDs and both context IDs before mutable context checks", async () => {
    const c = await conversation(), bytes = await tinyImage(), ids: string[] = [];
    for (let n = 0; n < 2; n++) ids.push((await upload(c.buyer, c.id, bytes).expect(201)).body.data.uploadId);
    const key = randomUUID(), intent = body("Два зображення", ids), accepted = (await send(c.buyer, c.id, intent, key).expect(201)).body.data as ChatMessage;
    for (const changed of [{ ...intent, uploadIds: [...ids].reverse() }, { ...intent, productId: randomUUID() }, { ...intent, storeOrderId: randomUUID() }])
      errorCode(await send(c.buyer, c.id, changed, key).expect(409), "IDEMPOTENCY_CONFLICT");
    const replay = (await send(c.buyer, c.id, intent, key).expect(201)).body.data as ChatMessage;
    assert.equal(replay.id, accepted.id); assert.deepEqual(replay.attachments.map(item => item.uploadId), ids);
    assert.equal(await db.message.count({ where: { conversationId: c.id } }), 1);
    assert.equal(await db.messageAttachment.count({ where: { messageId: accepted.id } }), 2);
  });
});
