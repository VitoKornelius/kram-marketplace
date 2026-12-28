import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, describe, test } from "node:test";
import { Client } from "pg";
import request from "supertest";
import type { Prisma } from "../src/generated/prisma/client.js";
import { poolForTests } from "./helpers/db-fixtures.js";
import { analyticsFixtures, analyticsInsertFault, isolatedAnalyticsDatabase, seedAnalyticsEvent,
  type AnalyticsActor } from "./helpers/analytics-events-fixtures.js";
import { holdFulfillmentLock, waitForFulfillmentBlock } from "./helpers/fulfillment-fixtures.js";

const testDatabase = isolatedAnalyticsDatabase();
process.env.DATABASE_URL = testDatabase ?? "postgresql://test:test@127.0.0.1:1/analytics_events_test";
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "independent-analytics-events-secret-".repeat(4);
process.env.APP_ORIGIN = "http://localhost:8088";
process.env.COOKIE_SECURE = "false";
process.env.LOG_LEVEL = "silent";
const { createApp } = await import("../src/app.js");
const { db } = await import("../src/db.js");
const { signAccess } = await import("../src/auth/crypto.js");
const f = analyticsFixtures(db, signAccess), pool = poolForTests();
const origin = process.env.APP_ORIGIN, endpoint = "/api/v1/analytics/views";
const application = () => createApp({ credentialLimit: 1000, mailer: async () => {} });
type App = ReturnType<typeof application>;
function view(app: App, body: object, actor?: AnalyticsActor, cookie?: string) {
  const req = request(app).post(endpoint).set("Origin", origin);
  if (actor) req.set("Authorization", actor.bearer);
  if (cookie) req.set("Cookie", cookie);
  return req.send(body);
}
function cookieFrom(response: { headers: Record<string, unknown> }) {
  const values = response.headers["set-cookie"] as string[] | undefined;
  const cookie = values?.find(value => value.startsWith("marketplace_analytics_session="));
  assert.ok(cookie); return { raw: cookie, pair: cookie.split(";")[0]! };
}
function send(app: App, method: "post" | "patch" | "delete", path: string, actor: AnalyticsActor, body: object, key = randomUUID()) {
  return request(app)[method](`/api/v1${path}`).set("Origin", origin).set("Authorization", actor.bearer)
    .set("Idempotency-Key", key).send(body);
}
const add = (app: App, actor: AnalyticsActor, productId: string, quantity = 1, key = randomUUID()) =>
  send(app, "post", "/cart/items", actor, { productId, variantId: null, quantity }, key);
const events = (storeId: string) => db.analyticsEvent.findMany({ where: { storeId }, orderBy: { id: "asc" } });
const cart = (actor: AnalyticsActor) => db.cart.findUniqueOrThrow({ where: { userId: actor.id }, include: { items: { orderBy: { id: "asc" } } } });
function inProgress(response: request.Response) {
  const diagnostic = JSON.stringify({ status: response.status, code: response.body.error?.code });
  assert.equal(response.status, 409, diagnostic);
  assert.equal(response.body.error?.code, "IDEMPOTENCY_IN_PROGRESS", diagnostic);
  assert.equal(response.headers["retry-after"], "1");
  assert.equal(response.headers["cache-control"], "no-store");
}
function concurrentReceipt(responses: request.Response[], successStatus: 200 | 201) {
  const diagnostic = JSON.stringify(responses.map(response => ({ status: response.status, code: response.body.error?.code })));
  const committed = responses.find(response => response.status === successStatus);
  assert.ok(committed, diagnostic);
  for (const response of responses) {
    if (response.status === successStatus) assert.deepEqual(response.body, committed.body);
    else inProgress(response);
  }
  return committed;
}
/** Unknown infrastructure failures leave a 60-second PROCESSING claim by contract.
 * Advance only this failed fixture's lease, with all database guards enabled.
 * HTTP recovery and exact receipt replay are then exercised with the original key.
 */
