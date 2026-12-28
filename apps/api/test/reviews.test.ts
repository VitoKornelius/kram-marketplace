import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import request from "supertest";
import type { PrivateReview, ProductReviewPage, ReviewMutationReceipt, StoreReviewPage } from "@marketplace/shared";
import { errorCode } from "./helpers/resolution-fixtures.js";
import { reviewsFixtures } from "./helpers/reviews-fixtures.js";

const testDatabase = process.env.DATABASE_TEST_URL;
if (testDatabase) assert.match(new URL(testDatabase).pathname, /(?:^|[_/-])test(?:ing)?(?:$|[_-])/i, "Reviews require an isolated test database");
process.env.DATABASE_URL = testDatabase ?? "postgresql://test:test@127.0.0.1:1/reviews_test";
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "reviews-integration-only-secret-".repeat(4);
process.env.APP_ORIGIN = "http://localhost:8088";
process.env.LOG_LEVEL = "silent";
const { createApp } = await import("../src/app.js");
const { db } = await import("../src/db.js");
const { signAccess } = await import("../src/auth/crypto.js");
const validation = await import("../src/reviews/validation.js");
const app = createApp({ credentialLimit: 1000, mailer: async () => {} });
const f = reviewsFixtures(db, app, signAccess, testDatabase ?? process.env.DATABASE_URL);

describe("verified review wire boundaries", () => {
  test("ratings, plain Unicode text and immutable keys are strict", () => {
    const base = { verifiedOrderItemId: randomUUID(), rating: 5 };
    assert.equal(validation.createProductInput.parse(base).comment, "");
    for (const rating of [0, 6, 1.5, "5", null]) assert.equal(validation.createProductInput.safeParse({ ...base, rating }).success, false);
    for (const extra of [{ userId: randomUUID() }, { productId: randomUUID() }, { status: "PUBLISHED" }, { version: 0 }, { verified: true }])
      assert.equal(validation.createProductInput.safeParse({ ...base, ...extra }).success, false);
    assert.equal(validation.createProductInput.safeParse({ ...base, comment: "🛒".repeat(5000) }).success, true);
    assert.equal(validation.createProductInput.safeParse({ ...base, comment: "🛒".repeat(5001) }).success, false);
    for (const comment of ["bad\0text", "bad\u0001text", "bad\u0085text", "\u000btrimmed", "trimmed\u000c"])
      assert.equal(validation.createProductInput.safeParse({ ...base, comment }).success, false);
    assert.equal(validation.createProductInput.parse({ ...base, comment: "  <script>x</script>\nтекст\t  " }).comment, "<script>x</script>\nтекст");
    assert.equal(validation.createStoreInput.safeParse({ overallRating: 5, communicationRating: 4, processingSpeedRating: 3 }).success, false);
    for (const value of [{ expectedVersion: 0 }, { expectedVersion: "0", rating: 3 }, { expectedVersion: -1, rating: 3 },
      { expectedVersion: 2147483648, rating: 3 }, { expectedVersion: 0, storeId: randomUUID() }])
      assert.equal(validation.editProductInput.safeParse(value).success, false);
  });
  test("reply XOR, moderation reasons and homogeneous pagination are enforced", () => {
    const id = randomUUID();
    for (const value of [{ content: "x" }, { productReviewId: id, storeReviewId: id, content: "x" }, { productReviewId: id, content: "  " }])
      assert.equal(validation.createReplyInput.safeParse(value).success, false);
    assert.equal(validation.createReplyInput.safeParse({ productReviewId: id, content: "Дякуємо" }).success, true);
    assert.equal(validation.moderateInput.safeParse({ type: "PRODUCT_REVIEW", expectedVersion: 0, reason: " " }).success, false);
    assert.equal(validation.mineInput.safeParse({}).success, false);
    assert.equal(validation.pageInput.safeParse({ page: "100001" }).success, false);
    assert.equal(validation.pageInput.safeParse({ pageSize: "101" }).success, false);
    assert.equal(validation.pageInput.safeParse({ status: "HIDDEN" }).success, false);
    assert.equal(validation.adminInput.safeParse({ type: "REVIEW_REPLY", status: "USER_DELETED" }).success, false);
    for (const schema of [validation.mineInput, validation.sellerInput, validation.adminInput]) {
      assert.equal(schema.safeParse({ type: "PRODUCT_REVIEW", reviewId: id }).success, true);
      for (const extra of [{ reviewId: "wrong" }, { reviewId: [id, id] }, { reviewId: id, page: "2" }])
        assert.equal(schema.safeParse({ type: "PRODUCT_REVIEW", ...extra }).success, false);
    }
    assert.equal(validation.pageInput.safeParse({ reviewId: id }).success, false);
  });
});

