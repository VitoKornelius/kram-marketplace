import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import request from "supertest";
import { errorCode, resolutionDelivery, resolutionFixtures, type ResolutionActor } from "./helpers/resolution-fixtures.js";
import { holdFulfillmentLock, waitForFulfillmentBlock } from "./helpers/fulfillment-fixtures.js";

const database = process.env.DATABASE_TEST_URL;
if (database) assert.match(decodeURIComponent(new URL(database).pathname), /(?:^|[_/-])test(?:ing)?(?:$|[_-])/i);
process.env.DATABASE_URL = database ?? "postgresql://test:test@127.0.0.1:1/checkout_scoped_test";
process.env.NODE_ENV = "test"; process.env.JWT_SECRET = "checkout-scoped-integration-".repeat(6);
process.env.APP_ORIGIN = "http://localhost:8088"; process.env.LOG_LEVEL = "silent";
const { createApp } = await import("../src/app.js"), { db } = await import("../src/db.js"), { signAccess } = await import("../src/auth/crypto.js");
const { previewInput, createInput } = await import("../src/checkout/validation.js");
const { readQuoteSnapshot } = await import("../src/checkout/snapshot.js");
const app = createApp({ credentialLimit: 1000, mailer: async () => {} });
const f = resolutionFixtures(db, app, signAccess, process.env.DATABASE_URL);
function mutate(method: "patch" | "delete", path: string, buyer: ResolutionActor, body: object) {
  return request(app)[method](`/api/v1${path}`).set("Authorization", buyer.bearer).set("Origin", process.env.APP_ORIGIN!)
    .set("Idempotency-Key", randomUUID()).send(body);
}
async function fixture() {
  const buyer = await f.actor(), store = await f.shop(), otherStore = await f.shop();
  const chosen = await f.product(store), unrelated = await f.product(otherStore);
  const first = (await f.post("/cart/items", buyer, { productId: chosen.id, variantId: null, quantity: 2 }).expect(201)).body.data;
  const other = (await f.post("/cart/items", buyer, { productId: unrelated.id, variantId: null, quantity: 1 }).expect(201)).body.data;
  const deselected = (await mutate("patch", "/cart/selection", buyer,
    { cartItemIds: [first.itemId], isSelected: false, expectedVersion: other.version }).expect(200)).body.data;
  return { buyer, chosen, unrelated, first, other, version: deselected.version };
}
function preview(flow: Awaited<ReturnType<typeof fixture>>, sourceCartItemIds: string[] | undefined = [flow.first.itemId]) {
  return f.post("/checkout/preview", flow.buyer, { expectedCartVersion: flow.version, delivery: resolutionDelivery,
    ...(sourceCartItemIds ? { sourceCartItemIds } : {}) });
}
function create(buyer: ResolutionActor, quote: { quoteId: string; quoteToken: string }, key = randomUUID()) {
  return f.post("/checkouts", buyer, { quoteId: quote.quoteId, quoteToken: quote.quoteToken }, key);
}

test("optional scope is strict, normalized, unique and bounded; create accepts only the quote", () => {
  const a = randomUUID(), b = randomUUID(), base = { expectedCartVersion: 1, delivery: resolutionDelivery };
  assert.equal(previewInput.safeParse(base).success, true);
  assert.equal("sourceCartItemIds" in previewInput.parse(base), false);
  assert.deepEqual(previewInput.parse({ ...base, sourceCartItemIds: [b.toUpperCase(), a] }).sourceCartItemIds, [a, b].sort());
  for (const sourceCartItemIds of [[], [a, a.toUpperCase()], ["not-a-uuid"], [null], null, "one", Array.from({ length: 201 }, () => randomUUID())])
    assert.equal(previewInput.safeParse({ ...base, sourceCartItemIds }).success, false);
  assert.equal(createInput.safeParse({ quoteId: a, quoteToken: Buffer.alloc(32).toString("base64url"), sourceCartItemIds: [b] }).success, false);
});

