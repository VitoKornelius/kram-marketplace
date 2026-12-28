import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import type { Response } from "supertest";
import type { PrivateReview, ProductReviewPage, ReviewMutationReceipt, StoreReviewPage } from "@marketplace/shared";
import type { Tx } from "../src/checkout/locks.js";
import { errorCode } from "./helpers/resolution-fixtures.js";
import { reviewsFixtures } from "./helpers/reviews-fixtures.js";
import { holdFulfillmentLock, waitForFulfillmentBlock } from "./helpers/fulfillment-fixtures.js";

const testDatabase = process.env.DATABASE_TEST_URL;
if (testDatabase) assert.match(new URL(testDatabase).pathname, /(?:^|[_/-])test(?:ing)?(?:$|[_-])/i,
  "Adversarial reviews require an isolated test database");
process.env.DATABASE_URL = testDatabase ?? "postgresql://test:test@127.0.0.1:1/reviews_adversarial_test";
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "reviews-adversarial-only-secret-".repeat(4);
process.env.APP_ORIGIN = "http://localhost:8088";
process.env.LOG_LEVEL = "silent";
const { createApp } = await import("../src/app.js");
const { db } = await import("../src/db.js");
const { Prisma } = await import("../src/generated/prisma/client.js");
const { signAccess } = await import("../src/auth/crypto.js");
const app = createApp({ credentialLimit: 1000, mailer: async () => {} });
const f = reviewsFixtures(db, app, signAccess, testDatabase ?? process.env.DATABASE_URL);
type Flow = Awaited<ReturnType<typeof f.purchased>>;
type Request = () => PromiseLike<Response>;

async function commerce(flow: Flow) {
  return { graph: await f.businessState(flow.created.checkoutId),
    store: await db.store.findUniqueOrThrow({ where: { id: flow.seller.store.id }, select: { version: true } }) };
}
async function events(parentIds: string[], replyIds: string[] = []) {
  const entityIds = [...parentIds, ...replyIds];
  return {
    notices: await db.notification.findMany({ where: { entityId: { in: entityIds } }, orderBy: { id: "asc" } }),
    audits: await db.adminAuditLog.findMany({ where: { entityId: { in: entityIds } }, orderBy: { id: "asc" } }),
  };
}
async function state(flow: Flow) {
  const productReviews = await db.productReview.findMany({ where: { productId: flow.item.id }, orderBy: { id: "asc" } });
  const storeReviews = await db.storeReview.findMany({ where: { storeOrderId: flow.order.id }, orderBy: { id: "asc" } });
  const productIds = productReviews.map(row => row.id), storeIds = storeReviews.map(row => row.id);
  const replies = await db.reviewReply.findMany({ where: { OR: [{ productReviewId: { in: productIds } },
    { storeReviewId: { in: storeIds } }] }, orderBy: { id: "asc" } });
  return { productReviews, storeReviews, replies, events: await events([...productIds, ...storeIds], replies.map(row => row.id)),
    commerce: await commerce(flow) };
}
function rejected(response: Response, status: number, code: string) {
  assert.equal(response.status, status); errorCode(response, code);
}
function receipt(response: Response, status: number, type: ReviewMutationReceipt["type"], action: ReviewMutationReceipt["action"],
  rowStatus: ReviewMutationReceipt["status"], version: number) {
  assert.equal(response.status, status);
  const value = response.body.data as ReviewMutationReceipt;
  assert.equal(value.type, type); assert.equal(value.action, action); assert.equal(value.status, rowStatus);
  assert.equal(value.version, version); assert.equal(value.changed, true); assert.ok(Number.isFinite(Date.parse(value.occurredAt)));
  return value;
}
function notice(type: string, context: "BUYER" | "SELLER", userId: string) { return `${type}:${context}:${userId}`; }
async function assertEvents(parentId: string, replyId: string | undefined, expectedNotices: string[],
  expectedAudits: { action: string; entityId: string; adminId: string; beforeStatus: string; beforeVersion: number; reason: string }[]) {
  const rows = await events([parentId], replyId ? [replyId] : []);
  assert.deepEqual(rows.notices.map(row => notice(row.type, row.context as "BUYER" | "SELLER", row.recipientUserId)).sort(), expectedNotices.sort());
  assert.equal(new Set(rows.notices.map(row => row.deduplicationKey)).size, rows.notices.length);
  assert.equal(rows.audits.length, expectedAudits.length);
  for (const expected of expectedAudits) {
    const audit = rows.audits.find(row => row.action === expected.action && row.entityId === expected.entityId);
    assert.ok(audit); assert.equal(audit.adminId, expected.adminId); assert.equal(audit.reason, expected.reason);
    const metadata = audit.metadata as { parentId: string; before: { status: string; version: number };
      after: { status: string; version: number; moderatedByAdminId: string; moderationReason: string } };
    assert.equal(metadata.parentId, parentId);
    assert.equal(metadata.before.status, expected.beforeStatus); assert.equal(metadata.before.version, expected.beforeVersion);
    assert.equal(metadata.after.status, expected.action.endsWith("_HIDE") ? "HIDDEN" : "PUBLISHED");
    assert.equal(metadata.after.version, expected.beforeVersion + 1);
    assert.equal(metadata.after.moderatedByAdminId, expected.adminId); assert.equal(metadata.after.moderationReason, expected.reason);
  }
}

