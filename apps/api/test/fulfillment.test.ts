import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { Client } from "pg";
import request, { type Response } from "supertest";
import type { BuyerCheckoutDTO, BuyerStoreOrderDTO, CheckoutCreatedReceipt, CheckoutDeliveryInput,
  FulfillmentReceipt, SellerStoreOrderDTO } from "@marketplace/shared";
import type { OrderStatusHistory } from "../src/generated/prisma/client.js";
import { deactivateFixtureCategories } from "./helpers/fixture-cleanup.js";

const testDatabase = process.env.DATABASE_TEST_URL;
if (testDatabase) assert.match(new URL(testDatabase).pathname, /(?:^|[_/-])test(?:ing)?(?:$|[_-])/i, "Fulfillment fixtures require an isolated test database");
process.env.DATABASE_URL = testDatabase ?? "postgresql://test:test@127.0.0.1:1/fulfillment_test";
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "fulfillment-integration-only-secret-".repeat(4);
process.env.APP_ORIGIN = "http://localhost:8088";
process.env.LOG_LEVEL = "silent";
const { createApp } = await import("../src/app.js");
const { db } = await import("../src/db.js");
const { signAccess } = await import("../src/auth/crypto.js");
const { versionInput, shipInput, receiptInput, sellerOrdersInput, attentionInput } = await import("../src/fulfillment/validation.js");
const { orderTimeline } = await import("../src/fulfillment/timeline.js");
const { isTrackingCollision } = await import("../src/fulfillment/service.js");
const app = createApp({ credentialLimit: 1000, mailer: async () => {} });
const prefix = `fulfillment-${randomUUID().slice(0, 8)}`, actors: string[] = [], categories: string[] = [];
type Actor = { id: string; bearer: string; sessionId: string };
const delivery: CheckoutDeliveryInput = { recipientFirstName: "Олена", recipientLastName: "Отримувачка", recipientPhone: "+380501234567",
  recipientEmail: "fulfillment@example.invalid", city: "Київ", deliveryMethod: "BRANCH", requestedCarrier: "Запитаний перевізник",
  branchNumber: "12", addressLine: null, postalCode: null, deliveryNote: "Сплачений знімок доставки" };