describe("server-bound Buy now checkout scope", { skip: !database, concurrency: false }, () => {
  before(f.setup);
  after(async () => { try { await f.retire(); } finally { await db.$disconnect(); } });

  test("an unselected chosen row is purchased alone; unrelated selected rows remain byte-for-byte unchanged", async () => {
    const flow = await fixture();
    const before = await db.cartItem.findMany({ where: { cart: { userId: flow.buyer.id } }, orderBy: { id: "asc" } });
    const unrelatedProduct = await db.product.findUniqueOrThrow({ where: { id: flow.unrelated.id } });
    const quote = (await preview(flow).expect(200)).body.data;
    assert.deepEqual(quote.sourceCartItemIds, [flow.first.itemId]);
    assert.deepEqual(quote.stores.flatMap((store: { items: { cartItemId: string }[] }) => store.items.map(item => item.cartItemId)), [flow.first.itemId]);
    assert.equal(quote.totalAmountMinor, "20000"); assert.equal(quote.stores.length, 1);
    assert.deepEqual(await db.cartItem.findMany({ where: { cart: { userId: flow.buyer.id } }, orderBy: { id: "asc" } }), before);
    const stored = await db.checkoutQuote.findUniqueOrThrow({ where: { id: quote.quoteId } });
    assert.deepEqual(readQuoteSnapshot(stored.snapshot).sourceCartItemIds, [flow.first.itemId]);
    const key = randomUUID(), created = await create(flow.buyer, quote, key).expect(201);
    const paymentKey = randomUUID(), path = `/payments/${created.body.data.paymentId}/confirm-demo`;
    const captured = await f.post(path, flow.buyer, { outcome: "SUCCESS" }, paymentKey).expect(200);
    const remaining = await db.cartItem.findMany({ where: { cart: { userId: flow.buyer.id } } });
    assert.deepEqual(remaining, [before.find(item => item.id === flow.other.itemId)]);
    assert.equal(remaining[0]!.isSelected, true);
    assert.equal((await db.product.findUniqueOrThrow({ where: { id: flow.chosen.id } })).stockQuantity, 18);
    assert.deepEqual(await db.product.findUniqueOrThrow({ where: { id: flow.unrelated.id } }), unrelatedProduct);
    const saved = (await f.get(`/checkouts/${created.body.data.checkoutId}`, flow.buyer).expect(200)).body.data;
    assert.equal(saved.storeOrders.length, 1); assert.equal(saved.storeOrders[0].items.length, 1); assert.equal(saved.storeOrders[0].items[0].quantity, 2);
    assert.deepEqual((await create(flow.buyer, quote, key).expect(201)).body, created.body);
    assert.deepEqual((await f.post(path, flow.buyer, { outcome: "SUCCESS" }, paymentKey).expect(200)).body, captured.body);
    assert.equal(await db.inventoryMovement.count({ where: { orderItem: { storeOrder: { checkoutOrderId: created.body.data.checkoutId } } } }), 1);
    await f.post("/checkouts", flow.buyer, { quoteId: quote.quoteId, quoteToken: quote.quoteToken, sourceCartItemIds: [flow.other.itemId] }).expect(400);
  });

  test("omitting scope preserves selected-cart behavior and stored legacy snapshot shape", async () => {
    const flow = await fixture();
    const quote = (await f.post("/checkout/preview", flow.buyer, { expectedCartVersion: flow.version, delivery: resolutionDelivery }).expect(200)).body.data;
    assert.equal("sourceCartItemIds" in quote, false);
    assert.deepEqual(quote.stores.flatMap((store: { items: { cartItemId: string }[] }) => store.items.map(item => item.cartItemId)), [flow.other.itemId]);
    const stored = readQuoteSnapshot((await db.checkoutQuote.findUniqueOrThrow({ where: { id: quote.quoteId } })).snapshot);
    assert.equal("sourceCartItemIds" in stored, false);
    const created = (await create(flow.buyer, quote).expect(201)).body.data;
    await f.post(`/payments/${created.paymentId}/confirm-demo`, flow.buyer, { outcome: "SUCCESS" }).expect(200);
    const remaining = await db.cartItem.findMany({ where: { cart: { userId: flow.buyer.id } } });
    assert.equal(remaining.length, 1); assert.equal(remaining[0]!.id, flow.first.itemId); assert.equal(remaining[0]!.isSelected, false);
  });

  test("multiple chosen rows use canonical scope while malformed or mismatched persisted scope is rejected", async () => {
    const flow = await fixture(), ids = [flow.other.itemId, flow.first.itemId];
    const quote = (await preview(flow, ids).expect(200)).body.data;
    assert.deepEqual(quote.sourceCartItemIds, [...ids].sort()); assert.equal(quote.totalAmountMinor, "30000");
    const stored = readQuoteSnapshot((await db.checkoutQuote.findUniqueOrThrow({ where: { id: quote.quoteId } })).snapshot);
    for (const sourceCartItemIds of [[flow.first.itemId], [flow.first.itemId, randomUUID()], [], [...ids].sort().reverse()])
      assert.throws(() => readQuoteSnapshot({ ...stored, sourceCartItemIds }), (error: unknown) => (error as { code: string }).code === "CHECKOUT_QUOTE_STALE");
    const created = (await create(flow.buyer, quote).expect(201)).body.data;
    await f.post(`/payments/${created.paymentId}/confirm-demo`, flow.buyer, { outcome: "SUCCESS" }).expect(200);
    assert.equal(await db.cartItem.count({ where: { cart: { userId: flow.buyer.id } } }), 0);
    assert.equal(await db.storeOrder.count({ where: { checkoutOrderId: created.checkoutId } }), 2);
  });

  test("foreign, nonexistent and deleted scope IDs fail without exposing or silently dropping rows", async () => {
    const flow = await fixture(), foreign = await f.actor();
    const foreignAdd = (await f.post("/cart/items", foreign, { productId: flow.chosen.id, variantId: null, quantity: 1 }).expect(201)).body.data;
    for (const ids of [[foreignAdd.itemId], [randomUUID()], [flow.first.itemId, foreignAdd.itemId]])
      errorCode(await preview(flow, ids).expect(404), "RESOURCE_NOT_FOUND");
    for (const ids of [[flow.first.itemId, flow.first.itemId], [], ["forged"]]) await preview(flow, ids).expect(400);
    await mutate("delete", `/cart/items/${flow.first.itemId}`, flow.buyer, { expectedVersion: flow.version }).expect(200);
    errorCode(await preview({ ...flow, version: flow.version + 1 }).expect(404), "RESOURCE_NOT_FOUND");
    assert.equal(await db.checkoutQuote.count({ where: { buyerId: flow.buyer.id } }), 0);
    assert.equal(await db.checkoutOrder.count({ where: { buyerId: flow.buyer.id } }), 0);
  });

  for (const change of ["quantity", "selection", "remove"] as const)
    test(`a ${change} change after scoped preview retains the global cart-version conflict`, async () => {
      const flow = await fixture(), quote = (await preview(flow).expect(200)).body.data;
      if (change === "quantity") await mutate("patch", `/cart/items/${flow.first.itemId}`, flow.buyer, { expectedVersion: flow.version, quantity: 3 }).expect(200);
      else if (change === "selection") await mutate("patch", "/cart/selection", flow.buyer, { expectedVersion: flow.version, cartItemIds: [flow.other.itemId], isSelected: false }).expect(200);
      else await mutate("delete", `/cart/items/${flow.first.itemId}`, flow.buyer, { expectedVersion: flow.version }).expect(200);
      errorCode(await create(flow.buyer, quote).expect(409), "VERSION_CONFLICT");
      assert.equal(await db.checkoutOrder.count({ where: { buyerId: flow.buyer.id } }), 0);
    });

  for (const change of ["price", "stock"] as const)
    test(`a ${change} change still rejects scoped checkout without taking unrelated selected rows`, async () => {
      const flow = await fixture(), quote = (await preview(flow).expect(200)).body.data;
      const before = await db.cartItem.findMany({ where: { cart: { userId: flow.buyer.id } }, orderBy: { id: "asc" } });
      await db.product.update({ where: { id: flow.chosen.id }, data: change === "price" ? { priceMinor: 11000n } : { stockQuantity: 1 } });
      errorCode(await create(flow.buyer, quote).expect(409), change === "price" ? "PRICE_CHANGED" : "INSUFFICIENT_STOCK");
      assert.equal(await db.checkoutOrder.count({ where: { buyerId: flow.buyer.id } }), 0);
      assert.deepEqual(await db.cartItem.findMany({ where: { cart: { userId: flow.buyer.id } }, orderBy: { id: "asc" } }), before);
    });

  test("concurrent quantity edit after preview discovery is reread under locks", async () => {
    const flow = await fixture();
    const barrier = await holdFulfillmentLock(db,
      tx => tx.$queryRaw`SELECT id FROM "User" WHERE id = ${flow.buyer.id}::uuid FOR NO KEY UPDATE`,
      async tx => {
        await tx.cartItem.update({ where: { id: flow.first.itemId }, data: { quantity: 3 } });
        await tx.cart.update({ where: { userId: flow.buyer.id }, data: { version: { increment: 1 } } });
      });
    const pending = preview(flow).then(response => response);
    try { await waitForFulfillmentBlock(db, barrier.pid); }
    finally { barrier.release(); try { await barrier.done; } finally { await Promise.allSettled([pending]); } }
    const response = await pending; assert.equal(response.status, 409); errorCode(response, "VERSION_CONFLICT");
    assert.equal(await db.checkoutQuote.count({ where: { buyerId: flow.buyer.id } }), 0);
  });
});
