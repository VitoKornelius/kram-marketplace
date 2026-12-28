import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "pg";
import request, { type Response } from "supertest";
import type { AdminReportDetail, CreateReportInput, OwnReport, ReportReceipt, ReportTargetType } from "@marketplace/shared";
import { errorCode, type ResolutionActor } from "./helpers/resolution-fixtures.js";
import { reviewsFixtures } from "./helpers/reviews-fixtures.js";

const testDatabase = process.env.DATABASE_TEST_URL;
if (testDatabase) assert.match(new URL(testDatabase).pathname, /(?:^|[_/-])test(?:ing)?(?:$|[_-])/i, "Reports require an isolated test database");
process.env.DATABASE_URL = testDatabase ?? "postgresql://test:test@127.0.0.1:1/reports_test";
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "reports-integration-only-secret-".repeat(4);
process.env.APP_ORIGIN = "http://localhost:8088";
process.env.LOG_LEVEL = "silent";
const { createApp } = await import("../src/app.js");
const { db } = await import("../src/db.js");
const { signAccess } = await import("../src/auth/crypto.js");
const validation = await import("../src/reports/validation.js");
const app = createApp({ credentialLimit: 1000, mailer: async () => {} });
const f = reviewsFixtures(db, app, signAccess, testDatabase ?? process.env.DATABASE_URL);
const bodyFor = (targetType: ReportTargetType, targetId: string): CreateReportInput => ({ targetType, targetId, reason: "OTHER", description: "Прошу перевірити порушення." });
const create = async (actor: ResolutionActor, type: ReportTargetType, id: string) =>
  (await f.post("/reports", actor, bodyFor(type, id)).expect(201)).body.data as ReportReceipt;
const detail = async (actor: ResolutionActor, id: string) =>
  (await f.get(`/admin/reports/${id}`, actor).expect(200)).body.data as AdminReportDetail;

describe("report wire contract", () => {
  test("six supported targets have exact reason matrices and immutable identity inputs", () => {
    const id = randomUUID(), base = bodyFor("PRODUCT", id);
    for (const targetType of ["PRODUCT", "STORE", "PRODUCT_REVIEW", "STORE_REVIEW", "REVIEW_REPLY", "MESSAGE"])
      assert.equal(validation.createInput.safeParse({ ...base, targetType }).success, true);
    for (const mutation of [{ targetType: "UNKNOWN" }, { reason: "SPAM" }, { targetId: "wrong" }, { description: " " },
      { description: "a\0b" }, { description: "🛒".repeat(2001) }, { status: "OPEN" }, { reporterUserId: id }, { productId: id }, { version: 0 }])
      assert.equal(validation.createInput.safeParse({ ...base, ...mutation }).success, false);
    assert.equal(validation.createInput.parse({ ...base, description: "  <b>plain</b>  " }).description, "<b>plain</b>");
    assert.equal(validation.createInput.safeParse({ ...base, targetType: "STORE", reason: "SPAM" }).success, true);
    assert.equal(validation.createInput.safeParse({ ...base, targetType: "STORE_REVIEW", reason: "FRAUD" }).success, false);
    assert.equal(validation.resolveInput.safeParse({ expectedVersion: 0, expectedTargetVersion: 0, reason: "Причина" }).success, true);
    for (const input of [{ expectedVersion: "0", reason: "x" }, { expectedVersion: -1, reason: "x" },
      { expectedVersion: 0, reason: " " }, { expectedVersion: 0, reason: "x", action: "NO_ACTION" }])
      assert.equal(validation.actionInput.safeParse(input).success, false);
  });
  test("read filters reject coercion, duplicate arrays, unsupported types and incompatible combinations", () => {
    assert.deepEqual(validation.mineInput.parse({}), { page: 1, pageSize: 20 });
    for (const page of ["0", "-1", "1e1", "0x10", " 1", "1 ", "+1", "01", "100001", ["1", "1"], 1])
      assert.equal(validation.adminInput.safeParse({ page }).success, false);
    for (const input of [{ targetId: randomUUID() }, { targetType: "UNKNOWN" }, { status: "CLOSED" }, { pageSize: "101" },
      { targetType: "PRODUCT", reason: "SPAM" }, { publicNumber: "123" }, { orderBy: "createdAt" }])
      assert.equal(validation.adminInput.safeParse(input).success, false);
    assert.equal(validation.mineInput.safeParse({ reporterUserId: randomUUID() }).success, false);
  });
});