describe("verified review HTTP and transactional effects", { skip: !testDatabase }, () => {
  before(() => f.setup());
  after(async () => { await f.retire(); await db.$disconnect(); });

  test("exact private links locate older reviews and replies while retaining authorization", async () => {
    const first = await f.purchased(), oldReview = await f.productReview(first);
    const oldStoreReview = await f.storeReview(first), admin = await f.actor("ADMIN"), foreign = await f.actor(), otherSeller = await f.shop();
    const oldReply = (await f.post("/seller/review-replies", first.seller.owner,
      { productReviewId: oldReview.id, content: "Дякуємо за відгук" }).expect(201)).body.data;
    const second = await f.purchased({ buyer: first.buyer, seller: first.seller });
    await f.productReview(second); const newerStoreReview = await f.storeReview(second);
    await f.post("/seller/review-replies", first.seller.owner, { storeReviewId: newerStoreReview.id, content: "Нова відповідь" }).expect(201);
    const scopes = [["/reviews/mine", first.buyer], ["/seller/reviews", first.seller.owner], ["/admin/reviews", admin]] as const;
    for (const [path, actor] of scopes) {
      const firstPage = (await f.get(`${path}?type=PRODUCT_REVIEW&pageSize=1`, actor).expect(200)).body.data;
      assert.notEqual(firstPage.items[0].id, oldReview.id);
      for (const [type, id] of [["PRODUCT_REVIEW", oldReview.id], ["STORE_REVIEW", oldStoreReview.id]]) {
        const selected = (await f.get(`${path}?type=${type}&reviewId=${id}&pageSize=1`, actor).expect(200)).body.data;
        assert.deepEqual(selected.items.map((value: { id: string }) => value.id), [id]);
        assert.deepEqual(selected.pagination, { page: 1, pageSize: 1, totalItems: 1, totalPages: 1 });
      }
      await f.get(`${path}?type=PRODUCT_REVIEW&reviewId=${randomUUID()}`, actor).expect(404);
      await f.get(`${path}?type=PRODUCT_REVIEW&reviewId=${oldReview.id}&status=HIDDEN`, actor).expect(404);
      await f.get(`${path}?type=PRODUCT_REVIEW&reviewId=${oldReview.id}&page=2`, actor).expect(400);
      await f.get(`${path}?type=PRODUCT_REVIEW&reviewId=${oldReview.id}&reviewId=${oldReview.id}`, actor).expect(400);
      await f.get(`${path}?type=PRODUCT_REVIEW&reviewId=invalid`, actor).expect(400);
    }
    for (const [path, actor] of [["/reviews/mine", foreign], ["/seller/reviews", otherSeller.owner]] as const)
      errorCode(await f.get(`${path}?type=PRODUCT_REVIEW&reviewId=${oldReview.id}`, actor).expect(404), "RESOURCE_NOT_FOUND");
    await f.get(`/reviews/mine?type=STORE_REVIEW&reviewId=${oldReview.id}`, first.buyer).expect(404);
    const reply = (await f.get(`/admin/reviews?type=REVIEW_REPLY&reviewId=${oldReply.id}&pageSize=1`, admin).expect(200)).body.data;
    assert.deepEqual(reply.items.map((value: { id: string }) => value.id), [oldReply.id]);
    assert.equal(reply.pagination.totalItems, 1); assert.equal(reply.items[0].parent.id, oldReview.id);
    await f.get(`/admin/reviews?type=REVIEW_REPLY&reviewId=${oldReply.id}&status=HIDDEN`, admin).expect(404);
    await f.get(`/admin/reviews?type=REVIEW_REPLY&reviewId=${randomUUID()}`, admin).expect(404);
    await f.get(`/admin/reviews?type=REVIEW_REPLY&reviewId=${oldReply.id}`, foreign).expect(403);
  });

  test("completed eligibility creates compact receipts, published summaries and no financial side effects", async () => {
    const flow = await f.purchased(), frozen = await f.businessState(flow.created.checkoutId);
    const eligible = (await f.get(`/orders/${flow.order.id}/review-eligibility`, flow.buyer).expect(200)).body.data;
    assert.equal(eligible.products.length, 1); assert.equal(eligible.products[0].eligible, true); assert.equal(eligible.store.eligible, true);
    const key = randomUUID(), body = { verifiedOrderItemId: flow.basis.id, rating: 5 };
    const created = await f.post(`/products/${flow.item.id}/reviews`, flow.buyer, body, key).expect(201);
    const receipt = created.body.data as ReviewMutationReceipt;
    assert.deepEqual(Object.keys(receipt).sort(), ["action", "changed", "id", "occurredAt", "status", "type", "version"].sort());
    assert.equal(receipt.version, 0); assert.equal(receipt.status, "PUBLISHED");
    assert.deepEqual((await f.post(`/products/${flow.item.id}/reviews`, flow.buyer, body, key).expect(201)).body, created.body);
    errorCode(await f.post(`/products/${flow.item.id}/reviews`, flow.buyer, { ...body, rating: 4 }, key).expect(409), "IDEMPOTENCY_CONFLICT");
    const store = await f.storeReview(flow, 1);
    const productPage = (await f.publicGet(`/products/${flow.item.id}/reviews`).expect("Cache-Control", "no-store").expect(200)).body.data as ProductReviewPage;
    assert.deepEqual(productPage.summary, { averageRating: 5, reviewCount: 1, distribution: { 1: 0, 2: 0, 3: 0, 4: 0, 5: 1 } });
    const page = (await f.publicGet(`/stores/${flow.seller.store.slug}/reviews`).expect("Cache-Control", "no-store").expect(200)).body.data as StoreReviewPage;
    assert.deepEqual(page.summary, { averageOverallRating: 1, averageCommunicationRating: 4, averageProcessingSpeedRating: 3,
      averageServiceRating: 2, reviewCount: 1, distribution: { 1: 1, 2: 0, 3: 0, 4: 0, 5: 0 } });
    assert.equal(page.items[0]!.id, store.id);
    const beyond = (await f.publicGet(`/products/${flow.item.id}/reviews?page=99`).expect(200)).body.data as ProductReviewPage;
    assert.equal(beyond.items.length, 0); assert.equal(beyond.pagination.totalItems, 1); assert.equal(beyond.summary.reviewCount, 1);
    const publicText = JSON.stringify(productPage);
    for (const forbidden of ["userId", "verifiedOrderItemId", "storeOrderId", "moderationReason", "moderatedByAdminId", "version", "email", "sessionId"])
      assert.equal(publicText.includes(`"${forbidden}"`), false, forbidden);
    assert.equal(await db.notification.count({ where: { entityId: receipt.id, type: "PRODUCT_REVIEW_CREATE" } }), 1);
    assert.equal(await f.businessState(flow.created.checkoutId), frozen);
  });

  test("author no-op, hidden edit, restore, deletion and historical replays preserve state", async () => {
    const flow = await f.purchased(), created = await f.productReview(flow, 1), admin = await f.actor("ADMIN");
    const original = await db.productReview.findUniqueOrThrow({ where: { id: created.id } });
    const noop = (await f.mutate("patch", `/product-reviews/${created.id}`, flow.buyer, { expectedVersion: 0, rating: 1 }).expect(200)).body.data;
    assert.equal(noop.changed, false); assert.equal(noop.version, 0);
    assert.deepEqual((await db.productReview.findUniqueOrThrow({ where: { id: created.id } })).updatedAt, original.updatedAt);
    const hideKey = randomUUID(), hideBody = { type: "PRODUCT_REVIEW", expectedVersion: 0, reason: "Порушення правил" };
    const hidden = await f.post(`/admin/reviews/${created.id}/hide`, admin, hideBody, hideKey).expect(200);
    const edit = (await f.mutate("patch", `/product-reviews/${created.id}`, flow.buyer, { expectedVersion: 1, rating: 4, comment: "Виправлено" }).expect(200)).body.data;
    assert.equal(edit.status, "HIDDEN"); assert.equal(edit.version, 2);
    const row = await db.productReview.findUniqueOrThrow({ where: { id: created.id } });
    assert.equal(row.moderationReason, hideBody.reason); assert.ok(row.editedAt);
    assert.equal((await f.publicGet(`/products/${flow.item.id}/reviews`).expect(200)).body.data.summary.reviewCount, 0);
    await f.post(`/admin/reviews/${created.id}/restore`, admin, { type: "PRODUCT_REVIEW", expectedVersion: 2, reason: "Виправлено" }).expect(200);
    assert.deepEqual((await db.productReview.findUniqueOrThrow({ where: { id: created.id } })).editedAt, row.editedAt);
    assert.equal((await f.publicGet(`/products/${flow.item.id}/reviews`).expect(200)).body.data.summary.averageRating, 4);
    assert.deepEqual((await f.post(`/admin/reviews/${created.id}/hide`, admin, hideBody, hideKey).expect(200)).body, hidden.body);
    errorCode(await f.mutate("patch", `/product-reviews/${created.id}`, flow.buyer, { expectedVersion: 2, rating: 4 }).expect(409), "VERSION_CONFLICT");
    await f.mutate("delete", `/product-reviews/${created.id}`, flow.buyer, { expectedVersion: 3 }).expect(200);
    errorCode(await f.post(`/admin/reviews/${created.id}/restore`, admin, { type: "PRODUCT_REVIEW", expectedVersion: 4, reason: "Не можна" }).expect(409), "STATUS_CONFLICT");
    errorCode(await f.post(`/products/${flow.item.id}/reviews`, flow.buyer, { verifiedOrderItemId: flow.basis.id, rating: 5 }).expect(409), "REVIEW_ALREADY_EXISTS");
    const seller = (await f.get("/seller/reviews?type=PRODUCT_REVIEW", flow.seller.owner).expect(200)).body.data.items as PrivateReview[];
    const tombstone = seller.find(value => value.id === created.id)!;
    assert.equal(tombstone.status, "USER_DELETED"); assert.equal(tombstone.comment, null); assert.equal(tombstone.rating, null);
    const eligibility = (await f.get(`/orders/${flow.order.id}/review-eligibility`, flow.buyer).expect(200)).body.data;
    assert.equal(eligibility.products[0].reason, "USER_DELETED");
    const audit = await db.adminAuditLog.findMany({ where: { entityId: created.id }, orderBy: { createdAt: "asc" } });
    assert.deepEqual(audit.map(value => value.action), ["PRODUCT_REVIEW_HIDE", "PRODUCT_REVIEW_RESTORE"]);
    assert.equal(await db.notification.count({ where: { entityId: created.id } }), 5);
  });

  test("one official reply survives hidden edits and parent suppression; restore cannot bypass parent", async () => {
    const flow = await f.purchased(), review = await f.storeReview(flow), admin = await f.actor("ADMIN"), other = await f.shop();
    errorCode(await f.post("/seller/review-replies", other.owner, { storeReviewId: review.id, content: "Чужа відповідь" }).expect(404), "RESOURCE_NOT_FOUND");
    const reply = (await f.post("/seller/review-replies", flow.seller.owner, { storeReviewId: review.id, content: "Дякуємо" }).expect(201)).body.data;
    errorCode(await f.post("/seller/review-replies", flow.seller.owner, { storeReviewId: review.id, content: "Ще раз" }).expect(409), "REVIEW_REPLY_ALREADY_EXISTS");
    await f.post(`/admin/review-replies/${reply.id}/hide`, admin, { expectedVersion: 0, reason: "Причина" }).expect(200);
    const edited = (await f.mutate("patch", `/seller/review-replies/${reply.id}`, flow.seller.owner, { expectedVersion: 1, content: "Виправлена відповідь" }).expect(200)).body.data;
    assert.equal(edited.status, "HIDDEN");
    await f.post(`/admin/reviews/${review.id}/hide`, admin, { type: "STORE_REVIEW", expectedVersion: 0, reason: "Батьківський відгук приховано" }).expect(200);
    errorCode(await f.post(`/admin/review-replies/${reply.id}/restore`, admin, { expectedVersion: 2, reason: "Не можна" }).expect(409), "STATUS_CONFLICT");
    errorCode(await f.mutate("patch", `/seller/review-replies/${reply.id}`, flow.seller.owner, { expectedVersion: 2, content: "Пізня зміна" }).expect(409), "STATUS_CONFLICT");
    await f.post(`/admin/reviews/${review.id}/restore`, admin, { type: "STORE_REVIEW", expectedVersion: 1, reason: "Можна" }).expect(200);
    let page = (await f.publicGet(`/stores/${flow.seller.store.slug}/reviews`).expect(200)).body.data;
    assert.equal(page.items[0].reply, null);
    await f.post(`/admin/review-replies/${reply.id}/restore`, admin, { expectedVersion: 2, reason: "Виправлено" }).expect(200);
    page = (await f.publicGet(`/stores/${flow.seller.store.slug}/reviews`).expect(200)).body.data;
    assert.equal(page.items[0].reply.content, "Виправлена відповідь");
    assert.equal(await db.notification.count({ where: { entityId: review.id, type: "REVIEW_REPLY_CREATE" } }), 1);
    const list = (await f.get("/admin/reviews?type=REVIEW_REPLY&status=PUBLISHED", admin).expect(200)).body.data.items;
    const item = list.find((value: { id: string }) => value.id === reply.id);
    assert.equal(item.author.id, flow.seller.owner.id); assert.equal(item.parent.id, review.id); assert.equal(item.moderatedByAdminId, admin.id);
    assert.equal((await f.get("/seller/reviews?type=STORE_REVIEW&reply=ABSENT", flow.seller.owner).expect(200)).body.data.pagination.totalItems, 0);
  });

  test("REFUNDED order permits store-only review; cancellation and shipment do not qualify", async () => {
    const flow = await f.purchased({ completed: false }), admin = await f.actor("ADMIN");
    errorCode(await f.post(`/products/${flow.item.id}/reviews`, flow.buyer, { verifiedOrderItemId: flow.basis.id, rating: 5 }).expect(409), "REVIEW_NOT_ELIGIBLE");
    const opened = (await f.post(`/orders/${flow.order.id}/disputes`, flow.buyer, { expectedVersion: flow.order.version,
      reason: "NOT_RECEIVED", description: "Товар не отримано" }).expect(201)).body.data;
    await f.post(`/admin/disputes/${opened.disputeId}/resolve`, admin, { expectedVersion: opened.version,
      decision: "BUYER", returnRequired: false, decisionReason: "Повернення без фізичного товару" }).expect(200);
    await f.storeReview(flow);
    errorCode(await f.post(`/products/${flow.item.id}/reviews`, flow.buyer, { verifiedOrderItemId: flow.basis.id, rating: 5 }).expect(409), "REVIEW_NOT_ELIGIBLE");
    const secondBuyer = await f.actor(), secondProduct = await f.product(flow.seller), checkout = await f.checkout(secondBuyer, [{ product: secondProduct }]);
    const order = checkout.read.storeOrders[0]!;
    await f.post(`/orders/${order.id}/cancel`, secondBuyer, { expectedVersion: order.version, reason: "BUYER_CHANGED_MIND" }).expect(200);
    errorCode(await f.post(`/orders/${order.id}/store-review`, secondBuyer,
      { overallRating: 5, communicationRating: 5, processingSpeedRating: 5, serviceRating: 5 }).expect(409), "REVIEW_NOT_ELIGIBLE");
  });

  test("current scope/auth protects replay and historical writes remain valid behind public gates", async () => {
    const flow = await f.purchased(), foreign = await f.actor(), key = randomUUID(), body = { verifiedOrderItemId: flow.basis.id, rating: 3 };
    errorCode(await f.post(`/products/${flow.item.id}/reviews`, foreign, body).expect(404), "RESOURCE_NOT_FOUND");
    const otherProduct = await f.product(flow.seller);
    errorCode(await f.post(`/products/${otherProduct.id}/reviews`, flow.buyer, body).expect(404), "RESOURCE_NOT_FOUND");
    await db.store.update({ where: { id: flow.seller.store.id }, data: { status: "BLOCKED" } });
    const created = (await f.post(`/products/${flow.item.id}/reviews`, flow.buyer, body, key).expect(201)).body.data;
    await f.publicGet(`/products/${flow.item.id}/reviews`).expect(404);
    await f.publicGet(`/stores/${flow.seller.store.slug}/reviews`).expect(404);
    assert.equal((await f.get("/reviews/mine?type=PRODUCT_REVIEW", flow.buyer).expect(200)).body.data.items[0].id, created.id);
    errorCode(await f.post("/seller/review-replies", flow.seller.owner, { productReviewId: created.id, content: "Відповідь" }).expect(403), "STORE_NOT_ACTIVE");
    await db.user.update({ where: { id: flow.buyer.id }, data: { status: "BLOCKED", blockedAt: new Date(), blockedReason: "Fixture" } });
    errorCode(await f.post(`/products/${flow.item.id}/reviews`, flow.buyer, body, key).expect(403), "ACCOUNT_BLOCKED");
    assert.deepEqual((await f.get("/reviews/mine?type=PRODUCT_REVIEW", flow.buyer).expect(200)).body.data.items[0].actions, []);
    await request(app).post(`/api/v1/products/${flow.item.id}/reviews`).set("Origin", process.env.APP_ORIGIN!).set("Idempotency-Key", randomUUID()).send(body).expect(401);
  });

  test("lifetime create races have one winner and author edit versus hide cannot lose an update", async () => {
    const flow = await f.purchased(), body = { verifiedOrderItemId: flow.basis.id, rating: 5 }, admin = await f.actor("ADMIN");
    const results = await Promise.all([f.post(`/products/${flow.item.id}/reviews`, flow.buyer, body), f.post(`/products/${flow.item.id}/reviews`, flow.buyer, body)]);
    assert.deepEqual(results.map(value => value.status).sort(), [201, 409]);
    errorCode(results.find(value => value.status === 409)!, "REVIEW_ALREADY_EXISTS");
    const id = results.find(value => value.status === 201)!.body.data.id;
    const changed = await Promise.all([f.mutate("patch", `/product-reviews/${id}`, flow.buyer, { expectedVersion: 0, rating: 1 }),
      f.post(`/admin/reviews/${id}/hide`, admin, { type: "PRODUCT_REVIEW", expectedVersion: 0, reason: "Перевірено" })]);
    assert.deepEqual(changed.map(value => value.status).sort(), [200, 409]);
    errorCode(changed.find(value => value.status === 409)!, "VERSION_CONFLICT");
    assert.equal((await db.productReview.findUniqueOrThrow({ where: { id } })).version, 1);
    assert.equal(await db.productReview.count({ where: { userId: flow.buyer.id, productId: flow.item.id } }), 1);
  });

  test("published aggregate truth survives blocked reviewers, edits, hide, restore and deletion", async () => {
    const first = await f.purchased(), second = await f.purchased({ seller: first.seller, item: first.item }), admin = await f.actor("ADMIN");
    const one = await f.productReview(first, 1), five = await f.productReview(second, 5);
    const summary = async () => (await f.publicGet(`/products/${first.item.id}/reviews`).expect(200)).body.data.summary;
    assert.equal((await summary()).averageRating, 3); assert.equal((await summary()).reviewCount, 2);
    await db.user.update({ where: { id: second.buyer.id }, data: { status: "BLOCKED", blockedAt: new Date(), blockedReason: "Fixture" } });
    assert.equal((await summary()).averageRating, 3);
    await f.mutate("patch", `/product-reviews/${one.id}`, first.buyer, { expectedVersion: 0, rating: 4 }).expect(200);
    assert.equal((await summary()).averageRating, 4.5);
    await f.post(`/admin/reviews/${five.id}/hide`, admin, { type: "PRODUCT_REVIEW", expectedVersion: 0, reason: "Причина" }).expect(200);
    assert.equal((await summary()).averageRating, 4); assert.equal((await summary()).reviewCount, 1);
    await f.post(`/admin/reviews/${five.id}/restore`, admin, { type: "PRODUCT_REVIEW", expectedVersion: 1, reason: "Відновлено" }).expect(200);
    await f.mutate("delete", `/product-reviews/${one.id}`, first.buyer, { expectedVersion: 1 }).expect(200);
    assert.equal((await summary()).averageRating, 5);
    await f.post(`/admin/reviews/${five.id}/hide`, admin, { type: "PRODUCT_REVIEW", expectedVersion: 2, reason: "Повторна причина" }).expect(200);
    assert.deepEqual(await summary(), { averageRating: null, reviewCount: 0, distribution: { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 } });
  });

  test("failed critical audit or notification rolls back moderation and same-key recovery commits once", async () => {
    const flow = await f.purchased(), review = await f.productReview(flow), admin = await f.actor("ADMIN");
    for (const target of ["AdminAuditLog", "Notification"] as const) {
      const key = randomUUID(), fault = `review_fault_${randomUUID().replaceAll("-", "")}`;
      const row = await db.productReview.findUniqueOrThrow({ where: { id: review.id } });
      const body = { type: "PRODUCT_REVIEW", expectedVersion: row.version, reason: "Атомарна модерація" };
      const audits = await db.adminAuditLog.count({ where: { entityId: review.id } });
      const notices = await db.notification.count({ where: { entityId: review.id } });
      // Only generated identifiers and this fixture UUID enter DDL; existing guards remain enabled.
      await db.$executeRawUnsafe(`CREATE FUNCTION "${fault}"() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN IF NEW."entityId" = '${review.id}'::uuid THEN RAISE EXCEPTION 'isolated review failure' USING ERRCODE='23514'; END IF; RETURN NEW; END $$`);
      try {
        await db.$executeRawUnsafe(`CREATE TRIGGER "${fault}" BEFORE INSERT ON "${target}" FOR EACH ROW EXECUTE FUNCTION "${fault}"()`);
        await f.post(`/admin/reviews/${review.id}/hide`, admin, body, key).expect(500);
        assert.deepEqual(await db.productReview.findUniqueOrThrow({ where: { id: review.id } }), row);
        assert.equal(await db.adminAuditLog.count({ where: { entityId: review.id } }), audits);
        assert.equal(await db.notification.count({ where: { entityId: review.id } }), notices);
        const claim = await db.idempotencyRecord.findFirstOrThrow({ where: { actorUserId: admin.id, key } });
        assert.equal(claim.status, "PROCESSING"); assert.equal(claim.responseStatus, null);
      } finally {
        await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS "${fault}" ON "${target}"`);
        await db.$executeRawUnsafe(`DROP FUNCTION "${fault}"()`);
      }
      await db.idempotencyRecord.updateMany({ where: { actorUserId: admin.id, key },
        data: { processingStartedAt: new Date(Date.now() - 120000), lockedUntil: new Date(Date.now() - 60000) } });
      const success = await f.post(`/admin/reviews/${review.id}/hide`, admin, body, key).expect(200);
      assert.deepEqual((await f.post(`/admin/reviews/${review.id}/hide`, admin, body, key).expect(200)).body, success.body);
      assert.equal(await db.adminAuditLog.count({ where: { entityId: review.id } }), audits + 1);
      assert.equal(await db.notification.count({ where: { entityId: review.id } }), notices + 2);
      await f.post(`/admin/reviews/${review.id}/restore`, admin,
        { type: "PRODUCT_REVIEW", expectedVersion: row.version + 1, reason: "Повернення до стану тесту" }).expect(200);
    }
  });

  test("maximum versions allow no-op only; current role and session protect cached receipts", async () => {
    const flow = await f.purchased(), review = await f.productReview(flow), admin = await f.actor("ADMIN");
    const key = randomUUID(), body = { type: "PRODUCT_REVIEW", expectedVersion: 0, reason: "Причина" };
    await f.post(`/admin/reviews/${review.id}/hide`, admin, body, key).expect(200);
    await db.user.update({ where: { id: admin.id }, data: { role: "USER" } });
    errorCode(await f.post(`/admin/reviews/${review.id}/hide`, admin, body, key).expect(403), "FORBIDDEN");
    await db.productReview.update({ where: { id: review.id }, data: { version: 2147483647 } });
    const noop = (await f.mutate("patch", `/product-reviews/${review.id}`, flow.buyer, { expectedVersion: 2147483647, rating: 5 }).expect(200)).body.data;
    assert.equal(noop.changed, false); assert.equal(noop.version, 2147483647); assert.equal(noop.status, "HIDDEN");
    const limitKey = randomUUID(), change = { expectedVersion: 2147483647, rating: 1 };
    const failure = await f.mutate("patch", `/product-reviews/${review.id}`, flow.buyer, change, limitKey).expect(409);
    errorCode(failure, "VERSION_LIMIT_REACHED");
    assert.deepEqual((await f.mutate("patch", `/product-reviews/${review.id}`, flow.buyer, change, limitKey).expect(409)).body, failure.body);
    await db.authSession.update({ where: { id: flow.buyer.sessionId }, data: { revokedAt: new Date() } });
    errorCode(await f.mutate("patch", `/product-reviews/${review.id}`, flow.buyer, change, limitKey).expect(401), "SESSION_EXPIRED");
  });
});