let serial: Client | undefined;
let originalSetting: { id: string; value: unknown; version: number; updatedByAdminId: string } | null = null;
let settingReady = false;
async function actor(role: "USER" | "ADMIN" = "USER"): Promise<Actor> {
  const user = await db.user.create({ data: { email: `${prefix}-${randomUUID()}@example.invalid`, firstName: "Fulfillment", lastName: "Fixture", passwordHash: "unused-fulfillment-fixture-hash", role } });
  actors.push(user.id);
  const session = await db.authSession.create({ data: { userId: user.id, refreshTokenHash: randomUUID() + randomUUID(), expiresAt: new Date(Date.now() + 3600000) } });
  return { id: user.id, sessionId: session.id, bearer: `Bearer ${await signAccess(user.id, session.id)}` };
}
function post(path: string, as: Actor, body: object, key = randomUUID()) {
  return request(app).post(`/api/v1${path}`).set("Authorization", as.bearer).set("Origin", process.env.APP_ORIGIN!).set("Idempotency-Key", key).send(body);
}
function get(path: string, as: Actor) { return request(app).get(`/api/v1${path}`).set("Authorization", as.bearer); }
function code(response: Response, expected: string) { assert.equal(response.body.error.code, expected); assert.ok(response.body.error.requestId); }
async function fixture(variant = false, amount = 100n) {
  const owner = await actor(), slug = `${prefix}-${randomUUID()}`;
  const category = await db.category.create({ data: { name: "Fulfillment category", slug, path: slug, status: "ACTIVE" } }); categories.push(category.id);
  const store = await db.store.create({ data: { ownerId: owner.id, name: "Сплачена крамниця", slug, shortDescription: "Isolated fulfillment fixture", status: "ACTIVE" } });
  const product = await db.$transaction(async tx => {
    const value = await tx.product.create({ data: { storeId: store.id, categoryId: category.id, name: "Погоджений товар", slug,
      description: "<p>Fulfillment fixture</p>", priceMinor: amount, stockQuantity: variant ? null : 20,
      hasVariants: variant, publicationStatus: "ACTIVE", publishedAt: new Date() } });
    if (!variant) await tx.skuRegistry.create({ data: { storeId: store.id, productId: value.id, sku: `F-${randomUUID().toUpperCase()}` } });
    return value;
  });
  let variantId: string | null = null;
  if (variant) {
    variantId = await db.$transaction(async tx => {
      const option = await tx.productOption.create({ data: { productId: product.id, name: "Колір", position: 0 } });
      const value = await tx.productOptionValue.create({ data: { productOptionId: option.id, label: "Синій", value: "blue", position: 0 } });
      const row = await tx.productVariant.create({ data: { productId: product.id, storeId: store.id, combinationKey: value.id, stockQuantity: 20 } });
      await tx.productVariantOptionValue.create({ data: { variantId: row.id, productOptionId: option.id, optionValueId: value.id } });
      await tx.skuRegistry.create({ data: { storeId: store.id, variantId: row.id, sku: `FV-${randomUUID().toUpperCase()}` } });
      return row.id;
    });
  }
  return { owner, store, product, variantId };
}
async function checkout(buyer: Actor, fixtures: Awaited<ReturnType<typeof fixture>>[], pay = true) {
  for (const f of fixtures) await post("/cart/items", buyer, { productId: f.product.id, variantId: f.variantId, quantity: 1 }).expect(201);
  const cart = (await get("/cart", buyer).expect(200)).body.data;
  const quote = (await post("/checkout/preview", buyer, { expectedCartVersion: cart.version, delivery }).expect(200)).body.data;
  const created = (await post("/checkouts", buyer, { quoteId: quote.quoteId, quoteToken: quote.quoteToken }).expect(201)).body.data as CheckoutCreatedReceipt;
  if (pay) await post(`/payments/${created.paymentId}/confirm-demo`, buyer, { outcome: "SUCCESS" }).expect(200);
  const read = (await get(`/checkouts/${created.checkoutId}`, buyer).expect(200)).body.data as BuyerCheckoutDTO;
  return { created, read };
}
async function sellerOrder(owner: Actor, id: string): Promise<SellerStoreOrderDTO> { return (await get(`/seller/orders/${id}`, owner).expect(200)).body.data; }
async function buyerOrder(buyer: Actor, id: string): Promise<BuyerStoreOrderDTO> { return (await get(`/orders/${id}`, buyer).expect(200)).body.data; }
async function dispatch(owner: Actor, id: string, version: number) {
  const confirmed = (await post(`/seller/orders/${id}/confirm`, owner, { expectedVersion: version }).expect(200)).body.data as FulfillmentReceipt;
  const processed = (await post(`/seller/orders/${id}/start-processing`, owner, { expectedVersion: confirmed.version }).expect(200)).body.data as FulfillmentReceipt;
  return (await post(`/seller/orders/${id}/ship`, owner, { expectedVersion: processed.version, carrier: "  Actual Carrier  ", trackingNumber: `  Case-${randomUUID()}  ` }).expect(200)).body.data as FulfillmentReceipt;
}
async function immutableFingerprint(checkoutId: string) {
  const orders = await db.storeOrder.findMany({ where: { checkoutOrderId: checkoutId }, orderBy: { id: "asc" }, include: { items: { orderBy: { id: "asc" } }, paymentAllocation: true } });
  const parent = await db.checkoutOrder.findUniqueOrThrow({ where: { id: checkoutId }, include: { successfulPayment: true, deliverySnapshot: true } });
  const values = {
    parent, orders: orders.map(order => ({ id: order.id, buyerId: order.buyerId, storeId: order.storeId,
      itemsSubtotalMinor: order.itemsSubtotalMinor, platformFeeMinor: order.platformFeeMinor, sellerAmountMinor: order.sellerAmountMinor,
      commissionRateBps: order.commissionRateBps, currency: order.currency, items: order.items,
      allocation: { id: order.paymentAllocation!.id, paymentId: order.paymentAllocation!.paymentId, grossAmountMinor: order.paymentAllocation!.grossAmountMinor,
        commissionRateBps: order.paymentAllocation!.commissionRateBps, platformFeeMinor: order.paymentAllocation!.platformFeeMinor, sellerAmountMinor: order.paymentAllocation!.sellerAmountMinor } })),
    inventory: await db.inventoryMovement.findMany({ where: { orderItem: { storeOrder: { checkoutOrderId: checkoutId } } }, orderBy: { id: "asc" } }),
    cart: await db.cart.findUnique({ where: { userId: parent.buyerId }, include: { items: true } }),
    products: await db.product.findMany({ where: { id: { in: orders.flatMap(order => order.items.map(item => item.productId)) } }, orderBy: { id: "asc" }, include: { variants: { orderBy: { id: "asc" } } } }),
  };
  return JSON.stringify(values, (_key, value) => typeof value === "bigint" ? value.toString() : value);
}