/** Preflight must finish before this real PostgreSQL wait. The fixture change
 * commits in the blocking transaction before the HTTP operation can proceed. */
async function afterLockChange(lock: Parameters<typeof holdFulfillmentLock>[1], change: Parameters<typeof holdFulfillmentLock>[2], request: Request) {
  const barrier = await holdFulfillmentLock(db, lock, change);
  const pending = Promise.resolve(request());
  try { await waitForFulfillmentBlock(db, barrier.pid); }
  finally { barrier.release(); try { await barrier.done; } finally { await Promise.allSettled([pending]); } }
  return pending;
}

/** A parent-row barrier is deliberately later than all participant User locks.
 * First prove the leader is waiting there; then prove the follower is waiting
 * behind that leader, including the transitive wait behind this barrier. */
async function orderedRace(type: "PRODUCT_REVIEW" | "STORE_REVIEW", id: string, first: Request, second: Request) {
  const barrier = await holdFulfillmentLock(db, tx => type === "PRODUCT_REVIEW"
    ? tx.$queryRaw`SELECT "id" FROM "ProductReview" WHERE "id" = ${id}::uuid FOR UPDATE`
    : tx.$queryRaw`SELECT "id" FROM "StoreReview" WHERE "id" = ${id}::uuid FOR UPDATE`);
  const leading = Promise.resolve(first());
  let following: Promise<Response> | undefined;
  try {
    const [leaderPid] = await waitForFulfillmentBlock(db, barrier.pid); assert.ok(leaderPid);
    following = Promise.resolve(second());
    await waitForFulfillmentBlock(db, leaderPid);
    await waitForFulfillmentBlock(db, barrier.pid, 2);
  } finally {
    barrier.release();
    try { await barrier.done; } finally { await Promise.allSettled([leading, ...(following ? [following] : [])]); }
  }
  assert.ok(following);
  return Promise.all([leading, following]);
}

function gate<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

