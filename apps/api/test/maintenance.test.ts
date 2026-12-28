import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, beforeEach, describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import request, { type Response, type Test } from "supertest";
import { errorCode, exact, resolutionDelivery, resolutionFixtures, type ResolutionActor } from "./helpers/resolution-fixtures.js";
import { holdFulfillmentLock, waitForFulfillmentBlock } from "./helpers/fulfillment-fixtures.js";

const database = process.env.DATABASE_TEST_URL;
if (database) assert.match(decodeURIComponent(new URL(database).pathname), /(?:^|[_/-])test(?:ing)?(?:$|[_-])/i,
  "Maintenance fixtures require an explicitly isolated test database");
process.env.DATABASE_URL = database ?? "postgresql://test:test@127.0.0.1:1/maintenance_test";
process.env.NODE_ENV = "test"; process.env.JWT_SECRET = "maintenance-integration-only-".repeat(6);
process.env.APP_ORIGIN = "http://localhost:8088"; process.env.LOG_LEVEL = "silent";
const { createApp } = await import("../src/app.js"), { db } = await import("../src/db.js"), { signAccess } = await import("../src/auth/crypto.js");
const { Prisma } = await import("../src/generated/prisma/client.js");
const { maintenanceModeValue } = await import("../src/platform-settings/maintenance.js");
const { expireCheckoutIfDue } = await import("../src/checkout/expiry.js");
const app = createApp({ credentialLimit: 1000, mailer: async () => {} });
const f = resolutionFixtures(db, app, signAccess, process.env.DATABASE_URL);
function mutate(method: "put" | "patch" | "delete", path: string, actor: ResolutionActor, body: object, key = randomUUID()) {
  return request(app)[method](`/api/v1${path}`).set("Authorization", actor.bearer).set("Origin", process.env.APP_ORIGIN!)
    .set("Idempotency-Key", key).send(body);
}
function toggle(actor: ResolutionActor, value: boolean, expectedVersion: number | null, key = randomUUID()) {
  return mutate("put", "/admin/settings/maintenanceMode", actor, { value, expectedVersion, reason: "Тестова пауза нових покупок" }, key);
}
function start(command: Test): Promise<Response> { return command.timeout({ response: 12_000, deadline: 15_000 }).then(response => response); }
function paused(response: Response) {
  assert.equal(response.status, 503, JSON.stringify(response.body)); errorCode(response, "MAINTENANCE_MODE");
  assert.equal(response.headers["cache-control"], "no-store");
}
async function quote(buyer: ResolutionActor) {
  const cart = (await f.get("/cart", buyer).expect(200)).body.data;
  return (await f.post("/checkout/preview", buyer, { expectedCartVersion: cart.version, delivery: resolutionDelivery }).expect(200)).body.data;
}
async function cartState(buyer: ResolutionActor) {
  return exact(await db.cart.findUnique({ where: { userId: buyer.id }, include: { items: { orderBy: { id: "asc" } } } }));
}
async function admissionLock(pid: number, mode: "ShareLock" | "ExclusiveLock", granted: boolean) {
  const rows = await db.$queryRaw<{ count: number }[]>`SELECT count(*)::integer AS count FROM pg_locks
    WHERE locktype = 'advisory' AND pid = ${pid}::integer AND classid = 15482026::oid AND objid = 6::oid
      AND objsubid = 2 AND mode = ${mode} AND granted = ${granted}`;
  assert.equal(rows[0]!.count, 1, `Backend ${pid} must hold/wait for the canonical ${mode}`);
}

test("maintenance fails closed only for malformed saved values and defaults to false when absent", () => {
  assert.equal(maintenanceModeValue(null), false); assert.equal(maintenanceModeValue(undefined), false);
  assert.equal(maintenanceModeValue({ value: false }), false); assert.equal(maintenanceModeValue({ value: true }), true);
  for (const value of ["false", "true", 0, 1, null, [], { secret: "private-config" }]) assert.equal(maintenanceModeValue({ value }), true);
});