describe("fulfillment request and history boundaries", () => {
  test("versions include legacy zero; acknowledgement is explicit and shipping preserves case", () => {
    assert.deepEqual(versionInput.parse({ expectedVersion: 0 }), { expectedVersion: 0 });
    assert.equal(versionInput.safeParse({ expectedVersion: 2147483647 }).success, true);
    for (const version of [-1, 0.1, 2147483648, "1", null]) assert.equal(versionInput.safeParse({ expectedVersion: version }).success, false);
    for (const acknowledged of [false, "true", 1, null, undefined]) assert.equal(receiptInput.safeParse({ expectedVersion: 0, acknowledged }).success, false);
    assert.deepEqual(shipInput.parse({ expectedVersion: 0, carrier: "  Carrier Name  ", trackingNumber: "  AbC-12  " }), { expectedVersion: 0, carrier: "Carrier Name", trackingNumber: "AbC-12" });
    for (const patch of [{ status: "SHIPPED" }, { actorId: randomUUID() }, { carrier: " " }, { carrier: "x".repeat(81) }, { trackingNumber: "x".repeat(121) }])
      assert.equal(shipInput.safeParse({ expectedVersion: 0, carrier: "Carrier", trackingNumber: "Track", ...patch }).success, false);
    for (const query of [{ page: "01" }, { pageSize: "101" }, { page: "2147483647", pageSize: "100" }, { buyerId: randomUUID() }, { status: "PENDING_PAYMENT" }])
      assert.equal(sellerOrdersInput.safeParse(query).success, false);
    assert.equal(attentionInput.safeParse({ thresholdDays: "1" }).success, false);
  });
  test("a shared timestamp follows legacy transitions then validated versions, without exposing metadata", () => {
    const at = new Date("2026-10-23T12:00:00.000Z"), storeOrderId = randomUUID(), actorUserId = randomUUID();
    const event = (fromStatus: OrderStatusHistory["fromStatus"], toStatus: OrderStatusHistory["toStatus"],
      actorType: OrderStatusHistory["actorType"], metadata: OrderStatusHistory["metadata"] = {}): OrderStatusHistory =>
      ({ id: randomUUID(), storeOrderId, fromStatus, toStatus, actorType, actorUserId: actorType === "SYSTEM" ? null : actorUserId, reason: null, metadata, createdAt: at });
    const pending = event(null, "PENDING_PAYMENT", "BUYER"), paid = event("PENDING_PAYMENT", "PAID", "SYSTEM");
    const confirmed = event("PAID", "CONFIRMED", "STORE", { schemaVersion: 1, action: "CONFIRM", orderVersion: 1 });
    const processed = event("CONFIRMED", "PROCESSING", "STORE", { schemaVersion: 1, action: "START_PROCESSING", orderVersion: 2 });
    const timeline = orderTimeline([processed, paid, confirmed, pending], 2);
    assert.deepEqual(timeline.map(row => row.toStatus), ["PENDING_PAYMENT", "PAID", "CONFIRMED", "PROCESSING"]);
    assert.equal(timeline.some(row => "metadata" in row || "actorUserId" in row), false);
  });
  test("tracking translation is limited to the exact unique constraint or exact adapter fields", () => {
    assert.equal(isTrackingCollision({ code: "P2002", meta: { target: ["carrier", "trackingNumber"] } }), true);
    assert.equal(isTrackingCollision({ code: "P2010", meta: { cause: { originalCode: "23505", constraint: "Shipment_carrier_tracking_unique" } } }), true);
    assert.equal(isTrackingCollision({ code: "P2002", meta: { target: ["storeOrderId"] } }), false);
    assert.equal(isTrackingCollision({ code: "23514", constraint: "Shipment_carrier_tracking_unique" }), false);
    assert.equal(isTrackingCollision({ code: "P2002", message: "carrier trackingNumber" }), false);
  });
});

