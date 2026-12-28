import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { Client } from "pg";
import request, { type Response } from "supertest";
import type { BuyerCheckoutDTO, CartAddReceipt, CartDTO, CheckoutCreatedReceipt, CheckoutDeliveryInput, CheckoutPreviewDTO } from "@marketplace/shared";
import { deactivateFixtureCategories } from "./helpers/fixture-cleanup.js";

const testDatabase = process.env.DATABASE_TEST_URL;
if (testDatabase) assert.match(new URL(testDatabase).pathname, /(?:^|[_/-])test(?:ing)?(?:$|[_-])/i, "Checkout fixtures require an isolated test database");
process.env.DATABASE_URL = testDatabase ?? "postgresql://test:test@127.0.0.1:1/checkout_test";
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "checkout-integration-only-secret-".repeat(4);
process.env.APP_ORIGIN = "http://localhost:8088";
process.env.LOG_LEVEL = "silent";
const { createApp } = await import("../src/app.js");
const { db } = await import("../src/db.js");
const { signAccess } = await import("../src/auth/crypto.js");
const { deliveryInput } = await import("../src/checkout/validation.js");
const { readQuoteSnapshot, decodeOptions } = await import("../src/checkout/snapshot.js");
const { expireCheckoutIfDue } = await import("../src/checkout/service.js");
const app = createApp({ credentialLimit: 1000, mailer: async () => {} });
const prefix = `checkout-${randomUUID().slice(0, 8)}`;
const actors: string[] = [], categories: string[] = [];
type Actor = { id: string; bearer: string; sessionId: string };
const delivery: CheckoutDeliveryInput = { recipientFirstName: "Олена", recipientLastName: "Тестова", recipientPhone: "+380501234567",
  recipientEmail: "checkout@example.invalid", city: "Київ", deliveryMethod: "BRANCH", requestedCarrier: "Демо перевізник",
  branchNumber: "12", addressLine: null, postalCode: null, deliveryNote: null };