describe("report authorization, atomic moderation and replay", { skip: !testDatabase }, () => {
  before(() => f.setup());
  after(async () => { await f.retire(); await db.$disconnect(); });

  test("creation supports all five targets, never changes content or rating, and announces to every active admin", async () => {
    const flow = await f.purchased(), productReview = await f.productReview(flow), storeReview = await f.storeReview(flow);
    const reply = (await f.post("/seller/review-replies", flow.seller.owner, { storeReviewId: storeReview.id, content: "Дякуємо" }).expect(201)).body.data;
    const reporter = await f.actor(), admins = [await f.actor("ADMIN"), await f.actor("ADMIN")];
    const businessBefore = await f.businessState(flow.created.checkoutId);
    const summaryBefore = (await f.publicGet(`/products/${flow.item.id}/reviews`).expect(200)).body.data.summary;
    for (const [type, id] of [["PRODUCT", flow.item.id], ["STORE", flow.seller.store.id], ["PRODUCT_REVIEW", productReview.id],
      ["STORE_REVIEW", storeReview.id], ["REVIEW_REPLY", reply.id]] as const) {
      const receipt = await create(reporter, type, id);
      assert.deepEqual(Object.keys(receipt).sort(), ["id", "publicNumber", "status", "version", "createdAt"].sort());
      assert.equal(receipt.status, "OPEN"); assert.equal(receipt.version, 0); assert.equal(receipt.publicNumber, `R-${receipt.id}`);
      const stored = await db.moderationReport.findUniqueOrThrow({ where: { id: receipt.id } });
      assert.equal(stored.reporterUserId, reporter.id); assert.equal(stored.targetType, type);
      assert.equal(stored.assignedAdminId, null); assert.equal(stored.resolutionAction, null);
      const own = (await f.get(`/reports/${receipt.id}`, reporter).expect(200)).body.data;
      const listed = (await f.get("/reports/mine?pageSize=100", reporter).expect(200)).body.data.items.find((item: { id: string }) => item.id === receipt.id);
      const expectedUrl = type === "PRODUCT" || type === "PRODUCT_REVIEW" ? `/products/${flow.item.id}` :
        `/store/${flow.seller.store.slug}${type === "STORE" ? "" : "/reviews"}`;
      assert.equal(own.target.url, expectedUrl); assert.equal(listed.target.url, expectedUrl);
      for (const admin of admins) assert.equal(await db.notification.count({ where: { recipientUserId: admin.id,
        entityId: receipt.id, type: "REPORT_CREATED", context: "ADMIN" } }), 1);
    }
    assert.equal(await f.businessState(flow.created.checkoutId), businessBefore);
    assert.deepEqual((await f.publicGet(`/products/${flow.item.id}/reviews`).expect(200)).body.data.summary, summaryBefore);
    assert.equal((await db.productReview.findUniqueOrThrow({ where: { id: productReview.id } })).status, "PUBLISHED");
    assert.equal((await db.reviewReply.findUniqueOrThrow({ where: { id: reply.id } })).status, "PUBLISHED");
  });

  test("current public and seller review visibility plus no-self policy protect all target types", async () => {
    const flow = await f.purchased(), review = await f.productReview(flow), storeReview = await f.storeReview(flow), observer = await f.actor();
    const reply = (await f.post("/seller/review-replies", flow.seller.owner, { productReviewId: review.id, content: "Відповідь" }).expect(201)).body.data;
    for (const [actor, type, id] of [[flow.seller.owner, "PRODUCT", flow.item.id], [flow.seller.owner, "STORE", flow.seller.store.id],
      [flow.buyer, "PRODUCT_REVIEW", review.id], [flow.buyer, "STORE_REVIEW", storeReview.id], [flow.seller.owner, "REVIEW_REPLY", reply.id]] as const)
      errorCode(await f.post("/reports", actor, bodyFor(type, id)).expect(404), "RESOURCE_NOT_FOUND");
    await db.product.update({ where: { id: flow.item.id }, data: { publicationStatus: "ARCHIVED" } });
    for (const [type, id] of [["PRODUCT", flow.item.id], ["PRODUCT_REVIEW", review.id], ["REVIEW_REPLY", reply.id]] as const)
      await f.post("/reports", observer, bodyFor(type, id)).expect(404);
    const sellerReport = await create(flow.seller.owner, "PRODUCT_REVIEW", review.id);
    assert.equal(sellerReport.status, "OPEN");
    await db.productReview.update({ where: { id: review.id }, data: { status: "HIDDEN" } });
    await f.post("/reports", observer, bodyFor("PRODUCT_REVIEW", review.id)).expect(404);
    await db.store.update({ where: { id: flow.seller.store.id }, data: { status: "BLOCKED" } });
    await f.post("/reports", flow.seller.owner, bodyFor("STORE_REVIEW", storeReview.id)).expect(404);
    await f.post("/reports", observer, bodyFor("STORE", flow.seller.store.id)).expect(404);
    await f.post("/reports", observer, bodyFor("STORE", randomUUID())).expect(404);
  });

  test("duplicate races and receipts survive visibility changes; rejected reports permit later reporting", async () => {
    const seller = await f.shop(), item = await f.product(seller), reporter = await f.actor(), admin = await f.actor("ADMIN"), body = bodyFor("PRODUCT", item.id);
    const keys = [randomUUID(), randomUUID()];
    const results = await Promise.all(keys.map(key => f.post("/reports", reporter, body, key)));
    assert.deepEqual(results.map(result => result.status).sort(), [201, 409]);
    const successIndex = results.findIndex(result => result.status === 201), success = results[successIndex]!, failure = results[1 - successIndex]!;
    const id = success.body.data.id;
    errorCode(failure, "REPORT_ALREADY_OPEN"); assert.deepEqual(failure.body.error.details, { reportId: id });
    assert.deepEqual((await f.post("/reports", reporter, body, keys[1 - successIndex]).expect(409)).body, failure.body);
    await db.product.update({ where: { id: item.id }, data: { publicationStatus: "ARCHIVED" } });
    assert.deepEqual((await f.post("/reports", reporter, body, keys[successIndex]).expect(201)).body, success.body);
    errorCode(await f.post("/reports", reporter, { ...body, description: "Інше" }, keys[successIndex]).expect(409), "IDEMPOTENCY_CONFLICT");
    const rejectKey = randomUUID(), rejection = { expectedVersion: 0, reason: "Уже перевірено" };
    const rejected = await f.post(`/admin/reports/${id}/reject`, admin, rejection, rejectKey).expect(200);
    assert.deepEqual((await f.post(`/admin/reports/${id}/reject`, admin, rejection, rejectKey).expect(200)).body, rejected.body);
    await db.product.update({ where: { id: item.id }, data: { publicationStatus: "ACTIVE" } });
    assert.notEqual((await create(reporter, "PRODUCT", item.id)).id, id);
    // Failure receipts continue to point to the reporter's original case, without recomputation.
    assert.deepEqual((await f.post("/reports", reporter, body, keys[1 - successIndex]).expect(409)).body, failure.body);
  });

  test("same-key concurrent creation commits only once and all callers can replay its receipt", async () => {
    const seller = await f.shop(), reporter = await f.actor(), key = randomUUID(), body = bodyFor("STORE", seller.store.id);
    const results = await Promise.all([f.post("/reports", reporter, body, key), f.post("/reports", reporter, body, key)]);
    assert.ok(results.some(result => result.status === 201));
    for (const result of results) if (result.status !== 201) {
      assert.equal(result.status, 409); errorCode(result, "IDEMPOTENCY_IN_PROGRESS");
    }
    const replay = await f.post("/reports", reporter, body, key).expect(201);
    for (const result of results) if (result.status === 201) assert.deepEqual(result.body, replay.body);
    assert.equal(await db.moderationReport.count({ where: { reporterUserId: reporter.id, storeId: seller.store.id } }), 1);
    assert.equal(await db.idempotencyRecord.count({ where: { actorUserId: reporter.id, scope: "reports.create", key } }), 1);
  });

  test("creation does not require an active administrator", async () => {
    const seller = await f.shop(), reporter = await f.actor();
    const admins = await db.user.findMany({ where: { role: "ADMIN", status: "ACTIVE" },
      select: { id: true, blockedAt: true, blockedReason: true, blockedByAdminId: true } });
    // The suite owns the isolated DB fixture mutex; preserve every affected field exactly.
    try {
      await db.user.updateMany({ where: { id: { in: admins.map(admin => admin.id) } },
        data: { status: "BLOCKED", blockedAt: new Date(), blockedReason: "No-active-admin fixture" } });
      const report = await create(reporter, "STORE", seller.store.id);
      assert.equal(report.status, "OPEN");
      assert.equal(await db.notification.count({ where: { entityId: report.id, type: "REPORT_CREATED" } }), 0);
    } finally {
      for (const admin of admins) await db.user.update({ where: { id: admin.id }, data: { status: "ACTIVE",
        blockedAt: admin.blockedAt, blockedReason: admin.blockedReason, blockedByAdminId: admin.blockedByAdminId } });
    }
  });

  test("own history remains readable while blocked and omits admin and foreign contact data", async () => {
    const seller = await f.shop(), reporter = await f.actor(), foreign = await f.actor(), admin = await f.actor("ADMIN");
    const receipt = await create(reporter, "STORE", seller.store.id);
    await f.get(`/reports/${receipt.id}`, foreign).expect(404);
    await f.get("/admin/reports", reporter).expect(403);
    await request(app).get(`/api/v1/reports/${receipt.id}`).expect(401);
    await f.post(`/admin/reports/${receipt.id}/take`, admin, { expectedVersion: 0, reason: "Перевіряю" }).expect(200);
    await db.store.update({ where: { id: seller.store.id }, data: { status: "BLOCKED" } });
    await db.user.update({ where: { id: reporter.id }, data: { status: "BLOCKED", blockedAt: new Date(), blockedReason: "Fixture" } });
    const own = (await f.get(`/reports/${receipt.id}`, reporter).expect("Cache-Control", "no-store").expect(200)).body.data as OwnReport;
    assert.equal(own.target.available, false); assert.equal(own.target.url, null); assert.equal(own.target.label, "Об’єкт скарги недоступний");
    for (const key of ["reporterUserId", "assignedAdminId", "reporter", "email", "phone", "metadata", "moderationHistory", "targetState"])
      assert.equal(JSON.stringify(own).includes(`"${key}"`), false, key);
    const list = (await f.get("/reports/mine?pageSize=1", reporter).expect(200)).body.data;
    assert.equal(list.items[0].id, receipt.id); assert.equal(list.total, 1); assert.ok(list.asOf);
    await f.post("/reports", reporter, bodyFor("STORE", seller.store.id)).expect(403);
    for (const url of ["/reports/mine?page=1&page=2", "/reports/mine?search=x", `/reports/${receipt.id}?page=1`]) await f.get(url, reporter).expect(400);
    await f.get(`/admin/reports/${receipt.id}`, admin).send({}).expect(400);
    await f.get(`/admin/reports?targetId=${seller.store.id}`, admin).expect(400);
  });

  test("each target resolves through its own moderation and links exactly one target audit to the report audit", async () => {
    for (const type of ["PRODUCT", "STORE", "PRODUCT_REVIEW", "STORE_REVIEW", "REVIEW_REPLY"] as const) {
      const flow = await f.purchased(), admin = await f.actor("ADMIN"), reporter = await f.actor();
      let id = type === "PRODUCT" ? flow.item.id : flow.seller.store.id;
      if (type === "PRODUCT_REVIEW") id = (await f.productReview(flow)).id;
      if (type === "STORE_REVIEW" || type === "REVIEW_REPLY") {
        id = (await f.storeReview(flow)).id;
        if (type === "REVIEW_REPLY") id = (await f.post("/seller/review-replies", flow.seller.owner, { storeReviewId: id, content: "Відповідь" }).expect(201)).body.data.id;
      }
      const report = await create(reporter, type, id), before = await detail(admin, report.id), key = randomUUID();
      const body = { expectedVersion: 0, expectedTargetVersion: before.targetState!.version, reason: "Порушення підтверджено" };
      const result = await f.post(`/admin/reports/${report.id}/resolve`, admin, body, key).expect(200);
      assert.equal(result.body.data.status, "RESOLVED"); assert.equal(result.body.data.version, 1);
      assert.equal(result.body.data.targetVersion, body.expectedTargetVersion + 1);
      assert.deepEqual((await f.post(`/admin/reports/${report.id}/resolve`, admin, body, key).expect(200)).body, result.body);
      const current = await detail(admin, report.id);
      assert.equal(current.targetState!.status, type === "PRODUCT" || type === "STORE" ? "BLOCKED" : "HIDDEN");
      assert.deepEqual(current.actions, []);
      const audit = await db.adminAuditLog.findFirstOrThrow({ where: { entityId: report.id, action: "REPORT_RESOLVED" } });
      const targetAuditId = (audit.metadata as { targetAuditId: string }).targetAuditId;
      const targetAudit = await db.adminAuditLog.findUniqueOrThrow({ where: { id: targetAuditId } });
      assert.equal(targetAudit.entityId, id); assert.equal(targetAudit.entityType, type);
      assert.equal(await db.notification.count({ where: { recipientUserId: reporter.id, entityId: report.id, type: "REPORT_RESOLVED" } }), 1);
      assert.equal(await db.adminAuditLog.count({ where: { entityId: report.id, action: "REPORT_RESOLVED" } }), 1);
      assert.equal((await f.get(`/reports/${report.id}`, reporter).expect(200)).body.data.resolutionReason, body.reason);
    }
  });

  test("take is not exclusive; changed or already hidden target cannot fake a successful resolution", async () => {
    const flow = await f.purchased(), review = await f.productReview(flow), reporter = await f.actor(), one = await f.actor("ADMIN"), two = await f.actor("ADMIN");
    const report = await create(reporter, "PRODUCT_REVIEW", review.id);
    await f.post(`/admin/reports/${report.id}/take`, one, { expectedVersion: 0, reason: "Беру в роботу" }).expect(200);
    errorCode(await f.post(`/admin/reports/${report.id}/reject`, two, { expectedVersion: 0, reason: "Старий стан" }).expect(409), "VERSION_CONFLICT");
    await f.post(`/admin/reviews/${review.id}/hide`, two, { type: "PRODUCT_REVIEW", expectedVersion: 0, reason: "Окрема модерація" }).expect(200);
    errorCode(await f.post(`/admin/reports/${report.id}/resolve`, two,
      { expectedVersion: 1, expectedTargetVersion: 0, reason: "Застаріла ціль" }).expect(409), "VERSION_CONFLICT");
    errorCode(await f.post(`/admin/reports/${report.id}/resolve`, two,
      { expectedVersion: 1, expectedTargetVersion: 1, reason: "Уже приховано" }).expect(409), "STATUS_CONFLICT");
    assert.equal((await detail(two, report.id)).status, "UNDER_REVIEW");
    assert.equal(await db.adminAuditLog.count({ where: { entityId: report.id, action: "REPORT_RESOLVED" } }), 0);
    await f.post(`/admin/reports/${report.id}/reject`, two, { expectedVersion: 1, reason: "Уже опрацьовано окремо" }).expect(200);
    const row = await db.moderationReport.findUniqueOrThrow({ where: { id: report.id } });
    assert.equal(row.status, "REJECTED"); assert.equal(row.resolutionAction, "NO_ACTION"); assert.ok(row.resolvedAt);
    assert.equal(await db.notification.count({ where: { recipientUserId: reporter.id, entityId: report.id, type: "REPORT_REJECTED" } }), 1);
  });

  test("late report audit or reporter notice failure rolls back target, case, both audits and all notices", async () => {
    for (const table of ["AdminAuditLog", "Notification"] as const) {
      const seller = await f.shop(), item = await f.product(seller), reporter = await f.actor(), admin = await f.actor("ADMIN");
      const report = await create(reporter, "PRODUCT", item.id), state = await detail(admin, report.id), key = randomUUID();
      const body = { expectedVersion: 0, expectedTargetVersion: state.targetState!.version, reason: "Атомарне рішення" };
      const originalTarget = await db.product.findUniqueOrThrow({ where: { id: item.id } });
      const originalReport = await db.moderationReport.findUniqueOrThrow({ where: { id: report.id } });
      const ids = [item.id, report.id], audits = await db.adminAuditLog.count({ where: { entityId: { in: ids } } });
      const notices = await db.notification.count({ where: { entityId: { in: ids } } }), fault = `report_fault_${randomUUID().replaceAll("-", "")}`;
      await db.$executeRawUnsafe(`CREATE FUNCTION "${fault}"() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN IF NEW."entityId" = '${report.id}'::uuid THEN RAISE EXCEPTION 'isolated report failure' USING ERRCODE='23514'; END IF; RETURN NEW; END $$`);
      try {
        await db.$executeRawUnsafe(`CREATE TRIGGER "${fault}" BEFORE INSERT ON "${table}" FOR EACH ROW EXECUTE FUNCTION "${fault}"()`);
        await f.post(`/admin/reports/${report.id}/resolve`, admin, body, key).expect(500);
        assert.deepEqual(await db.product.findUniqueOrThrow({ where: { id: item.id } }), originalTarget);
        assert.deepEqual(await db.moderationReport.findUniqueOrThrow({ where: { id: report.id } }), originalReport);
        assert.equal(await db.productStatusHistory.count({ where: { productId: item.id } }), 0);
        assert.equal(await db.adminAuditLog.count({ where: { entityId: { in: ids } } }), audits);
        assert.equal(await db.notification.count({ where: { entityId: { in: ids } } }), notices);
        const claim = await db.idempotencyRecord.findFirstOrThrow({ where: { actorUserId: admin.id, key } });
        assert.equal(claim.status, "PROCESSING"); assert.equal(claim.responseStatus, null);
      } finally {
        await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS "${fault}" ON "${table}"`);
        await db.$executeRawUnsafe(`DROP FUNCTION "${fault}"()`);
      }
      await db.idempotencyRecord.updateMany({ where: { actorUserId: admin.id, key },
        data: { processingStartedAt: new Date(Date.now() - 120000), lockedUntil: new Date(Date.now() - 60000) } });
      const success = await f.post(`/admin/reports/${report.id}/resolve`, admin, body, key).expect(200);
      assert.deepEqual((await f.post(`/admin/reports/${report.id}/resolve`, admin, body, key).expect(200)).body, success.body);
      assert.equal(await db.adminAuditLog.count({ where: { entityId: { in: ids } } }), audits + 2);
      assert.equal(await db.notification.count({ where: { entityId: { in: ids } } }), notices + 2);
    }
  });

  test("replay always checks current identity and admin role", async () => {
    const seller = await f.shop(), reporter = await f.actor(), admin = await f.actor("ADMIN"), key = randomUUID(), body = bodyFor("STORE", seller.store.id);
    const receipt = (await f.post("/reports", reporter, body, key).expect(201)).body.data;
    const actionKey = randomUUID(), action = { expectedVersion: 0, reason: "Відхилено" };
    await f.post(`/admin/reports/${receipt.id}/reject`, admin, action, actionKey).expect(200);
    await db.user.update({ where: { id: admin.id }, data: { role: "USER" } });
    await f.post(`/admin/reports/${receipt.id}/reject`, admin, action, actionKey).expect(403);
    await db.authSession.update({ where: { id: reporter.sessionId }, data: { revokedAt: new Date() } });
    await f.post("/reports", reporter, body, key).expect(401);
  });

  test("concurrent take and reject preserve one version and one audited outcome", async () => {
    const seller = await f.shop(), reporter = await f.actor(), one = await f.actor("ADMIN"), two = await f.actor("ADMIN");
    const report = await create(reporter, "STORE", seller.store.id);
    const results = await Promise.all([
      f.post(`/admin/reports/${report.id}/take`, one, { expectedVersion: 0, reason: "Беру в роботу" }),
      f.post(`/admin/reports/${report.id}/reject`, two, { expectedVersion: 0, reason: "Порушення не підтверджено" }),
    ]);
    assert.deepEqual(results.map(result => result.status).sort(), [200, 409]);
    errorCode(results.find(result => result.status === 409)!, "VERSION_CONFLICT");
    const row = await db.moderationReport.findUniqueOrThrow({ where: { id: report.id } });
    assert.equal(row.version, 1);
    assert.equal(await db.adminAuditLog.count({ where: { entityId: report.id } }), 1);
    assert.equal((await db.store.findUniqueOrThrow({ where: { id: seller.store.id } })).status, "ACTIVE");
  });

  test("Store and Product resolution reauthenticate the session after waiting for target locks", async () => {
    for (const type of ["STORE", "PRODUCT"] as const) {
      const seller = await f.shop(), product = await f.product(seller), reporter = await f.actor(), admin = await f.actor("ADMIN");
      const report = await create(reporter, type, type === "STORE" ? seller.store.id : product.id), current = await detail(admin, report.id);
      const blocker = new Client({ connectionString: testDatabase! }); await blocker.connect();
      let pending: Promise<Response> | undefined;
      try {
        await blocker.query("BEGIN");
        const blockerPid = (await blocker.query("SELECT pg_backend_pid() AS pid")).rows[0].pid as number;
        await blocker.query('SELECT "id" FROM "Store" WHERE "id" = $1::uuid FOR UPDATE', [seller.store.id]);
        pending = f.post(`/admin/reports/${report.id}/resolve`, admin,
          { expectedVersion: 0, expectedTargetVersion: current.targetState!.version, reason: "Сесія має лишатися чинною" }).then(result => result);
        let waiting = false;
        for (let attempt = 0; attempt < 100 && !waiting; attempt++) {
          waiting = (await blocker.query("SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE $1::integer = ANY(pg_blocking_pids(pid))) AS waiting", [blockerPid])).rows[0].waiting;
          if (!waiting) await delay(20);
        }
        assert.equal(waiting, true, "API reached the held target lock after locking and checking users");
        await db.authSession.update({ where: { id: admin.sessionId }, data: { revokedAt: new Date() } });
        await blocker.query("COMMIT");
        const result = await pending;
        assert.equal(result.status, 401); errorCode(result, "SESSION_EXPIRED");
        assert.equal((await db.moderationReport.findUniqueOrThrow({ where: { id: report.id } })).status, "OPEN");
        assert.equal((await db.store.findUniqueOrThrow({ where: { id: seller.store.id } })).status, "ACTIVE");
        assert.equal((await db.product.findUniqueOrThrow({ where: { id: product.id } })).publicationStatus, "ACTIVE");
        assert.equal(await db.adminAuditLog.count({ where: { entityId: report.id } }), 0);
      } finally {
        await blocker.query("ROLLBACK"); await blocker.end();
        if (pending) await pending;
      }
    }
  });
});