describe("fulfillment ordinary HTTP vertical", { skip: !testDatabase, concurrency: false }, () => {
  before(async () => {
    serial = new Client({ connectionString: testDatabase }); await serial.connect(); await serial.query("SELECT pg_advisory_lock(42010, 1)");
    originalSetting = await db.platformSetting.findUnique({ where: { key: "commissionRateBps" } }); const admin = await actor("ADMIN");
    await db.platformSetting.upsert({ where: { key: "commissionRateBps" }, create: { key: "commissionRateBps", value: 500, updatedByAdminId: admin.id },
      update: { value: 500, version: { increment: 1 }, updatedByAdminId: admin.id } }); settingReady = true;
  });
  after(async () => {
    try {
      if (settingReady) {
        if (originalSetting) await serial!.query('UPDATE "PlatformSetting" SET "value" = $1::jsonb, "version" = $2, "updatedByAdminId" = $3, "updatedAt" = clock_timestamp() WHERE "id" = $4',
          [JSON.stringify(originalSetting.value), originalSetting.version, originalSetting.updatedByAdminId, originalSetting.id]);
        else await db.platformSetting.delete({ where: { key: "commissionRateBps" } });
      }
      await deactivateFixtureCategories(db, categories);
      await db.authSession.updateMany({ where: { userId: { in: actors } }, data: { revokedAt: new Date() } });
      await db.user.updateMany({ where: { id: { in: actors } }, data: { status: "BLOCKED", blockedAt: new Date(), blockedReason: "Completed isolated fulfillment fixture" } });
    } finally { if (serial) { await serial.query("SELECT pg_advisory_unlock(42010, 1)"); await serial.end(); } }
  });
  test("actual two-store checkout completes separately with exact bigint/zero snapshots and atomic receipt effects", async () => {
    const buyer = await actor(), first = await fixture(false, 9007199254740993n), second = await fixture(true, 0n);
    const { created, read } = await checkout(buyer, [first, second]);
    const order = read.storeOrders.find(row => row.store.id === first.store.id)!, sibling = read.storeOrders.find(row => row.store.id === second.store.id)!;
    assert.equal(order.itemsSubtotalMinor, "9007199254740993"); assert.equal(sibling.itemsSubtotalMinor, "0");
    assert.equal(sibling.items[0]!.variantId, second.variantId); assert.deepEqual(sibling.items[0]!.selectedOptions, [{ optionName: "Колір", valueName: "Синій" }]);
    const before = await immutableFingerprint(created.checkoutId), starting = await sellerOrder(first.owner, order.id);
    assert.deepEqual(starting.availableActions, ["CONFIRM"]); assert.equal(starting.shipment, null); assert.deepEqual(starting.delivery, delivery);
    const listed = (await get("/seller/orders?status=PAID", first.owner).expect(200)).body.data;
    assert.equal(listed.total, 1); assert.equal(listed.items[0].id, order.id); assert.equal("delivery" in listed.items[0], false);
    for (const hidden of ["checkoutId", "totalAmountMinor", "buyerId", "payments", "quoteId", "sourceCartId"]) assert.equal(hidden in starting, false);
    await get(`/seller/orders/${sibling.id}`, first.owner).expect(404);
    code(await post(`/seller/orders/${order.id}/ship`, first.owner, { expectedVersion: -0, carrier: "Carrier", trackingNumber: randomUUID() }).expect(409), "STATUS_CONFLICT");
    code(await post(`/seller/orders/${order.id}/confirm`, first.owner, { expectedVersion: starting.version + 1 }).expect(409), "VERSION_CONFLICT");
    const key = randomUUID(), intent = { expectedVersion: starting.version };
    const confirmed = (await post(`/seller/orders/${order.id}/confirm`, first.owner, intent, key).expect(200)).body.data as FulfillmentReceipt;
    const processing = (await post(`/seller/orders/${order.id}/start-processing`, first.owner, { expectedVersion: confirmed.version }).expect(200)).body.data as FulfillmentReceipt;
    const tracking = `AbC-${randomUUID()}`;
    const shipped = (await post(`/seller/orders/${order.id}/ship`, first.owner, { expectedVersion: processing.version, carrier: "  Actual Carrier  ", trackingNumber: ` ${tracking} ` }).expect(200)).body.data as FulfillmentReceipt;
    const detail = await buyerOrder(buyer, order.id); assert.equal(detail.canConfirmReceipt, true); assert.equal(detail.receiptBlockReason, null);
    assert.equal(detail.shipment!.carrier, "Actual Carrier"); assert.equal(detail.shipment!.trackingNumber, tracking); assert.equal(detail.delivery.requestedCarrier, delivery.requestedCarrier);
    assert.deepEqual(detail.history.map(row => row.toStatus), ["PENDING_PAYMENT", "PAID", "CONFIRMED", "PROCESSING", "SHIPPED"]);
    assert.equal((await sellerOrder(second.owner, sibling.id)).status, "PAID");
    const receiptKey = randomUUID(), receiptIntent = { expectedVersion: shipped.version, acknowledged: true };
    const completed = (await post(`/orders/${order.id}/confirm-receipt`, buyer, receiptIntent, receiptKey).expect(200)).body.data as FulfillmentReceipt;
    assert.equal(completed.status, "COMPLETED"); assert.equal(completed.allocationStatus, "RELEASED"); assert.equal(completed.shipmentStatus, "RECEIVED_CONFIRMED");
    assert.deepEqual((await post(`/orders/${order.id}/confirm-receipt`, buyer, receiptIntent, receiptKey).expect(200)).body.data, completed);
    assert.deepEqual((await post(`/seller/orders/${order.id}/confirm`, first.owner, intent, key).expect(200)).body.data, confirmed);
    code(await post(`/orders/${order.id}/confirm-receipt`, buyer, receiptIntent).expect(409), "STATUS_CONFLICT");
    const saved = await db.storeOrder.findUniqueOrThrow({ where: { id: order.id }, include: { shipment: true, paymentAllocation: true } });
    assert.equal(saved.version, starting.version + 4); assert.equal(saved.paymentAllocation!.version, 1);
    assert.equal(saved.completedAt!.toISOString(), completed.occurredAt); assert.equal(saved.shipment!.receivedConfirmedAt!.toISOString(), completed.occurredAt);
    assert.equal(saved.paymentAllocation!.releasedAt!.toISOString(), completed.occurredAt);
    assert.equal(await db.orderStatusHistory.count({ where: { storeOrderId: order.id, toStatus: "COMPLETED", actorType: "BUYER", actorUserId: buyer.id } }), 1);
    assert.equal(await db.paymentAllocationStatusHistory.count({ where: { paymentAllocationId: saved.paymentAllocation!.id, fromStatus: "HELD", toStatus: "RELEASED", actorType: "BUYER", actorUserId: buyer.id } }), 1);
    const notifications = await db.notification.findMany({ where: { entityId: order.id, deduplicationKey: { startsWith: "FULFILLMENT:" } }, select: { type: true, context: true, recipientUserId: true } });
    assert.equal(notifications.length, 5);
    for (const type of ["ORDER_CONFIRMED", "ORDER_PROCESSING", "ORDER_SHIPPED", "ORDER_COMPLETED"])
      assert.equal(notifications.filter(row => row.type === type && row.context === "BUYER" && row.recipientUserId === buyer.id).length, 1);
    assert.equal(notifications.filter(row => row.type === "PAYMENT_RELEASED" && row.context === "SELLER" && row.recipientUserId === first.owner.id).length, 1);
    const dispatchedSibling = await dispatch(second.owner, sibling.id, sibling.version);
    await post(`/orders/${sibling.id}/confirm-receipt`, buyer, { expectedVersion: dispatchedSibling.version, acknowledged: true }).expect(200);
    assert.equal(await immutableFingerprint(created.checkoutId), before);
    const fresh = (await get(`/checkouts/${created.checkoutId}`, buyer).expect(200)).body.data as BuyerCheckoutDTO;
    assert.equal(fresh.status, "PAID"); assert.equal(fresh.successfulPayment!.status, "PAID");
    assert.equal(fresh.storeOrders.every(row => row.status === "COMPLETED" && !row.canConfirmReceipt && row.shipment!.status === "RECEIVED_CONFIRMED"), true);
  });
  test("HTTP strictly rejects injected data, missing acknowledgement, unowned or unpaid seller resources", async () => {
    const buyer = await actor(), f = await fixture(), stranger = await actor("ADMIN"), { read } = await checkout(buyer, [f], false), id = read.storeOrders[0]!.id;
    await request(app).get("/api/v1/seller/orders").expect(401);
    assert.equal((await get("/seller/orders", f.owner).expect(200)).body.data.total, 0);
    await get(`/seller/orders/${id}`, f.owner).expect(404); await get(`/seller/orders/${id}`, stranger).expect(404);
    await post(`/seller/orders/${id}/confirm`, f.owner, { expectedVersion: 0 }).expect(404);
    assert.equal((await get("/seller/orders", stranger).expect(200)).body.data.total, 0);
    for (const body of [{ expectedVersion: 0, status: "CONFIRMED" }, { expectedVersion: 0, actorId: buyer.id }, { expectedVersion: "0" }, { expectedVersion: 2147483648 }])
      await post(`/seller/orders/${id}/confirm`, f.owner, body).expect(400);
    for (const body of [{ expectedVersion: 0 }, { expectedVersion: 0, acknowledged: false }, { expectedVersion: 0, acknowledged: true, releasedAt: new Date().toISOString() }])
      await post(`/orders/${id}/confirm-receipt`, buyer, body).expect(400);
    await request(app).post(`/api/v1/seller/orders/${id}/confirm`).set("Authorization", f.owner.bearer).set("Origin", process.env.APP_ORIGIN!).send({ expectedVersion: 0 }).expect(400);
    await request(app).post(`/api/v1/seller/orders/${id}/confirm`).set("Authorization", f.owner.bearer).set("Origin", "http://untrusted.invalid").set("Idempotency-Key", randomUUID()).send({ expectedVersion: 0 }).expect(403);
    for (const query of ["?page=01", "?pageSize=101", "?status=PENDING_PAYMENT", "?storeId=forged"])
      await get(`/seller/orders${query}`, f.owner).expect(400);
    await get(`/seller/orders/${id}?status=PAID`, f.owner).expect(400);
    await get("/seller/orders", f.owner).send({ injected: true }).expect(400);
    await get("/seller/orders/not-a-uuid", f.owner).expect(400);
    await get("/admin/orders/shipped-attention", buyer).expect(403);
    await get("/admin/orders/shipped-attention?thresholdDays=1", stranger).expect(400);
    const empty = await get("/admin/orders/shipped-attention", stranger).expect(200); assert.equal(empty.body.data.thresholdDays, 14); assert.equal(empty.headers["cache-control"], "no-store");
  });
  test("blocked owner, Store and buyer retain paid obligations while new checkout stays forbidden", async () => {
    const buyer = await actor(), f = await fixture(), { read } = await checkout(buyer, [f]), order = read.storeOrders[0]!;
    await db.user.updateMany({ where: { id: { in: [buyer.id, f.owner.id] } }, data: { status: "BLOCKED", blockedAt: new Date(), blockedReason: "Paid obligation fixture" } });
    await db.store.update({ where: { id: f.store.id }, data: { status: "BLOCKED" } });
    const shipped = await dispatch(f.owner, order.id, order.version);
    const shown = await buyerOrder(buyer, order.id); assert.equal(shown.canConfirmReceipt, true); assert.equal(shown.items[0]!.imageUrl, null);
    await post(`/orders/${order.id}/confirm-receipt`, buyer, { expectedVersion: shipped.version, acknowledged: true }).expect(200);
    assert.equal((await sellerOrder(f.owner, order.id)).allocationStatus, "RELEASED");
    await post("/checkout/preview", buyer, { expectedCartVersion: 1, delivery }).expect(403);
    assert.equal((await get(`/seller/orders/${order.id.toUpperCase()}`, f.owner).expect(200)).body.data.id, order.id);
  });
});
after(async () => { await db.$disconnect(); });