async function expireFixtureLease(actor: AnalyticsActor, key: string) {
  assert.ok(testDatabase);
  const database = await pool!.query<{ name: string }>("SELECT current_database() AS name");
  assert.equal(database.rows[0]!.name, decodeURIComponent(new URL(testDatabase).pathname.slice(1)));
  const claim = await db.idempotencyRecord.findFirstOrThrow({ where: { actorUserId: actor.id, key } });
  assert.equal(claim.status, "PROCESSING"); assert.equal(claim.completedAt, null); assert.equal(claim.responseBody, null);
  const expired = await pool!.query(`UPDATE "IdempotencyRecord"
    SET "processingStartedAt" = clock_timestamp() - interval '61 seconds', "lockedUntil" = clock_timestamp() - interval '1 second'
    WHERE id = $1 AND "actorUserId" = $2 AND key = $3 AND status = 'PROCESSING'`, [claim.id, actor.id, key]);
  assert.equal(expired.rowCount, 1);
}
const delivery = { recipientFirstName: "Олена", recipientLastName: "Тестова", recipientPhone: "+380501234567",
  recipientEmail: "analytics-fixture@example.invalid", city: "Київ", deliveryMethod: "BRANCH",
  requestedCarrier: "Fixture carrier", branchNumber: "12", addressLine: null, postalCode: null, deliveryNote: null };