let serial: Client | undefined;
let originalSetting: { id: string; value: unknown; version: number; updatedByAdminId: string } | null = null;
let settingReady = false;
async function actor(role: "USER" | "ADMIN" = "USER"): Promise<Actor> {
  const user = await db.user.create({ data: { email: `${prefix}-${randomUUID()}@example.invalid`, firstName: "Checkout", lastName: "Fixture", passwordHash: "unused-checkout-fixture-hash", role } });
  actors.push(user.id);
  const session = await db.authSession.create({ data: { userId: user.id, refreshTokenHash: randomUUID() + randomUUID(), expiresAt: new Date(Date.now() + 3600000) } });
  return { id: user.id, sessionId: session.id, bearer: `Bearer ${await signAccess(user.id, session.id)}` };
}
function post(path: string, as: Actor, body: object, key = randomUUID()) {
  return request(app).post(`/api/v1${path}`).set("Authorization", as.bearer).set("Origin", process.env.APP_ORIGIN!).set("Idempotency-Key", key).send(body);
}
function get(path: string, as: Actor) { return request(app).get(`/api/v1${path}`).set("Authorization", as.bearer); }
function code(response: Response, expected: string) { assert.equal(response.body.error.code, expected); assert.ok(response.body.error.requestId); }
async function fixture(owner?: Actor) {
  owner ??= await actor(); const slug = `${prefix}-${randomUUID()}`;
  const category = await db.category.create({ data: { name: "Checkout category", slug, path: slug, status: "ACTIVE" } }); categories.push(category.id);
  const store = await db.store.create({ data: { ownerId: owner.id, name: "Крамниця замовлення", slug, shortDescription: "Isolated checkout fixture", status: "ACTIVE" } });
  return { owner, store, category };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
async function simple(f: Fixture, priceMinor = 100n, stockQuantity = 20, salePriceMinor: bigint | null = null) {
  return db.$transaction(async tx => {
    const product = await tx.product.create({ data: { storeId: f.store.id, categoryId: f.category.id,
      name: "Погоджений товар", slug: `${prefix}-${randomUUID()}`, description: "<p>Fixture</p>", priceMinor, salePriceMinor,
      stockQuantity, publicationStatus: "ACTIVE", publishedAt: new Date() } });
    await tx.skuRegistry.create({ data: { storeId: f.store.id, productId: product.id, sku: `CO-${randomUUID().toUpperCase()}` } });
    return product;
  });
}
async function variants(f: Fixture) {
  return db.$transaction(async tx => {
    const product = await tx.product.create({ data: { storeId: f.store.id, categoryId: f.category.id,
      name: "Товар з варіантами", slug: `${prefix}-${randomUUID()}`, description: "<p>Fixture</p>", priceMinor: 10000n,
      salePriceMinor: 8000n, stockQuantity: null, hasVariants: true, publicationStatus: "ACTIVE", publishedAt: new Date() } });
    const option = await tx.productOption.create({ data: { productId: product.id, name: "Колір", position: 0 } });
    const result = [];
    for (const [position, label] of ["Синій", "Червоний"].entries()) {
      const value = await tx.productOptionValue.create({ data: { productOptionId: option.id, label, value: label, position } });
      const variant = await tx.productVariant.create({ data: { productId: product.id, storeId: f.store.id, combinationKey: value.id,
        stockQuantity: 10, priceOverrideMinor: position ? 12000n : null, salePriceOverrideMinor: position ? 9000n : null } });
      await tx.productVariantOptionValue.create({ data: { variantId: variant.id, productOptionId: option.id, optionValueId: value.id } });
      await tx.skuRegistry.create({ data: { storeId: f.store.id, variantId: variant.id, sku: `CO-V-${randomUUID().toUpperCase()}` } });
      result.push(variant);
    }
    return { product, variants: result };
  });
}
async function add(as: Actor, productId: string, quantity = 1, variantId: string | null = null): Promise<CartAddReceipt> {
  const response = await post("/cart/items", as, { productId, variantId, quantity }); assert.ok([200, 201].includes(response.status), JSON.stringify(response.body)); return response.body.data;
}
async function cart(as: Actor): Promise<CartDTO> { return (await get("/cart", as).expect(200)).body.data; }
async function preview(as: Actor): Promise<CheckoutPreviewDTO> {
  return (await post("/checkout/preview", as, { expectedCartVersion: (await cart(as)).version, delivery }).expect(200)).body.data;
}
async function checkout(as: Actor, quote = undefined as CheckoutPreviewDTO | undefined, key = randomUUID()): Promise<CheckoutCreatedReceipt> {
  quote ??= await preview(as);
  return (await post("/checkouts", as, { quoteId: quote.quoteId, quoteToken: quote.quoteToken }, key).expect(201)).body.data;
}
async function inspect(as: Actor, id: string): Promise<BuyerCheckoutDTO> { return (await get(`/checkouts/${id}`, as).expect(200)).body.data; }
async function confirm(as: Actor, paymentId: string, outcome: "SUCCESS" | "FAILURE" = "SUCCESS", key = randomUUID()) {
  return post(`/payments/${paymentId}/confirm-demo`, as, { outcome }, key);
}
async function assertNoCapture(checkoutId: string) {
  assert.equal(await db.paymentAllocation.count({ where: { checkoutOrderId: checkoutId } }), 0);
  assert.equal(await db.inventoryMovement.count({ where: { orderItem: { storeOrder: { checkoutOrderId: checkoutId } } } }), 0);
  assert.equal((await db.checkoutOrder.findUniqueOrThrow({ where: { id: checkoutId } })).status, "PENDING_PAYMENT");
}

describe("strict persisted checkout data", () => {
  test("manual delivery normalizes optional fields and rejects mode leakage or money authority", () => {
    const normalized = deliveryInput.parse({ ...delivery, recipientFirstName: " Олена ", recipientEmail: " CHECKOUT@EXAMPLE.INVALID ", postalCode: undefined, deliveryNote: undefined });
    assert.equal(normalized.recipientFirstName, "Олена"); assert.equal(normalized.recipientEmail, "checkout@example.invalid"); assert.equal(normalized.postalCode, null);
    for (const patch of [{ addressLine: "Не цей спосіб" }, { branchNumber: " " }, { recipientPhone: "0501234567" }, { deliveryFee: "20" }, { postalCode: " " }, { recipientFirstName: "x".repeat(81) }])
      assert.equal(deliveryInput.safeParse({ ...delivery, ...patch }).success, false);
    assert.equal(deliveryInput.safeParse({ ...delivery, deliveryMethod: "COURIER", branchNumber: null, addressLine: "вул. Тестова, 1" }).success, true);
  });
  test("malformed quote money and legacy option objects never leak or become unhandled BigInt errors", () => {
    const valid = { schemaVersion: 1, delivery, commission: { settingId: randomUUID(), version: 1, rateBps: 500 }, totalAmountMinor: "10",
      stores: [{ storeId: randomUUID(), storeName: "Магазин", itemsSubtotalMinor: "10", platformFeeMinor: "1", sellerAmountMinor: "9",
        items: [{ sourceCartItemId: randomUUID(), productId: randomUUID(), variantId: null, productName: "Товар", productSlug: "product", variantName: null,
          selectedOptions: [], sku: "SKU", imageUrl: null, quantity: 1, regularUnitPriceMinor: "10", unitPriceMinor: "10", discountMinor: "0", lineTotalMinor: "10", currency: "UAH" }] }] };
    assert.deepEqual(readQuoteSnapshot(valid), valid);
    for (const bad of ["invalid", "", "-1", "9223372036854775808", "1e3"]) {
      const corrupt = structuredClone(valid); corrupt.stores[0]!.items[0]!.unitPriceMinor = bad;
      assert.throws(() => readQuoteSnapshot(corrupt), (error: unknown) => (error as { code?: string }).code === "CHECKOUT_QUOTE_STALE");
    }
    assert.deepEqual(decodeOptions({ secret: "private raw legacy JSON" }), []);
    assert.deepEqual(decodeOptions(null), []);
    assert.deepEqual(decodeOptions({ schemaVersion: 1, options: [{ optionName: "Колір", valueName: "Синій" }] }), [{ optionName: "Колір", valueName: "Синій" }]);
  });
});

describe("buyer checkout and demo payment HTTP", { skip: !testDatabase, concurrency: false }, () => {
  before(async () => {
    serial = new Client({ connectionString: testDatabase }); await serial.connect();
    await serial.query("SELECT pg_advisory_lock(42010, 1)");
    originalSetting = await db.platformSetting.findUnique({ where: { key: "commissionRateBps" } });
    const admin = await actor("ADMIN");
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
      await db.user.updateMany({ where: { id: { in: actors } }, data: { status: "BLOCKED", blockedAt: new Date(), blockedReason: "Completed isolated checkout fixture" } });
    } finally { if (serial) { await serial.query("SELECT pg_advisory_unlock(42010, 1)"); await serial.end(); } }
  });
  test("preview is nonfinancial, exact zero/bigint totals and five-minute agreement; create has pending attempts only", async () => {
    const buyer = await actor(), f = await fixture(), p = await simple(f, 9007199254740993n), zero = await simple(f, 0n);
    await add(buyer, p.id, 2); await add(buyer, zero.id, 3);
    const beforeCart = await cart(buyer), quote = await preview(buyer);
    assert.equal(quote.totalAmountMinor, "18014398509481986"); assert.equal(new Date(quote.expiresAt).getTime() - new Date(quote.serverNow).getTime(), 300000);
    assert.equal(await db.checkoutOrder.count({ where: { buyerId: buyer.id } }), 0);
    assert.equal((await cart(buyer)).version, beforeCart.version); assert.equal((await db.product.findUniqueOrThrow({ where: { id: p.id } })).stockQuantity, 20);
    const created = await checkout(buyer, quote), saved = await inspect(buyer, created.checkoutId);
    assert.equal(saved.totalAmountMinor, quote.totalAmountMinor); assert.equal(saved.status, "PENDING_PAYMENT"); assert.equal(saved.canPay, true);
    assert.equal(saved.latestPayment.id, created.paymentId); assert.equal(saved.latestPayment.status, "PENDING");
    assert.equal(new Date(saved.expiresAt).getTime() - new Date(saved.createdAt).getTime(), 1800000);
    assert.equal(saved.storeOrders[0]!.history[0]!.actorType, "BUYER"); await assertNoCapture(created.checkoutId);
    assert.equal(await db.notification.count({ where: { entityId: created.checkoutId, type: "CHECKOUT_CREATED", context: "BUYER" } }), 1);
    assert.equal(await db.notification.count({ where: { entityId: { in: saved.storeOrders.map(order => order.id) }, context: "SELLER" } }), 0);
    assert.deepEqual(saved.delivery, delivery);
  });
  test("quotes cannot cross buyers; consumed quote and idempotent create replay preserve one structure", async () => {
    const buyer = await actor(), foreign = await actor("ADMIN"), f = await fixture(), p = await simple(f); await add(buyer, p.id);
    const quote = await preview(buyer), key = randomUUID(), body = { quoteId: quote.quoteId, quoteToken: quote.quoteToken };
    await post("/checkouts", foreign, body).expect(404);
    await post("/checkouts", buyer, { ...body, quoteToken: "x".repeat(43) }).expect(400);
    await post("/checkouts", buyer, { ...body, buyerId: foreign.id }).expect(400);
    const created = await checkout(buyer, quote, key);
    const reused = await post("/checkouts", buyer, body).expect(409); code(reused, "CHECKOUT_QUOTE_USED"); assert.equal(reused.body.error.details.checkoutId, created.checkoutId);
    await add(buyer, p.id);
    assert.deepEqual((await post("/checkouts", buyer, body, key).expect(201)).body.data, created);
    code(await post("/checkouts", buyer, { ...body, quoteId: randomUUID() }, key).expect(409), "IDEMPOTENCY_CONFLICT");
    assert.equal(await db.checkoutOrder.count({ where: { buyerId: buyer.id } }), 1);
    await get(`/checkouts/${created.checkoutId}`, foreign).expect(404); await get(`/payments/${created.paymentId}`, foreign).expect(404);
    const order = (await inspect(buyer, created.checkoutId)).storeOrders[0]!; await get(`/orders/${order.id}`, foreign).expect(404);
  });
  test("zero-total capture, Int64 boundary, per-store rounding and commission extremes stay exact", async () => {
    try {
      for (const [rateBps, amounts] of [[0, [0n]], [500, [10n, 30n]], [500, [9223372036854775800n]], [10000, [9223372036854775807n]]] as const) {
        await db.platformSetting.update({ where: { key: "commissionRateBps" }, data: { value: rateBps, version: { increment: 1 } } });
        const buyer = await actor();
        for (const amount of amounts) { const f = await fixture(); await add(buyer, (await simple(f, amount)).id); }
        const created = await checkout(buyer), result = await confirm(buyer, created.paymentId);
        assert.equal(result.status, 200, JSON.stringify(result.body));
        const orders = await db.storeOrder.findMany({ where: { checkoutOrderId: created.checkoutId }, include: { paymentAllocation: true } });
        if (rateBps === 500 && amounts[0] === 9223372036854775800n) {
          assert.equal(orders[0]!.platformFeeMinor, 461168601842738790n);
          assert.equal(orders[0]!.paymentAllocation!.platformFeeMinor, 461168601842738790n);
        }
        assert.equal(orders.reduce((sum, order) => sum + order.itemsSubtotalMinor, 0n), amounts.reduce((sum, amount) => sum + amount, 0n));
        for (const order of orders) {
          const fee = (order.itemsSubtotalMinor * BigInt(rateBps) + 5000n) / 10000n;
          assert.equal(order.platformFeeMinor, fee); assert.equal(order.sellerAmountMinor, order.itemsSubtotalMinor - fee);
          assert.equal(order.paymentAllocation!.platformFeeMinor, fee); assert.equal(order.paymentAllocation!.grossAmountMinor, order.itemsSubtotalMinor);
        }
        if (rateBps === 500 && amounts.length === 2) assert.deepEqual(orders.map(order => order.platformFeeMinor).sort((a, b) => Number(a - b)), [1n, 2n]);
      }
    } finally { await db.platformSetting.update({ where: { key: "commissionRateBps" }, data: { value: 500, version: { increment: 1 } } }); }
    const buyer = await actor(), f = await fixture(), max = await simple(f, 9223372036854775807n), one = await simple(f, 1n);
    await add(buyer, max.id); await add(buyer, one.id);
    code(await post("/checkout/preview", buyer, { expectedCartVersion: (await cart(buyer)).version, delivery }).expect(409), "CHECKOUT_AMOUNT_LIMIT_EXCEEDED");
    assert.equal(await db.checkoutQuote.count({ where: { buyerId: buyer.id } }), 0);
    const malformedBuyer = await actor(); await add(malformedBuyer, one.id);
    await db.platformSetting.update({ where: { key: "commissionRateBps" }, data: { value: "500", version: { increment: 1 } } });
    try { code(await post("/checkout/preview", malformedBuyer, { expectedCartVersion: (await cart(malformedBuyer)).version, delivery }).expect(503), "COMMISSION_NOT_CONFIGURED"); }
    finally { await db.platformSetting.update({ where: { key: "commissionRateBps" }, data: { value: 500, version: { increment: 1 } } }); }
    assert.equal(await db.checkoutQuote.count({ where: { buyerId: malformedBuyer.id } }), 0);
  });
  test("create checks each price in either direction and exact metadata while stock growth does not stale a quote", async () => {
    const buyer = await actor(), f = await fixture(), p = await simple(f, 100n); await add(buyer, p.id);
    let quote = await preview(buyer); await db.product.update({ where: { id: p.id }, data: { priceMinor: 90n } });
    const key = randomUUID(), body = { quoteId: quote.quoteId, quoteToken: quote.quoteToken };
    const changed = await post("/checkouts", buyer, body, key).expect(409); code(changed, "PRICE_CHANGED");
    assert.equal(changed.body.error.details.priceChanges[0].oldUnitPriceMinor, "100"); assert.equal(changed.body.error.details.priceChanges[0].newUnitPriceMinor, "90");
    await db.product.update({ where: { id: p.id }, data: { priceMinor: 100n } });
    assert.deepEqual((await post("/checkouts", buyer, body, key).expect(409)).body, changed.body);
    quote = await preview(buyer); await db.product.update({ where: { id: p.id }, data: { name: "Нова публічна назва" } });
    code(await post("/checkouts", buyer, { quoteId: quote.quoteId, quoteToken: quote.quoteToken }).expect(409), "CHECKOUT_QUOTE_STALE");
    quote = await preview(buyer); await db.product.update({ where: { id: p.id }, data: { stockQuantity: 30 } });
    await checkout(buyer, quote);
  });
  test("failure/retry/capture is atomic across stores, real variants and own-store buyer with exact allocations", async () => {
    const own = await fixture(), other = await fixture(), a = await simple(own, 10n), b = await simple(other, 30n), v = await variants(other);
    const buyer = own.owner; await add(buyer, a.id); await add(buyer, b.id); await add(buyer, v.product.id, 2, v.variants[0]!.id); await add(buyer, v.product.id, 3, v.variants[1]!.id);
    const created = await checkout(buyer), beforeCart = await cart(buyer), failureKey = randomUUID();
    const failed = await confirm(buyer, created.paymentId, "FAILURE", failureKey); assert.equal(failed.status, 200);
    assert.equal(failed.body.data.paymentStatus, "FAILED"); assert.equal(failed.body.data.cart, null); await assertNoCapture(created.checkoutId);
    assert.equal((await cart(buyer)).version, beforeCart.version);
    assert.deepEqual((await confirm(buyer, created.paymentId, "FAILURE", failureKey)).body, failed.body);
    code(await confirm(buyer, created.paymentId, "SUCCESS").then(response => { assert.equal(response.status, 409); return response; }), "STATUS_CONFLICT");
    const retried = (await post(`/checkouts/${created.checkoutId}/payments`, buyer, {}).expect(201)).body.data;
    // Same timestamp cannot let UUID ordering hide the new attempt; publicNumber defines attempt chronology.
    const firstAttempt = await db.payment.findUniqueOrThrow({ where: { id: created.paymentId } });
    await db.payment.update({ where: { id: retried.paymentId }, data: { createdAt: firstAttempt.createdAt } });
    const retryView = await inspect(buyer, created.checkoutId); assert.equal(retryView.latestPayment.id, retried.paymentId); assert.equal(retryView.canPay, true);
    code(await post(`/checkouts/${created.checkoutId}/payments`, buyer, {}).expect(409), "PAYMENT_ATTEMPT_PENDING");
    const key = randomUUID(), paid = await confirm(buyer, retried.paymentId, "SUCCESS", key); assert.equal(paid.status, 200, JSON.stringify(paid.body));
    assert.equal(paid.body.data.cart.changed, true); assert.equal(paid.body.data.cart.version, beforeCart.version + 1);
    assert.deepEqual((await confirm(buyer, retried.paymentId, "SUCCESS", key)).body, paid.body);
    const saved = await inspect(buyer, created.checkoutId); assert.equal(saved.status, "PAID"); assert.equal(saved.totalAmountMinor, "43040");
    assert.equal(saved.storeOrders.length, 2); assert.equal((await cart(buyer)).lineCount, 0);
    assert.deepEqual((await db.productVariant.findMany({ where: { productId: v.product.id }, orderBy: { stockQuantity: "asc" } })).map(row => row.stockQuantity), [7, 8]);
    assert.equal((await db.product.findUniqueOrThrow({ where: { id: v.product.id } })).stockQuantity, null);
    assert.equal((await db.product.findUniqueOrThrow({ where: { id: v.product.id } })).version, v.product.version + 1);
    assert.equal(await db.inventoryMovement.count({ where: { orderItem: { storeOrder: { checkoutOrderId: created.checkoutId } } } }), 4);
    const orders = await db.storeOrder.findMany({ where: { checkoutOrderId: created.checkoutId }, include: { paymentAllocation: true, items: true } });
    for (const order of orders) {
      assert.equal(order.items.reduce((sum, item) => sum + item.unitPriceMinor * BigInt(item.quantity), 0n), order.itemsSubtotalMinor);
      assert.equal(order.platformFeeMinor, (order.itemsSubtotalMinor * 500n + 5000n) / 10000n);
      assert.equal(order.paymentAllocation!.grossAmountMinor, order.itemsSubtotalMinor); assert.equal(order.paymentAllocation!.status, "HELD");
      assert.equal(order.paymentAllocation!.sellerAmountMinor + order.paymentAllocation!.platformFeeMinor, order.itemsSubtotalMinor);
    }
    assert.equal(orders.find(order => order.storeId === own.store.id)!.platformFeeMinor, 1n);
    assert.equal(await db.notification.count({ where: { entityId: created.checkoutId, type: "CHECKOUT_PAID" } }), 1);
    assert.equal(await db.notification.count({ where: { entityId: { in: orders.map(order => order.id) }, type: "ORDER_PAID" } }), 2);
    assert.equal(await db.notification.count({ where: { recipientUserId: buyer.id, context: "SELLER", type: "ORDER_PAID", entityId: { in: orders.map(order => order.id) } } }), 1);
  });
  test("capture uses immutable display/delivery and commission but rejects price drift before any stock write", async () => {
    const buyer = await actor(), f = await fixture(), p = await simple(f, 100n), added = await add(buyer, p.id, 2), created = await checkout(buyer);
    const key = randomUUID(); await db.product.update({ where: { id: p.id }, data: { priceMinor: 110n } });
    const changed = await confirm(buyer, created.paymentId, "SUCCESS", key); assert.equal(changed.status, 409); code(changed, "PRICE_CHANGED");
    assert.ok(changed.body.error.details.priceChanges[0].orderItemId); assert.equal(changed.body.error.details.priceChanges[0].sourceCartItemId, undefined);
    await assertNoCapture(created.checkoutId); assert.equal((await db.product.findUniqueOrThrow({ where: { id: p.id } })).stockQuantity, 20);
    await db.product.update({ where: { id: p.id }, data: { priceMinor: 100n, name: "Пізніше змінена назва" } });
    await db.store.update({ where: { id: f.store.id }, data: { name: "Пізніше змінений магазин" } });
    await db.user.update({ where: { id: buyer.id }, data: { firstName: "Пізніше змінений профіль" } });
    assert.deepEqual((await confirm(buyer, created.paymentId, "SUCCESS", key)).body, changed.body);
    await db.platformSetting.update({ where: { key: "commissionRateBps" }, data: { value: 1000, version: { increment: 1 } } });
    try {
      const paid = await confirm(buyer, created.paymentId); assert.equal(paid.status, 200, JSON.stringify(paid.body));
      const saved = await inspect(buyer, created.checkoutId);
      assert.equal(saved.storeOrders[0]!.store.name, "Крамниця замовлення"); assert.equal(saved.storeOrders[0]!.items[0]!.productName, "Погоджений товар");
      assert.deepEqual(saved.delivery, delivery); assert.equal((await db.storeOrder.findFirstOrThrow({ where: { checkoutOrderId: created.checkoutId } })).commissionRateBps, 500);
      assert.equal(await db.cartItem.count({ where: { id: added.itemId } }), 0);
    } finally { await db.platformSetting.update({ where: { key: "commissionRateBps" }, data: { value: 500, version: { increment: 1 } } }); }
  });
  test("partial cart cleanup preserves later quantities, selection and removed/re-added identities", async () => {
    const buyer = await actor(), f = await fixture(), p = await simple(f), second = await simple(f), one = await add(buyer, p.id, 2), two = await add(buyer, second.id, 2);
    const created = await checkout(buyer); await add(buyer, p.id, 3);
    let current = await cart(buyer);
    const deselected = await request(app).patch("/api/v1/cart/selection").set("Authorization", buyer.bearer).set("Origin", process.env.APP_ORIGIN!).set("Idempotency-Key", randomUUID())
      .send({ expectedVersion: current.version, cartItemIds: [one.itemId], isSelected: false }).expect(200);
    await request(app).delete(`/api/v1/cart/items/${two.itemId}`).set("Authorization", buyer.bearer).set("Origin", process.env.APP_ORIGIN!).set("Idempotency-Key", randomUUID())
      .send({ expectedVersion: deselected.body.data.version }).expect(200);
    const readded = await add(buyer, second.id, 4); assert.notEqual(readded.itemId, two.itemId);
    const oldRow = await db.cartItem.findUniqueOrThrow({ where: { id: one.itemId } });
    const paid = await confirm(buyer, created.paymentId); assert.equal(paid.status, 200, JSON.stringify(paid.body));
    current = await cart(buyer); const lines = current.groups.flatMap(group => group.items);
    assert.equal(lines.find(row => row.id === one.itemId)!.quantity, 3); assert.equal(lines.find(row => row.id === one.itemId)!.isSelected, false);
    assert.equal(lines.find(row => row.id === readded.itemId)!.quantity, 4); assert.equal(current.version, readded.version + 1);
    const afterRow = await db.cartItem.findUniqueOrThrow({ where: { id: one.itemId } });
    assert.deepEqual(afterRow.displaySnapshot, oldRow.displaySnapshot); assert.equal(afterRow.addedAt.toISOString(), oldRow.addedAt.toISOString());
    assert.equal(afterRow.addedUnitPriceMinor, oldRow.addedUnitPriceMinor);
  });
  test("expiry commits its error with cancelled open attempt once and preserves an earlier failed attempt", async () => {
    const buyer = await actor(), f = await fixture(), p = await simple(f); await add(buyer, p.id);
    const created = await checkout(buyer); assert.equal((await confirm(buyer, created.paymentId, "FAILURE")).status, 200);
    const retried = (await post(`/checkouts/${created.checkoutId}/payments`, buyer, {}).expect(201)).body.data;
    await db.checkoutOrder.update({ where: { id: created.checkoutId }, data: { createdAt: new Date(Date.now() - 1900000), expiresAt: new Date(Date.now() - 1000) } });
    const before = await cart(buyer), key = randomUUID(), expired = await confirm(buyer, retried.paymentId, "SUCCESS", key);
    assert.equal(expired.status, 409); code(expired, "CHECKOUT_EXPIRED");
    assert.deepEqual((await confirm(buyer, retried.paymentId, "SUCCESS", key)).body, expired.body);
    assert.equal(await expireCheckoutIfDue(created.checkoutId), true);
    const saved = await inspect(buyer, created.checkoutId); assert.equal(saved.status, "EXPIRED"); assert.equal(saved.canPay, false); assert.equal(saved.canRetry, false);
    assert.equal((await db.payment.findUniqueOrThrow({ where: { id: created.paymentId } })).status, "FAILED");
    assert.equal((await db.payment.findUniqueOrThrow({ where: { id: retried.paymentId } })).status, "CANCELLED");
    code(await post(`/checkouts/${created.checkoutId}/payments`, buyer, {}).expect(409), "CHECKOUT_EXPIRED");
    code(await confirm(buyer, created.paymentId, "SUCCESS").then(response => { assert.equal(response.status, 409); return response; }), "CHECKOUT_EXPIRED");
    assert.equal(await db.notification.count({ where: { entityId: created.checkoutId, type: "CHECKOUT_EXPIRED" } }), 1);
    assert.equal(saved.storeOrders[0]!.history.filter(event => event.toStatus === "EXPIRED").length, 1);
    assert.equal((await cart(buyer)).version, before.version); assert.equal((await db.product.findUniqueOrThrow({ where: { id: p.id } })).stockQuantity, 20);
    assert.equal(await db.paymentAllocation.count({ where: { checkoutOrderId: created.checkoutId } }), 0);
  });
  test("blocked buyers retain own paid history only; list pagination and private reads are strict", async () => {
    const buyer = await actor(), f = await fixture(), p = await simple(f); await add(buyer, p.id);
    const paid = await checkout(buyer); assert.equal((await confirm(buyer, paid.paymentId)).status, 200);
    await add(buyer, p.id); const pending = await checkout(buyer);
    const paidOrder = (await inspect(buyer, paid.checkoutId)).storeOrders[0]!;
    await db.store.update({ where: { id: f.store.id }, data: { status: "BLOCKED", name: "PRIVATE STORE EDIT" } });
    await db.user.update({ where: { id: buyer.id }, data: { status: "BLOCKED" } });
    const history = await get("/orders", buyer).expect(200); assert.equal(history.body.data.total, 1); assert.equal(history.body.data.items[0].id, paidOrder.id);
    assert.equal(history.body.data.items[0].store.name, "Крамниця замовлення"); assert.equal(history.body.data.items[0].store.href, null);
    await get(`/checkouts/${paid.checkoutId}`, buyer).expect(200); await get(`/payments/${paid.paymentId}`, buyer).expect(200); await get(`/orders/${paidOrder.id}`, buyer).expect(200);
    code(await get(`/checkouts/${pending.checkoutId}`, buyer).expect(403), "ACCOUNT_BLOCKED");
    await post("/checkout/preview", buyer, { expectedCartVersion: 1, delivery }).expect(403);
    for (const query of ["?page=01", "?pageSize=101", "?page=2147483647&pageSize=100", "?buyerId=forged", "?status=WRONG"])
      await get(`/orders${query}`, buyer).expect(400);
    const response = await get(`/orders/${paidOrder.id}`, buyer).expect(200); assert.equal(response.headers["cache-control"], "no-store");
  });
});
after(async () => { await db.$disconnect(); });