describe("independent review authorization, parent races and public snapshots", { skip: !testDatabase, concurrency: false }, () => {
  before(() => f.setup());
  after(async () => { await f.retire(); await db.$disconnect(); });

  test("buyer session revoked while its User lock blocks an edit rejects without changing any review or business effect", async () => {
    const flow = await f.purchased(), review = await f.productReview(flow, 5), frozen = await state(flow);
    const key = randomUUID(), body = { expectedVersion: 0, rating: 1, comment: "Зміна після відкликання сесії" };
    const edit = () => f.mutate("patch", `/product-reviews/${review.id}`, flow.buyer, body, key);
    const response = await afterLockChange(
      tx => tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${flow.buyer.id}::uuid FOR NO KEY UPDATE`,
      tx => tx.authSession.update({ where: { id: flow.buyer.sessionId }, data: { revokedAt: new Date() } }), edit);
    rejected(response, 401, "SESSION_EXPIRED");
    assert.ok((await db.authSession.findUniqueOrThrow({ where: { id: flow.buyer.sessionId } })).revokedAt);
    rejected(await edit(), 401, "SESSION_EXPIRED");
    assert.deepEqual(await state(flow), frozen);
    const page = (await f.publicGet(`/products/${flow.item.id}/reviews`).expect(200)).body.data as ProductReviewPage;
    assert.equal(page.summary.averageRating, 5); assert.equal(page.summary.reviewCount, 1);
    assert.equal(page.items[0]!.id, review.id); assert.equal(page.items[0]!.comment, frozen.productReviews[0]!.comment);
  });

  test("admin role downgraded while its User lock blocks moderation rejects with no status, audit or notice change", async () => {
    const flow = await f.purchased(), review = await f.productReview(flow), admin = await f.actor("ADMIN"), frozen = await state(flow);
    const key = randomUUID(), body = { type: "PRODUCT_REVIEW", expectedVersion: 0, reason: "Запізніле рішення" };
    const hide = () => f.post(`/admin/reviews/${review.id}/hide`, admin, body, key);
    const response = await afterLockChange(
      tx => tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${admin.id}::uuid FOR NO KEY UPDATE`,
      tx => tx.user.update({ where: { id: admin.id }, data: { role: "USER" } }), hide);
    rejected(response, 403, "FORBIDDEN");
    assert.equal((await db.user.findUniqueOrThrow({ where: { id: admin.id } })).role, "USER");
    rejected(await hide(), 403, "FORBIDDEN");
    assert.deepEqual(await state(flow), frozen);
    const page = (await f.publicGet(`/products/${flow.item.id}/reviews`).expect(200)).body.data as ProductReviewPage;
    assert.equal(page.summary.reviewCount, 1); assert.equal(page.items[0]!.id, review.id);
  });

  test("Store blocking committed while seller waits for Store lock denies reply creation and keeps historical review unchanged", async () => {
    const flow = await f.purchased(), review = await f.storeReview(flow), frozen = await state(flow);
    const key = randomUUID(), body = { storeReviewId: review.id, content: "Відповідь після блокування магазину" };
    const reply = () => f.post("/seller/review-replies", flow.seller.owner, body, key);
    const response = await afterLockChange(
      tx => tx.$queryRaw`SELECT "id" FROM "Store" WHERE "id" = ${flow.seller.store.id}::uuid FOR UPDATE`,
      tx => tx.store.update({ where: { id: flow.seller.store.id }, data: { status: "BLOCKED" } }), reply);
    rejected(response, 403, "STORE_NOT_ACTIVE");
    assert.equal((await db.store.findUniqueOrThrow({ where: { id: flow.seller.store.id } })).status, "BLOCKED");
    rejected(await reply(), 403, "STORE_NOT_ACTIVE");
    assert.deepEqual(await state(flow), frozen);
    await f.publicGet(`/stores/${flow.seller.store.slug}/reviews`).expect(404);
    const history = (await f.get("/seller/reviews?type=STORE_REVIEW", flow.seller.owner).expect(200)).body.data.items as PrivateReview[];
    const item = history.find(row => row.id === review.id)!;
    assert.equal(item.status, "PUBLISHED"); assert.equal(item.version, 0); assert.equal(item.reply, null); assert.deepEqual(item.actions, []);
  });

  for (const first of ["HIDE", "CREATE_REPLY"] as const) test(`parent HIDE versus reply CREATE: ${first} commits first under proven participant-lock ordering`, async () => {
    const flow = await f.purchased(), review = await f.productReview(flow, 2), admin = await f.actor("ADMIN");
    const original = await db.productReview.findUniqueOrThrow({ where: { id: review.id } }), frozenCommerce = await commerce(flow);
    const hideKey = randomUUID(), replyKey = randomUUID(), reason = "Приховати весь ланцюжок";
    const hideBody = { type: "PRODUCT_REVIEW", expectedVersion: 0, reason }, replyBody = { productReviewId: review.id, content: "Офіційна відповідь" };
    const hide = () => f.post(`/admin/reviews/${review.id}/hide`, admin, hideBody, hideKey);
    const reply = () => f.post("/seller/review-replies", flow.seller.owner, replyBody, replyKey);
    const responses = await orderedRace("PRODUCT_REVIEW", review.id, first === "HIDE" ? hide : reply, first === "HIDE" ? reply : hide);
    const hidden = responses[first === "HIDE" ? 0 : 1]!, replied = responses[first === "HIDE" ? 1 : 0]!;
    const hiddenReceipt = receipt(hidden, 200, "PRODUCT_REVIEW", "HIDE", "HIDDEN", 1);
    assert.equal(hiddenReceipt.id, review.id);
    const parent = await db.productReview.findUniqueOrThrow({ where: { id: review.id } });
    assert.deepEqual(parent, { ...original, status: "HIDDEN", version: 1, moderatedByAdminId: admin.id, moderationReason: reason,
      moderatedAt: new Date(hiddenReceipt.occurredAt), updatedAt: new Date(hiddenReceipt.occurredAt) });
    const children = await db.reviewReply.findMany({ where: { productReviewId: review.id } });
    let replyId: string | undefined;
    if (first === "HIDE") { rejected(replied, 409, "STATUS_CONFLICT"); assert.equal(children.length, 0); }
    else {
      const created = receipt(replied, 201, "REVIEW_REPLY", "CREATE", "PUBLISHED", 0); replyId = created.id;
      assert.equal(children.length, 1); const child = children[0]!;
      assert.equal(child.id, replyId); assert.equal(child.status, "PUBLISHED"); assert.equal(child.version, 0);
      assert.equal(child.content, replyBody.content); assert.equal(child.productReviewId, review.id); assert.equal(child.storeReviewId, null);
      assert.equal(child.storeId, flow.seller.store.id); assert.equal(child.repliedByUserId, flow.seller.owner.id);
      assert.equal(child.editedAt, null); assert.equal(child.moderatedAt, null); assert.equal(child.moderationReason, null);
      assert.equal(child.moderatedByAdminId, null); assert.equal(child.createdAt.toISOString(), created.occurredAt);
      assert.deepEqual(child.updatedAt, child.createdAt);
    }
    await assertEvents(review.id, replyId, [notice("PRODUCT_REVIEW_CREATE", "SELLER", flow.seller.owner.id),
      notice("PRODUCT_REVIEW_HIDE", "BUYER", flow.buyer.id), notice("PRODUCT_REVIEW_HIDE", "SELLER", flow.seller.owner.id),
      ...(replyId ? [notice("REVIEW_REPLY_CREATE", "BUYER", flow.buyer.id)] : [])],
    [{ action: "PRODUCT_REVIEW_HIDE", entityId: review.id, adminId: admin.id, beforeStatus: "PUBLISHED", beforeVersion: 0, reason }]);
    const page = (await f.publicGet(`/products/${flow.item.id}/reviews`).expect(200)).body.data as ProductReviewPage;
    assert.deepEqual(page.items, []); assert.equal(page.pagination.totalItems, 0);
    assert.deepEqual(page.summary, { averageRating: null, reviewCount: 0, distribution: { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 } });
    assert.deepEqual(await commerce(flow), frozenCommerce);
    const settled = await state(flow);
    assert.deepEqual((await hide()).body, hidden.body); assert.deepEqual((await reply()).body, replied.body);
    assert.deepEqual(await state(flow), settled);
  });

  for (const first of ["DELETE", "RESTORE_REPLY"] as const) test(`parent DELETE versus hidden reply RESTORE: ${first} commits first without reviving a deleted thread`, async () => {
    const flow = await f.purchased(), review = await f.storeReview(flow, 3), admin = await f.actor("ADMIN");
    const created = (await f.post("/seller/review-replies", flow.seller.owner, { storeReviewId: review.id, content: "Збережена відповідь" }).expect(201)).body.data as ReviewMutationReceipt;
    const hideReason = "Приховати відповідь", restoreReason = "Відновити відповідь";
    await f.post(`/admin/review-replies/${created.id}/hide`, admin, { expectedVersion: 0, reason: hideReason }).expect(200);
    const originalParent = await db.storeReview.findUniqueOrThrow({ where: { id: review.id } });
    const originalReply = await db.reviewReply.findUniqueOrThrow({ where: { id: created.id } });
    const frozenCommerce = await commerce(flow), deleteKey = randomUUID(), restoreKey = randomUUID();
    const remove = () => f.mutate("delete", `/store-reviews/${review.id}`, flow.buyer, { expectedVersion: 0 }, deleteKey);
    const restore = () => f.post(`/admin/review-replies/${created.id}/restore`, admin, { expectedVersion: 1, reason: restoreReason }, restoreKey);
    const responses = await orderedRace("STORE_REVIEW", review.id, first === "DELETE" ? remove : restore, first === "DELETE" ? restore : remove);
    const removed = responses[first === "DELETE" ? 0 : 1]!, restored = responses[first === "DELETE" ? 1 : 0]!;
    const deleted = receipt(removed, 200, "STORE_REVIEW", "DELETE", "USER_DELETED", 1); assert.equal(deleted.id, review.id);
    assert.deepEqual(await db.storeReview.findUniqueOrThrow({ where: { id: review.id } }),
      { ...originalParent, status: "USER_DELETED", version: 1, updatedAt: new Date(deleted.occurredAt) });
    const child = await db.reviewReply.findUniqueOrThrow({ where: { id: created.id } });
    if (first === "DELETE") { rejected(restored, 409, "STATUS_CONFLICT"); assert.deepEqual(child, originalReply); }
    else {
      const restoredReceipt = receipt(restored, 200, "REVIEW_REPLY", "RESTORE", "PUBLISHED", 2); assert.equal(restoredReceipt.id, child.id);
      assert.deepEqual(child, { ...originalReply, status: "PUBLISHED", version: 2, moderationReason: restoreReason,
        moderatedByAdminId: admin.id, moderatedAt: new Date(restoredReceipt.occurredAt), updatedAt: new Date(restoredReceipt.occurredAt) });
    }
    assert.equal(await db.reviewReply.count({ where: { storeReviewId: review.id } }), 1);
    await assertEvents(review.id, created.id, [notice("STORE_REVIEW_CREATE", "SELLER", flow.seller.owner.id),
      notice("REVIEW_REPLY_CREATE", "BUYER", flow.buyer.id), notice("REVIEW_REPLY_HIDE", "SELLER", flow.seller.owner.id),
      ...(first === "RESTORE_REPLY" ? [notice("REVIEW_REPLY_RESTORE", "SELLER", flow.seller.owner.id)] : [])],
    [{ action: "REVIEW_REPLY_HIDE", entityId: created.id, adminId: admin.id, beforeStatus: "PUBLISHED", beforeVersion: 0, reason: hideReason },
      ...(first === "RESTORE_REPLY" ? [{ action: "REVIEW_REPLY_RESTORE", entityId: created.id, adminId: admin.id,
        beforeStatus: "HIDDEN", beforeVersion: 1, reason: restoreReason }] : [])]);
    const page = (await f.publicGet(`/stores/${flow.seller.store.slug}/reviews`).expect(200)).body.data as StoreReviewPage;
    assert.deepEqual(page.items, []); assert.equal(page.pagination.totalItems, 0);
    assert.deepEqual(page.summary, { averageOverallRating: null, averageCommunicationRating: null, averageProcessingSpeedRating: null,
      averageServiceRating: null, reviewCount: 0, distribution: { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 } });
    const history = (await f.get("/seller/reviews?type=STORE_REVIEW", flow.seller.owner).expect(200)).body.data.items as PrivateReview[];
    const tombstone = history.find(row => row.id === review.id)!;
    assert.equal(tombstone.comment, null); assert.equal(tombstone.scores, null); assert.deepEqual(tombstone.actions, []);
    assert.equal(tombstone.reply!.id, created.id); assert.equal(tombstone.reply!.status, child.status);
    assert.deepEqual(await commerce(flow), frozenCommerce);
    const settled = await state(flow);
    assert.deepEqual((await remove()).body, removed.body); assert.deepEqual((await restore()).body, restored.body);
    assert.deepEqual(await state(flow), settled);
  });

  test("public GET keeps summary, total, review and official reply in its RepeatableRead snapshot across a committed hide", async () => {
    const first = await f.purchased(), second = await f.purchased({ seller: first.seller, item: first.item }), admin = await f.actor("ADMIN");
    const one = await f.productReview(first, 1, "Один бал"), five = await f.productReview(second, 5, "П'ять балів");
    const reply = (await f.post("/seller/review-replies", first.seller.owner, { productReviewId: five.id, content: "Відповідь у знімку" }).expect(201)).body.data as ReviewMutationReceipt;
    const originalOne = await db.productReview.findUniqueOrThrow({ where: { id: one.id } });
    const originalFive = await db.productReview.findUniqueOrThrow({ where: { id: five.id } });
    const originalReply = await db.reviewReply.findUniqueOrThrow({ where: { id: reply.id } });
    const firstCommerce = await commerce(first), secondCommerce = await commerce(second);
    const entered = gate<{ pid: number; isolation: string }>(), released = gate<void>();
    const client = db as unknown as { $transaction: (...args: unknown[]) => Promise<unknown> };
    const originalMethod = client.$transaction, originalTransaction = originalMethod.bind(db);
    let pauses = 0;
    // Test-only wrapper: execute every real query, preserve the transaction's
    // original options, and pause after the real summary has established its
    // database snapshot. No query result, isolation level or production hook is changed.
    client.$transaction = async (...args: unknown[]) => {
      const [run, options] = args;
      if (typeof run !== "function" || (options as { isolationLevel?: string } | undefined)?.isolationLevel !== "RepeatableRead")
        return originalTransaction(...args);
      return originalTransaction(async (tx: Tx) => {
        const query = tx.$queryRaw.bind(tx) as (...parameters: unknown[]) => Promise<unknown>;
        const wrapped = new Proxy(tx, { get(target, property) {
          if (property !== "$queryRaw") return Reflect.get(target, property);
          return async (...parameters: unknown[]) => {
            const result = await query(...parameters);
            const sql = parameters[0] as { text?: string; values?: unknown[] };
            if (pauses === 0 && sql.text?.includes('AS "averageRating"') && sql.text.includes('FROM "ProductReview"')
              && sql.values?.includes(first.item.id)) {
              pauses++;
              const clock = await query(Prisma.sql`SELECT pg_backend_pid()::integer AS "pid", current_setting('transaction_isolation') AS "isolation"`) as { pid: number; isolation: string }[];
              entered.resolve(clock[0]!);
              await released.promise;
            }
            return result;
          };
        } });
        return run(wrapped);
      }, options);
    };
    const pending = Promise.resolve(f.publicGet(`/products/${first.item.id}/reviews`).expect(200));
    const hideKey = randomUUID(), reason = "Приховати між підсумком і списком", hideBody = { type: "PRODUCT_REVIEW", expectedVersion: 0, reason };
    let hidden: Response | undefined;
    try {
      const snapshot = await Promise.race([entered.promise, pending.then(() => { throw new Error("Public GET completed without the summary barrier"); })]);
      assert.ok(snapshot.pid > 0); assert.equal(snapshot.isolation, "repeatable read");
      // A separate HTTP mutation commits while the original read transaction is
      // still paused. A separate connection must already see the new state.
      hidden = await f.post(`/admin/reviews/${five.id}/hide`, admin, hideBody, hideKey).expect(200);
      const committed = await db.productReview.findUniqueOrThrow({ where: { id: five.id } });
      assert.equal(committed.status, "HIDDEN"); assert.equal(committed.version, 1);
    } finally {
      released.resolve(); client.$transaction = originalMethod;
      await Promise.allSettled([pending]);
    }
    assert.equal(pauses, 1); assert.ok(hidden);
    const oldPage = (await pending).body.data as ProductReviewPage;
    assert.deepEqual(oldPage.summary, { averageRating: 3, reviewCount: 2, distribution: { 1: 1, 2: 0, 3: 0, 4: 0, 5: 1 } });
    assert.equal(oldPage.pagination.totalItems, 2); assert.equal(oldPage.pagination.totalPages, 1);
    assert.deepEqual(oldPage.items.map(row => row.id).sort(), [one.id, five.id].sort());
    const oldFive = oldPage.items.find(row => row.id === five.id)!;
    assert.equal(oldFive.rating, 5); assert.equal(oldFive.comment, originalFive.comment); assert.equal(oldFive.author.name, "Resolution");
    assert.equal(oldFive.reply!.id, reply.id); assert.equal(oldFive.reply!.content, originalReply.content);
    const fresh = (await f.publicGet(`/products/${first.item.id}/reviews`).expect(200)).body.data as ProductReviewPage;
    assert.deepEqual(fresh.summary, { averageRating: 1, reviewCount: 1, distribution: { 1: 1, 2: 0, 3: 0, 4: 0, 5: 0 } });
    assert.equal(fresh.pagination.totalItems, 1); assert.deepEqual(fresh.items.map(row => row.id), [one.id]);
    assert.equal(JSON.stringify(fresh).includes(reply.id), false);
    assert.deepEqual(await db.productReview.findUniqueOrThrow({ where: { id: one.id } }), originalOne);
    const hiddenReceipt = receipt(hidden, 200, "PRODUCT_REVIEW", "HIDE", "HIDDEN", 1);
    assert.deepEqual(await db.productReview.findUniqueOrThrow({ where: { id: five.id } }),
      { ...originalFive, status: "HIDDEN", version: 1, moderatedByAdminId: admin.id, moderationReason: reason,
        moderatedAt: new Date(hiddenReceipt.occurredAt), updatedAt: new Date(hiddenReceipt.occurredAt) });
    assert.deepEqual(await db.reviewReply.findUniqueOrThrow({ where: { id: reply.id } }), originalReply);
    await assertEvents(five.id, reply.id, [notice("PRODUCT_REVIEW_CREATE", "SELLER", first.seller.owner.id),
      notice("REVIEW_REPLY_CREATE", "BUYER", second.buyer.id), notice("PRODUCT_REVIEW_HIDE", "BUYER", second.buyer.id),
      notice("PRODUCT_REVIEW_HIDE", "SELLER", first.seller.owner.id)],
    [{ action: "PRODUCT_REVIEW_HIDE", entityId: five.id, adminId: admin.id, beforeStatus: "PUBLISHED", beforeVersion: 0, reason }]);
    assert.deepEqual(await commerce(first), firstCommerce); assert.deepEqual(await commerce(second), secondCommerce);
    const settled = await state(first);
    assert.deepEqual((await f.post(`/admin/reviews/${five.id}/hide`, admin, hideBody, hideKey).expect(200)).body, hidden.body);
    assert.deepEqual(await state(first), settled);
  });
});