describe("analytics events independent HTTP and committed database", { skip: !testDatabase, concurrency: false }, () => {
  test("strict request union rejects forged attribution, commerce types, malformed and oversized JSON with no-store", async () => {
    const app = application(), shop = await f.shop(), product = await f.product(shop);
    const base = { eventType: "PRODUCT_VIEW", productId: product.id };
    const invalid = [null, [], {}, { ...base, productId: "not-a-uuid" }, { ...base, variantId: null },
      ...["ADD_TO_CART", "CHECKOUT_STARTED", "PAYMENT_PAID", "product_view"].map(eventType => ({ ...base, eventType })),
      ...Object.entries({ storeId: shop.store.id, userId: randomUUID(), sessionId: randomUUID(), source: "PUBLIC_VIEW",
        occurredAt: "2026-01-01T00:00:00Z", receivedAt: "2026-01-01T00:00:00Z", deduplicationKey: "forged",
        metadata: { pagePath: "/secret?email=private@example.invalid" }, pagePath: "/forged", referrer: "https://private.invalid" })
        .map(([key, value]) => ({ ...base, [key]: value })),
      { eventType: "STORE_VIEW", storeId: shop.store.id, productId: product.id }];
    for (const body of invalid) {
      const response = await request(app).post(endpoint).set("Origin", origin).set("Content-Type", "application/json").send(JSON.stringify(body));
      assert.equal(response.status, 400, JSON.stringify(body)); assert.equal(response.headers["cache-control"], "no-store");
    }
    for (const [url, body, status] of [[endpoint, "{broken", 400], [endpoint, JSON.stringify({ ...base, metadata: "x".repeat(3000) }), 413],
      [`${endpoint}?userId=${randomUUID()}`, JSON.stringify(base), 400]] as const) {
      const response = await request(app).post(url).set("Origin", origin).set("Content-Type", "application/json").send(body);
      assert.equal(response.status, status); assert.equal(response.headers["cache-control"], "no-store");
    }
    for (const badOrigin of [undefined, "http://localhost:8088.evil.invalid", "https://localhost:8088", "null"]) {
      const req = request(app).post(endpoint); if (badOrigin) req.set("Origin", badOrigin);
      const response = await req.send(base).expect(403); assert.equal(response.headers["cache-control"], "no-store");
    }
    await request(app).post(endpoint).set("Origin", origin).type("text").send(JSON.stringify(base)).expect(415);
    assert.deepEqual(await events(shop.store.id), []);
  });

  test("guest identity is signed, private, reused, replaced after tampering/expiry; login uses a distinct verified session", async t => {
    const app = application(), shop = await f.shop(), product = await f.product(shop), buyer = await f.actor();
    const body = { eventType: "PRODUCT_VIEW", productId: product.id };
    const response = await view(app, body).set("Referer", "https://secret.invalid/path?email=hidden#token")
      .set("User-Agent", "secret-user-agent").set("X-Forwarded-For", "203.0.113.99").expect(200);
    assert.deepEqual(response.body, { data: { accepted: true } }); assert.equal(response.headers["cache-control"], "no-store");
    const guestCookie = cookieFrom(response);
    for (const flag of ["HttpOnly", "SameSite=Lax", "Path=/api/v1/analytics", "Max-Age=2592000"]) assert.ok(guestCookie.raw.includes(flag));
    assert.equal(guestCookie.raw.includes("; Secure"), false);
    const first = (await events(shop.store.id))[0]!;
    assert.equal(first.userId, null); assert.match(first.sessionId, /^[a-f0-9-]{36}$/);
    assert.deepEqual(first.metadata, { pagePath: `/products/${product.id}` });
    assert.equal(JSON.stringify(first).includes("secret"), false); assert.equal(JSON.stringify(first).includes("203.0.113.99"), false);
    const repeated = await view(app, body, undefined, guestCookie.pair).expect(200);
    assert.equal(repeated.headers["set-cookie"], undefined); assert.deepEqual(await events(shop.store.id), [first]);
    await view(app, body, buyer, guestCookie.pair).expect(200);
    const signedIn = (await events(shop.store.id)).find(row => row.userId === buyer.id)!;
    assert.equal(signedIn.sessionId, buyer.sessionId); assert.notEqual(signedIn.sessionId, first.sessionId);
    const tampered = guestCookie.pair.slice(0, -1) + (guestCookie.pair.endsWith("A") ? "B" : "A");
    const replacement = cookieFrom(await view(app, body, undefined, tampered).expect(200));
    assert.notEqual(replacement.pair, guestCookie.pair);
    const realNow = Date.now();
    t.mock.method(Date, "now", () => realNow + 31 * 24 * 60 * 60 * 1000);
    try {
      const expired = cookieFrom(await view(application(), body, undefined, guestCookie.pair).expect(200));
      assert.notEqual(expired.pair, guestCookie.pair);
    } finally { t.mock.restoreAll(); }
    assert.equal((await events(shop.store.id)).length, 4);
  });

  test("invalid bearer never becomes guest; owner/admin excluded, blocked and expired actors cannot write", async () => {
    const app = application(), shop = await f.shop(), admin = await f.actor(undefined, "ADMIN"), buyer = await f.actor();
    const body = { eventType: "STORE_VIEW", storeId: shop.store.id };
    for (const authorization of ["Bearer invalid", "Basic secret", "Bearer", ""]) {
      const denied = await view(app, body).set("Authorization", authorization).expect(401);
      assert.equal(denied.headers["set-cookie"], undefined); assert.equal(denied.headers["cache-control"], "no-store");
    }
    for (const as of [shop.owner, admin]) assert.deepEqual((await view(app, body, as).expect(200)).body, { data: { accepted: true } });
    await db.user.update({ where: { id: buyer.id }, data: { status: "BLOCKED", blockedAt: new Date(), blockedReason: "Fixture" } });
    await view(app, body, buyer).expect(403);
    const revoked = await f.actor(), expired = await f.actor();
    await db.authSession.update({ where: { id: revoked.sessionId }, data: { revokedAt: new Date() } });
    await db.authSession.update({ where: { id: expired.sessionId }, data: { createdAt: new Date(0), expiresAt: new Date(1000) } });
    for (const as of [revoked, expired]) await view(app, body, as).expect(401);
    assert.deepEqual(await events(shop.store.id), []);
  });

  test("visibility includes ancestors/owner/variant, accepts zero stock and rejects foreign scope", async () => {
    const app = application(), shop = await f.shop(), item = await f.variants(shop), foreign = await f.variants(await f.shop()), buyer = await f.actor();
    const body = { eventType: "PRODUCT_VIEW", productId: item.product.id };
    for (const variantId of [foreign.variants[0]!.id, randomUUID()]) await view(app, { ...body, variantId }, buyer).expect(404);
    await db.productVariant.update({ where: { id: item.variants[0]!.id }, data: { isActive: false } });
    await view(app, { ...body, variantId: item.variants[0]!.id }, buyer).expect(404);
    await db.category.update({ where: { id: shop.parent.id }, data: { status: "INACTIVE" } });
    await view(app, body, buyer).expect(404);
    await db.category.update({ where: { id: shop.parent.id }, data: { status: "ACTIVE" } });
    await db.product.update({ where: { id: item.product.id }, data: { publicationStatus: "DRAFT" } });
    await view(app, body, buyer).expect(404);
    await db.product.update({ where: { id: item.product.id }, data: { publicationStatus: "ACTIVE" } });
    await db.store.update({ where: { id: shop.store.id }, data: { status: "BLOCKED" } });
    await view(app, body, buyer).expect(404);
    await db.store.update({ where: { id: shop.store.id }, data: { status: "ACTIVE" } });
    await db.user.update({ where: { id: shop.owner.id }, data: { status: "BLOCKED", blockedAt: new Date(), blockedReason: "Fixture" } });
    await view(app, body, buyer).expect(404);
    await db.user.update({ where: { id: shop.owner.id }, data: { status: "ACTIVE", blockedAt: null, blockedReason: null } });
    const simple = await f.product(shop);
    await db.product.update({ where: { id: simple.id }, data: { stockQuantity: 0 } });
    await view(app, { eventType: "PRODUCT_VIEW", productId: simple.id }, buyer).expect(200);
    await view(app, body, buyer).expect(200);
    assert.equal((await events(shop.store.id)).length, 2);
  });

  test("concurrent variants share one product bucket and first record is immutable; previous bucket does not suppress a new one", async () => {
    const app = application(), shop = await f.shop(), item = await f.variants(shop), buyer = await f.actor();
    const body = { eventType: "PRODUCT_VIEW", productId: item.product.id };
    const [tick] = await db.$queryRaw<{ at: Date }[]>`SELECT clock_timestamp() AS at`;
    const boundary = Math.floor(tick!.at.getTime() / 1_800_000) * 1_800_000;
    await seedAnalyticsEvent(pool!, { storeId: shop.store.id, productId: item.product.id, userId: buyer.id, sessionId: buyer.sessionId,
      type: "PRODUCT_VIEW", at: new Date(boundary - 1).toISOString(), metadata: { pagePath: `/products/${item.product.id}` } });
    await view(app, { ...body, variantId: item.variants[0]!.id }, buyer).expect(200);
    const before = await events(shop.store.id);
    assert.equal(before.length, 2);
    const current = before.find(row => row.occurredAt.getTime() >= boundary)!;
    assert.ok(current); assert.equal(current.variantId, item.variants[0]!.id);
    assert.equal(current.deduplicationKey, `PRODUCT_VIEW:${buyer.sessionId}:${item.product.id}:${Math.floor(current.occurredAt.getTime() / 1_800_000)}`);
    const responses = await Promise.all(Array.from({ length: 12 }, (_, index) =>
      view(app, index % 2 ? body : { ...body, variantId: item.variants[1]!.id }, buyer)));
    assert.ok(responses.every(response => response.status === 200));
    assert.deepEqual(await events(shop.store.id), before);
    await assert.rejects(pool!.query('UPDATE "AnalyticsEvent" SET "metadata" = $2::jsonb WHERE "id" = $1', [current.id, JSON.stringify({ pagePath: "/changed" })]));
    await assert.rejects(pool!.query('DELETE FROM "AnalyticsEvent" WHERE "id" = $1', [current.id]));
    assert.deepEqual(await events(shop.store.id), before);
    await view(app, { eventType: "STORE_VIEW", storeId: shop.store.id }, buyer).expect(200);
    const storeView = (await events(shop.store.id)).find(row => row.eventType === "STORE_VIEW")!;
    assert.deepEqual(storeView.metadata, { pagePath: `/store/${shop.store.slug}` });
    assert.equal(storeView.productId, null);
  });

  test("identity is rechecked after a real database lock wait", async () => {
    const app = application(), shop = await f.shop(), buyer = await f.actor();
    const barrier = await holdFulfillmentLock(db,
      tx => tx.$queryRaw`SELECT id FROM "User" WHERE id = ${buyer.id}::uuid FOR UPDATE`,
      tx => tx.authSession.update({ where: { id: buyer.sessionId }, data: { revokedAt: new Date() } }));
    let pending: Promise<request.Response> | undefined;
    try {
      pending = view(app, { eventType: "STORE_VIEW", storeId: shop.store.id }, buyer).then(response => response);
      await waitForFulfillmentBlock(db, barrier.pid);
    } finally { barrier.release(); await barrier.done; }
    assert.equal((await pending!).status, 401); assert.deepEqual(await events(shop.store.id), []);
  });

  test("network throttle precedes guest issuance and session throttle spans network keys, with Retry-After/no-store", async () => {
    const shop = await f.shop(), body = { eventType: "STORE_VIEW", storeId: shop.store.id }, app = application();
    const first = await view(app, body).expect(200), cookie = cookieFrom(first).pair;
    for (let index = 1; index < 60; index++) await view(app, body, undefined, cookie).expect(200);
    const blocked = await view(app, body).expect(429);
    assert.equal(blocked.headers["set-cookie"], undefined); assert.equal(blocked.headers["cache-control"], "no-store");
    assert.ok(Number(blocked.headers["retry-after"]) >= 1); assert.equal((await events(shop.store.id)).length, 1);
    const sessionApp = application(); sessionApp.set("trust proxy", true);
    for (let index = 0; index < 120; index++) await view(sessionApp, body, shop.owner)
      .set("X-Forwarded-For", `192.0.2.${Math.floor(index / 50) + 1}`).expect(200);
    const limited = await view(sessionApp, body, shop.owner).set("X-Forwarded-For", "192.0.2.99").expect(429);
    assert.equal(limited.headers["cache-control"], "no-store"); assert.ok(Number(limited.headers["retry-after"]) >= 1);
    assert.equal((await events(shop.store.id)).length, 1);
  });

  test("cart adds record requested deltas once per operation; edits/read/removal do not add; insert failure rolls back and same-key retry works", async () => {
    const app = application(), shop = await f.shop(), product = await f.product(shop), buyer = await f.actor(), key = randomUUID();
    const initial = (await add(app, buyer, product.id, 2).expect(201)).body.data;
    const responses = await Promise.all([add(app, buyer, product.id, 3, key), add(app, buyer, product.id, 3, key)]);
    const committed = concurrentReceipt(responses, 200);
    const replay = await add(app, buyer, product.id, 3, key).expect(200);
    assert.deepEqual(replay.body, committed.body);
    let current = await cart(buyer); assert.equal(current.items[0]!.quantity, 5);
    const additions = await events(shop.store.id); assert.equal(additions.length, 2);
    assert.deepEqual(additions.map(row => (row.metadata as { quantity: number }).quantity).sort(), [2, 3]);
    for (const event of additions) {
      assert.equal(event.eventType, "ADD_TO_CART"); assert.equal(event.source, "BACKEND_CART");
      assert.equal(event.userId, buyer.id); assert.equal(event.sessionId, buyer.sessionId);
      const metadata = event.metadata as { operationId: string; cartItemId: string; quantity: number };
      assert.deepEqual(Object.keys(metadata).sort(), ["cartItemId", "operationId", "quantity"]);
      assert.equal(metadata.cartItemId, initial.itemId);
      const operation = await db.idempotencyRecord.findUniqueOrThrow({ where: { id: metadata.operationId } });
      assert.equal(operation.actorUserId, buyer.id); assert.equal(operation.status, "SUCCEEDED");
      assert.equal(event.deduplicationKey, `ADD_TO_CART:${operation.id}`);
    }
    await send(app, "patch", `/cart/items/${initial.itemId}`, buyer, { expectedVersion: current.version, quantity: 7 }).expect(200);
    current = await cart(buyer);
    await send(app, "patch", "/cart/selection", buyer, { expectedVersion: current.version, cartItemIds: [initial.itemId], isSelected: false }).expect(200);
    await request(app).get("/api/v1/cart").set("Authorization", buyer.bearer).expect(200);
    assert.deepEqual(await events(shop.store.id), additions);
    const saved = await cart(buyer), failedKey = randomUUID();
    const removeFault = await analyticsInsertFault(pool!, shop.store.id, buyer.id, "ADD_TO_CART");
    try {
      const failed = await add(app, buyer, product.id, 1, failedKey); assert.ok(failed.status >= 500);
      assert.deepEqual(await cart(buyer), saved); assert.deepEqual(await events(shop.store.id), additions);
    } finally { await removeFault(); }
    inProgress(await add(app, buyer, product.id, 1, failedKey));
    assert.deepEqual(await cart(buyer), saved); assert.deepEqual(await events(shop.store.id), additions);
    await expireFixtureLease(buyer, failedKey);
    const recovered = await add(app, buyer, product.id, 1, failedKey).expect(200);
    const recoveredReplay = await add(app, buyer, product.id, 1, failedKey).expect(200);
    assert.deepEqual(recoveredReplay.body, recovered.body);
    assert.equal((await cart(buyer)).items[0]!.quantity, 8); assert.equal((await events(shop.store.id)).length, 3);
    current = await cart(buyer);
    await send(app, "delete", `/cart/items/${initial.itemId}`, buyer, { expectedVersion: current.version }).expect(200);
    assert.equal((await events(shop.store.id)).length, 3);
    // Own-store commerce is a real action even though owner views were excluded.
    await add(app, shop.owner, product.id, 1).expect(201);
    assert.equal((await events(shop.store.id)).length, 4);
  });

  test("multi-store checkout events are atomic with the operation and concurrent replay; preview and payment retries do not count", async () => {
    const app = application(), shops = [await f.shop(), await f.shop()], buyer = await f.actor(), admin = await f.actor(undefined, "ADMIN");
    const settingLock = new Client({ connectionString: testDatabase }); await settingLock.connect();
    await settingLock.query("SELECT pg_advisory_lock(42010, 1)");
    const original = await db.platformSetting.findUnique({ where: { key: "commissionRateBps" } });
    const setting = await db.platformSetting.upsert({ where: { key: "commissionRateBps" },
      create: { key: "commissionRateBps", value: 500, updatedByAdminId: admin.id },
      update: { value: 500, version: { increment: 1 }, updatedByAdminId: admin.id } });
    try {
      const products = await Promise.all(shops.map(shop => f.product(shop)));
      for (const product of products) await add(app, buyer, product.id, 2).expect(201);
      const before = await cart(buyer), storeIds = shops.map(shop => shop.store.id);
      const starts = () => db.analyticsEvent.findMany({ where: { userId: buyer.id, eventType: "CHECKOUT_STARTED" }, orderBy: { storeId: "asc" } });
      const quote = (await send(app, "post", "/checkout/preview", buyer, { expectedCartVersion: before.version, delivery }).expect(200)).body.data;
      assert.deepEqual(await starts(), []);
      const key = randomUUID(), body = { quoteId: quote.quoteId, quoteToken: quote.quoteToken };
      const removeFault = await analyticsInsertFault(pool!, shops[1]!.store.id, buyer.id, "CHECKOUT_STARTED");
      try {
        const failed = await send(app, "post", "/checkouts", buyer, body, key); assert.ok(failed.status >= 500);
        assert.deepEqual(await starts(), []); assert.deepEqual(await cart(buyer), before);
        assert.equal(await db.checkoutOrder.count({ where: { buyerId: buyer.id } }), 0);
        assert.equal(await db.storeOrder.count({ where: { buyerId: buyer.id } }), 0);
        assert.equal(await db.paymentAllocation.count({ where: { storeId: { in: storeIds } } }), 0);
      } finally { await removeFault(); }
      inProgress(await send(app, "post", "/checkouts", buyer, body, key));
      assert.deepEqual(await starts(), []); assert.deepEqual(await cart(buyer), before);
      await expireFixtureLease(buyer, key);
      const responses = await Promise.all([send(app, "post", "/checkouts", buyer, body, key), send(app, "post", "/checkouts", buyer, body, key)]);
      const committed = concurrentReceipt(responses, 201);
      const replay = await send(app, "post", "/checkouts", buyer, body, key).expect(201);
      assert.deepEqual(replay.body, committed.body);
      const receipt = committed.body.data, recorded = await starts();
      assert.equal(recorded.length, 2); assert.deepEqual(recorded.map(row => row.storeId).sort(), storeIds.sort());
      for (const event of recorded) {
        assert.equal(event.source, "BACKEND_CHECKOUT"); assert.equal(event.sessionId, buyer.sessionId);
        assert.equal(event.productId, null); assert.equal(event.variantId, null);
        const metadata = event.metadata as { operationId: string; checkoutOrderId: string };
        assert.deepEqual(Object.keys(metadata).sort(), ["checkoutOrderId", "operationId"]);
        assert.equal(metadata.checkoutOrderId, receipt.checkoutId);
        const operation = await db.idempotencyRecord.findUniqueOrThrow({ where: { id: metadata.operationId } });
        assert.equal(operation.key, key); assert.equal(operation.actorUserId, buyer.id);
        assert.equal(event.deduplicationKey, `CHECKOUT_STARTED:${operation.id}:${event.storeId}`);
      }
      const payment = await db.payment.findFirstOrThrow({ where: { checkoutOrderId: receipt.checkoutId } });
      await send(app, "post", `/payments/${payment.id}/confirm-demo`, buyer, { outcome: "FAILURE" }).expect(200);
      await send(app, "post", `/checkouts/${receipt.checkoutId}/payments`, buyer, {}).expect(201);
      assert.deepEqual(await starts(), recorded);
      assert.deepEqual((await db.product.findMany({ where: { id: { in: products.map(row => row.id) } } })).map(row => row.stockQuantity), [30, 30]);
    } finally {
      try {
        if (original) await db.platformSetting.update({ where: { id: setting.id }, data: { key: original.key,
          value: original.value as Prisma.InputJsonValue, version: original.version, updatedAt: original.updatedAt,
          updatedByAdminId: original.updatedByAdminId } });
        else await db.platformSetting.delete({ where: { id: setting.id } });
      } finally { await settingLock.query("SELECT pg_advisory_unlock(42010, 1)"); await settingLock.end(); }
    }
  });
});

after(async () => {
  try { if (testDatabase) await f.cleanup(); }
  finally { await pool?.end(); await db.$disconnect(); }
});