describe("maintenance admission, replay, expiry and existing obligations", { skip: !database, concurrency: false }, () => {
  let original: Awaited<ReturnType<typeof db.platformSetting.findUnique>>;
  // The shared fixture serializes settings-sensitive suites with advisory (42010,1).
  before(async () => { await f.setup(); original = await db.platformSetting.findUnique({ where: { key: "maintenanceMode" } }); });
  beforeEach(async () => { await db.platformSetting.deleteMany({ where: { key: "maintenanceMode" } }); });
  after(async () => {
    try {
      await db.platformSetting.deleteMany({ where: { key: "maintenanceMode" } });
      if (original) await db.platformSetting.create({ data: { ...original, value: original.value === null ? Prisma.JsonNull : original.value } });
    } finally { try { await f.retire(); } finally { await db.$disconnect(); } }
  });

  test("all cart writes, preview/create and both demo outcomes pause without business effects", async () => {
    const admin = await f.actor("ADMIN"), buyer = await f.actor(), seller = await f.shop(), product = await f.product(seller);
    const add = (await f.post("/cart/items", buyer, { productId: product.id, variantId: null, quantity: 1 }).expect(201)).body.data;
    const preview = await quote(buyer), beforeCart = await cartState(buyer);
    const pendingBuyer = await f.actor(), pending = await f.checkout(pendingBuyer, [{ product }], false);
    const retryBuyer = await f.actor(), retry = await f.checkout(retryBuyer, [{ product }], false);
    await f.post(`/payments/${retry.created.paymentId}/confirm-demo`, retryBuyer, { outcome: "FAILURE" }).expect(200);
    const beforePending = await f.businessState(pending.created.checkoutId), beforeRetry = await f.businessState(retry.created.checkoutId);
    const beforeStock = await f.stock([product]), beforeQuotes = await db.checkoutQuote.count({ where: { buyerId: buyer.id } });
    await toggle(admin, true, null).expect(200);
    for (const operation of [
      f.post("/cart/items", buyer, { productId: product.id, variantId: null, quantity: 1 }),
      mutate("patch", `/cart/items/${add.itemId}`, buyer, { quantity: 2, expectedVersion: add.version }),
      mutate("delete", `/cart/items/${add.itemId}`, buyer, { expectedVersion: add.version }),
      ...[true, false].map(isSelected => mutate("patch", "/cart/selection", buyer, { cartItemIds: [add.itemId], isSelected, expectedVersion: add.version })),
      f.post("/checkout/preview", buyer, { expectedCartVersion: add.version, delivery: resolutionDelivery }),
      f.post("/checkouts", buyer, { quoteId: preview.quoteId, quoteToken: preview.quoteToken }),
      f.post(`/checkouts/${retry.created.checkoutId}/payments`, retryBuyer, {}),
      ...["SUCCESS", "FAILURE"].map(outcome => f.post(`/payments/${pending.created.paymentId}/confirm-demo`, pendingBuyer, { outcome })),
    ]) paused(await operation);
    assert.equal(await cartState(buyer), beforeCart); assert.equal(await f.stock([product]), beforeStock);
    assert.equal(await f.businessState(pending.created.checkoutId), beforePending); assert.equal(await f.businessState(retry.created.checkoutId), beforeRetry);
    assert.equal(await db.checkoutQuote.count({ where: { buyerId: buyer.id } }), beforeQuotes);
    assert.equal(await db.checkoutOrder.count({ where: { buyerId: buyer.id } }), 0);
    assert.equal((await request(app).get("/api/v1/platform-info").expect(200)).body.data.maintenanceMode, true);
    for (const path of ["/health", "/ready", "/products"]) await request(app).get(`/api/v1${path}`).expect(200);
    for (const path of ["/cart", "/auth/me"]) await f.get(path, buyer).expect(200);
    await f.get(`/checkouts/${pending.created.checkoutId}`, pendingBuyer).expect(200);
    await f.get(`/payments/${pending.created.paymentId}`, pendingBuyer).expect(200);
    await f.get("/admin/settings", admin).expect(200);
    const emptyBuyer = await f.actor(); assert.equal((await f.get("/cart", emptyBuyer).expect(200)).body.data.lineCount, 0);
  });

  test("503 preserves key/hash, rejects changed payload and retries immediately after disable", async () => {
    const admin = await f.actor("ADMIN"), buyer = await f.actor(), seller = await f.shop(), product = await f.product(seller);
    const key = randomUUID(), body = { productId: product.id, variantId: null, quantity: 1 };
    await toggle(admin, true, null).expect(200); paused(await f.post("/cart/items", buyer, body, key));
    const claim = await db.idempotencyRecord.findFirstOrThrow({ where: { actorUserId: buyer.id, scope: "CART_ADD", key } });
    assert.equal(claim.status, "PROCESSING"); assert.equal(claim.responseStatus, null);
    errorCode(await f.post("/cart/items", buyer, { ...body, quantity: 2 }, key).expect(409), "IDEMPOTENCY_CONFLICT");
    paused(await f.post("/cart/items", buyer, body, key));
    const retried = await db.idempotencyRecord.findUniqueOrThrow({ where: { id: claim.id } });
    assert.equal(retried.requestHash, claim.requestHash); assert.equal(retried.key, claim.key);
    await toggle(admin, false, 1).expect(200);
    const created = await f.post("/cart/items", buyer, body, key).expect(201);
    const saved = await db.idempotencyRecord.findUniqueOrThrow({ where: { id: claim.id } });
    assert.equal(saved.status, "SUCCEEDED"); assert.equal(saved.requestHash, claim.requestHash);
    await toggle(admin, true, 2).expect(200);
    assert.deepEqual((await f.post("/cart/items", buyer, body, key).expect(201)).body, created.body);
    assert.equal(await db.cartItem.count({ where: { cart: { userId: buyer.id } } }), 1);
    await db.authSession.update({ where: { id: buyer.sessionId }, data: { revokedAt: new Date() } });
    await f.post("/cart/items", buyer, body, key).expect(401);
  });

  test("recorded create, failure, retry and capture receipts replay during pause", async () => {
    const admin = await f.actor("ADMIN"), buyer = await f.actor(), seller = await f.shop(), product = await f.product(seller);
    await f.post("/cart/items", buyer, { productId: product.id, variantId: null, quantity: 1 }).expect(201);
    const preview = await quote(buyer), createKey = randomUUID(), createBody = { quoteId: preview.quoteId, quoteToken: preview.quoteToken };
    const created = await f.post("/checkouts", buyer, createBody, createKey).expect(201);
    const { checkoutId, paymentId } = created.body.data, failureKey = randomUUID(), retryKey = randomUUID(), captureKey = randomUUID();
    const failure = await f.post(`/payments/${paymentId}/confirm-demo`, buyer, { outcome: "FAILURE" }, failureKey).expect(200);
    const retried = await f.post(`/checkouts/${checkoutId}/payments`, buyer, {}, retryKey).expect(201);
    const capturePath = `/payments/${retried.body.data.paymentId}/confirm-demo`;
    const captured = await f.post(capturePath, buyer, { outcome: "SUCCESS" }, captureKey).expect(200);
    await toggle(admin, true, null).expect(200); const frozen = await f.businessState(checkoutId), stock = await f.stock([product]);
    for (const [operation, receipt] of [
      [f.post("/checkouts", buyer, createBody, createKey), created],
      [f.post(`/payments/${paymentId}/confirm-demo`, buyer, { outcome: "FAILURE" }, failureKey), failure],
      [f.post(`/checkouts/${checkoutId}/payments`, buyer, {}, retryKey), retried],
      [f.post(capturePath, buyer, { outcome: "SUCCESS" }, captureKey), captured],
    ] as const) assert.deepEqual((await operation.expect(receipt.status)).body, receipt.body);
    errorCode(await f.post(capturePath, buyer, { outcome: "FAILURE" }, captureKey).expect(409), "IDEMPOTENCY_CONFLICT");
    assert.equal(await f.businessState(checkoutId), frozen); assert.equal(await f.stock([product]), stock);
  });

  test("malformed maintenance is private, fail-closed and repairable through audited CAS", async () => {
    const admin = await f.actor("ADMIN"), buyer = await f.actor(), seller = await f.shop(), product = await f.product(seller);
    const row = await db.platformSetting.create({ data: { key: "maintenanceMode", value: { private: "DO_NOT_EXPOSE" }, version: 7, updatedByAdminId: admin.id } });
    const page = (await f.get("/admin/settings", admin).expect(200)).body;
    const descriptor = page.data.items.find((item: { key: string }) => item.key === "maintenanceMode");
    assert.equal(descriptor.value, null); assert.equal(descriptor.invalid, true); assert.equal(descriptor.version, 7);
    assert.equal(JSON.stringify(page).includes("DO_NOT_EXPOSE"), false);
    const publicInfo = (await request(app).get("/api/v1/platform-info").expect(200)).body;
    assert.equal(publicInfo.data.maintenanceMode, true); assert.equal(JSON.stringify(publicInfo).includes("DO_NOT_EXPOSE"), false);
    const key = randomUUID(), body = { productId: product.id, variantId: null, quantity: 1 };
    paused(await f.post("/cart/items", buyer, body, key));
    errorCode(await toggle(admin, false, 6).expect(409), "VERSION_CONFLICT");
    const repaired = (await toggle(admin, false, 7).expect(200)).body.data;
    assert.equal(repaired.setting.version, 8); assert.equal(repaired.setting.invalid, false); assert.equal(repaired.setting.value, false);
    assert.equal(await db.adminAuditLog.count({ where: { entityId: row.id, action: "PLATFORM_SETTING_UPDATED" } }), 1);
    await f.post("/cart/items", buyer, body, key).expect(201);
  });

  test("admitted capture retains its shared lock until commit and absent-key enable waits", async () => {
    const admin = await f.actor("ADMIN"), buyer = await f.actor(), seller = await f.shop(), product = await f.product(seller);
    const pending = await f.checkout(buyer, [{ product }], false), before = await f.businessState(pending.created.checkoutId);
    const barrier = await holdFulfillmentLock(db, tx => tx.$queryRaw`SELECT id FROM "CheckoutOrder" WHERE id = ${pending.created.checkoutId}::uuid FOR UPDATE`);
    const capture = start(f.post(`/payments/${pending.created.paymentId}/confirm-demo`, buyer, { outcome: "SUCCESS" }));
    let enable: Promise<Response> | undefined;
    try {
      const [capturePid] = await waitForFulfillmentBlock(db, barrier.pid); assert.ok(capturePid);
      await admissionLock(capturePid, "ShareLock", true);
      enable = start(toggle(admin, true, null));
      const [togglePid] = await waitForFulfillmentBlock(db, capturePid); assert.ok(togglePid);
      await admissionLock(togglePid, "ExclusiveLock", false);
      assert.equal(await db.platformSetting.findUnique({ where: { key: "maintenanceMode" } }), null);
      assert.equal(await f.businessState(pending.created.checkoutId), before);
    } finally { barrier.release(); try { await barrier.done; } finally { await Promise.allSettled([capture, ...(enable ? [enable] : [])]); } }
    assert.ok(enable); assert.equal((await capture).status, 200); assert.equal((await enable).status, 200);
    assert.equal((await db.checkoutOrder.findUniqueOrThrow({ where: { id: pending.created.checkoutId } })).status, "PAID");
    assert.equal(await db.paymentAllocation.count({ where: { checkoutOrderId: pending.created.checkoutId } }), 1);
    assert.equal((await db.product.findUniqueOrThrow({ where: { id: product.id } })).stockQuantity, 19);
    paused(await f.post("/cart/items", buyer, { productId: product.id, variantId: null, quantity: 1 }));
  });

  test("absent-key toggle takes exclusive admission before insert and a queued capture sees committed enable", async () => {
    const admin = await f.actor("ADMIN"), buyer = await f.actor(), seller = await f.shop(), product = await f.product(seller);
    const pending = await f.checkout(buyer, [{ product }], false), before = await f.businessState(pending.created.checkoutId);
    const stock = await f.stock([product]), cart = await cartState(buyer);
    // SHARE permits the absent-row SELECT but blocks INSERT's RowExclusiveLock.
    const barrier = await holdFulfillmentLock(db, tx => tx.$executeRaw`LOCK TABLE "PlatformSetting" IN SHARE MODE`);
    const enable = start(toggle(admin, true, null)); let capture: Promise<Response> | undefined;
    try {
      const [togglePid] = await waitForFulfillmentBlock(db, barrier.pid); assert.ok(togglePid);
      await admissionLock(togglePid, "ExclusiveLock", true);
      capture = start(f.post(`/payments/${pending.created.paymentId}/confirm-demo`, buyer, { outcome: "SUCCESS" }));
      const [capturePid] = await waitForFulfillmentBlock(db, togglePid); assert.ok(capturePid);
      await admissionLock(capturePid, "ShareLock", false);
      assert.equal(await db.platformSetting.findUnique({ where: { key: "maintenanceMode" } }), null);
      assert.equal(await f.businessState(pending.created.checkoutId), before);
    } finally { barrier.release(); try { await barrier.done; } finally { await Promise.allSettled([enable, ...(capture ? [capture] : [])]); } }
    assert.ok(capture); assert.equal((await enable).status, 200); paused(await capture);
    assert.equal(await f.businessState(pending.created.checkoutId), before); assert.equal(await f.stock([product]), stock); assert.equal(await cartState(buyer), cart);
  });

  test("admin who is both buyer and store owner serializes capture and toggle without lock inversion", async () => {
    const admin = await f.actor("ADMIN"), seller = await f.shop(admin), product = await f.product(seller);
    const pending = await f.checkout(admin, [{ product }], false);
    const barrier = await holdFulfillmentLock(db, tx => tx.$queryRaw`SELECT id FROM "CheckoutOrder" WHERE id = ${pending.created.checkoutId}::uuid FOR UPDATE`);
    const capture = start(f.post(`/payments/${pending.created.paymentId}/confirm-demo`, admin, { outcome: "SUCCESS" }));
    let enable: Promise<Response> | undefined;
    try {
      const [capturePid] = await waitForFulfillmentBlock(db, barrier.pid); assert.ok(capturePid);
      await admissionLock(capturePid, "ShareLock", true);
      enable = start(toggle(admin, true, null));
      await waitForFulfillmentBlock(db, capturePid);
    } finally { barrier.release(); try { await barrier.done; } finally { await Promise.allSettled([capture, ...(enable ? [enable] : [])]); } }
    assert.ok(enable); assert.equal((await capture).status, 200); assert.equal((await enable).status, 200);
    assert.equal((await db.checkoutOrder.findUniqueOrThrow({ where: { id: pending.created.checkoutId } })).status, "PAID");
  });

  for (const action of ["SUCCESS", "FAILURE", "RETRY"] as const)
    test(`${action} waiting on a checkout during maintenance commits due expiry before 503, even with a worker`, async () => {
      const admin = await f.actor("ADMIN"), buyer = await f.actor(), seller = await f.shop(), product = await f.product(seller);
      const pending = await f.checkout(buyer, [{ product }], false);
      if (action === "RETRY") await f.post(`/payments/${pending.created.paymentId}/confirm-demo`, buyer, { outcome: "FAILURE" }).expect(200);
      await toggle(admin, true, null).expect(200);
      const stock = await f.stock([product]), cart = await cartState(buyer), key = randomUUID();
      const path = action === "RETRY" ? `/checkouts/${pending.created.checkoutId}/payments` : `/payments/${pending.created.paymentId}/confirm-demo`;
      const body = action === "RETRY" ? {} : { outcome: action };
      const barrier = await holdFulfillmentLock(db,
        tx => tx.$queryRaw`SELECT id FROM "CheckoutOrder" WHERE id = ${pending.created.checkoutId}::uuid FOR UPDATE`,
        tx => tx.$executeRaw`UPDATE "CheckoutOrder" SET "expiresAt" = clock_timestamp() - interval '1 millisecond' WHERE id = ${pending.created.checkoutId}::uuid`);
      const operation = start(f.post(path, buyer, body, key)); let worker: Promise<boolean> | undefined;
      try {
        const [pid] = await waitForFulfillmentBlock(db, barrier.pid); assert.ok(pid); await admissionLock(pid, "ShareLock", true);
        worker = expireCheckoutIfDue(pending.created.checkoutId); await waitForFulfillmentBlock(db, barrier.pid, 2);
      } finally { barrier.release(); try { await barrier.done; } finally { await Promise.allSettled([operation, ...(worker ? [worker] : [])]); } }
      const expired = await operation; assert.equal(expired.status, 409); errorCode(expired, "CHECKOUT_EXPIRED");
      assert.ok(worker); assert.equal(await worker, true);
      assert.deepEqual((await f.post(path, buyer, body, key).expect(409)).body, expired.body);
      assert.equal((await db.checkoutOrder.findUniqueOrThrow({ where: { id: pending.created.checkoutId } })).status, "EXPIRED");
      assert.equal((await db.payment.findUniqueOrThrow({ where: { id: pending.created.paymentId } })).status, action === "RETRY" ? "FAILED" : "CANCELLED");
      assert.equal(await db.paymentAllocation.count({ where: { checkoutOrderId: pending.created.checkoutId } }), 0);
      assert.equal(await db.notification.count({ where: { entityId: pending.created.checkoutId, type: "CHECKOUT_EXPIRED" } }), 1);
      assert.equal(await db.orderStatusHistory.count({ where: { storeOrderId: pending.read.storeOrders[0]!.id, toStatus: "EXPIRED" } }), 1);
      assert.equal(await f.stock([product]), stock); assert.equal(await cartState(buyer), cart);
    });

  test("already admitted capture rechecks real time after catalog wait while toggle is queued", async () => {
    const admin = await f.actor("ADMIN"), buyer = await f.actor(), seller = await f.shop(), product = await f.product(seller);
    const pending = await f.checkout(buyer, [{ product }], false), stock = await f.stock([product]);
    await db.$executeRaw`UPDATE "CheckoutOrder" SET "expiresAt" = clock_timestamp() + interval '3 seconds' WHERE id = ${pending.created.checkoutId}::uuid`;
    const barrier = await holdFulfillmentLock(db,
      tx => tx.$queryRaw`SELECT id FROM "Product" WHERE id = ${product.id}::uuid FOR UPDATE`);
    const capture = start(f.post(`/payments/${pending.created.paymentId}/confirm-demo`, buyer, { outcome: "SUCCESS" }));
    let enable: Promise<Response> | undefined;
    try {
      const [capturePid] = await waitForFulfillmentBlock(db, barrier.pid); assert.ok(capturePid);
      await admissionLock(capturePid, "ShareLock", true);
      enable = start(toggle(admin, true, null)); await waitForFulfillmentBlock(db, capturePid);
      const deadline = Date.now() + 5_000;
      while (true) {
        const [row] = await db.$queryRaw<{ due: boolean }[]>`SELECT clock_timestamp() >= "expiresAt" AS due FROM "CheckoutOrder" WHERE id = ${pending.created.checkoutId}::uuid`;
        if (row!.due) break;
        assert.ok(Date.now() < deadline, "The database clock must reach the checkout deadline while capture is blocked");
        await delay(25);
      }
    } finally { barrier.release(); try { await barrier.done; } finally { await Promise.allSettled([capture, ...(enable ? [enable] : [])]); } }
    assert.ok(enable); assert.equal((await enable).status, 200);
    const expired = await capture; assert.equal(expired.status, 409); errorCode(expired, "CHECKOUT_EXPIRED");
    assert.equal((await db.checkoutOrder.findUniqueOrThrow({ where: { id: pending.created.checkoutId } })).status, "EXPIRED");
    assert.equal(await f.stock([product]), stock);
    assert.equal(await db.paymentAllocation.count({ where: { checkoutOrderId: pending.created.checkoutId } }), 0);
  });

  test("fulfillment, receipt, cancel/refund, dispute/evidence and physical returns remain available", async () => {
    const admin = await f.actor("ADMIN"), buyer = await f.actor(), seller = await f.shop(), product = await f.product(seller);
    const paid = [];
    for (let index = 0; index < 4; index++) paid.push(await f.checkout(buyer, [{ product }]));
    const [complete, cancel, dispute, returned] = paid.map(flow => flow.read.storeOrders[0]!);
    assert.ok(complete && cancel && dispute && returned);
    await toggle(admin, true, null).expect(200);

    const shippedVersion = await f.advance(seller.owner, complete.id, complete.version, "SHIPPED");
    const received = (await f.post(`/orders/${complete.id}/confirm-receipt`, buyer, { expectedVersion: shippedVersion, acknowledged: true }).expect(200)).body.data;
    assert.equal(received.status, "COMPLETED");
    assert.equal((await db.paymentAllocation.findUniqueOrThrow({ where: { storeOrderId: complete.id } })).status, "RELEASED");

    await f.post(`/orders/${cancel.id}/cancel`, buyer, { expectedVersion: cancel.version, reason: "BUYER_CHANGED_MIND" }).expect(200);
    assert.equal((await db.paymentAllocation.findUniqueOrThrow({ where: { storeOrderId: cancel.id } })).status, "REFUNDED");

    const disputedVersion = await f.advance(seller.owner, dispute.id, dispute.version, "SHIPPED");
    const opened = (await f.post(`/orders/${dispute.id}/disputes`, buyer, { expectedVersion: disputedVersion,
      reason: "NOT_RECEIVED", description: "Потрібна перевірка вже оплаченої покупки." }).expect(201)).body.data;
    const evidence = (await f.post(`/disputes/${opened.disputeId}/evidence`, buyer,
      { expectedVersion: opened.version, description: "Доказ надано під час паузи нових покупок." }).expect(201)).body.data;
    await f.post(`/admin/disputes/${opened.disputeId}/resolve`, admin, { expectedVersion: evidence.version,
      decision: "BUYER", returnRequired: false, decisionReason: "Повернення коштів за наданим доказом." }).expect(200);
    assert.equal((await db.paymentAllocation.findUniqueOrThrow({ where: { storeOrderId: dispute.id } })).status, "REFUNDED");

    const returnVersion = await f.advance(seller.owner, returned.id, returned.version, "SHIPPED");
    let row = (await f.post(`/orders/${returned.id}/returns`, buyer,
      { expectedVersion: returnVersion, reason: "WRONG_ITEM", comment: "Отримано інший товар." }).expect(201)).body.data;
    row = (await f.post(`/seller/returns/${row.returnId}/approve`, seller.owner,
      { expectedVersion: row.version, decisionReason: "Повернення погоджено." }).expect(200)).body.data;
    row = (await f.post(`/returns/${row.returnId}/ship`, buyer,
      { expectedVersion: row.version, returnCarrier: "Тестовий перевізник", returnTrackingNumber: randomUUID() }).expect(200)).body.data;
    const refunded = (await f.post(`/seller/returns/${row.returnId}/receive-and-refund`, seller.owner,
      { expectedVersion: row.version, restockDecision: "RESTOCK", reason: "Товар отримано та перевірено." }).expect(200)).body.data;
    assert.equal(refunded.status, "REFUNDED");
    assert.equal((await db.paymentAllocation.findUniqueOrThrow({ where: { storeOrderId: returned.id } })).status, "REFUNDED");
    assert.equal(await db.inventoryMovement.count({ where: { orderItem: { storeOrderId: returned.id }, reason: "RETURN_RESTOCK" } }), 1);

    const currentProduct = await db.product.findUniqueOrThrow({ where: { id: product.id } });
    await f.post("/seller/inventory/adjustments", seller.owner, { productId: product.id,
      expectedVersion: currentProduct.version, quantityDelta: 1, reason: "Підготовка залишку під час паузи покупок." }).expect(200);
    assert.equal((await db.product.findUniqueOrThrow({ where: { id: product.id } })).stockQuantity, currentProduct.stockQuantity! + 1);
    assert.equal((await request(app).get("/api/v1/platform-info").expect(200)).body.data.maintenanceMode, true);
  });
});
