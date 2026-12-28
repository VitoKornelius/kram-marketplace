import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import type { Response, Test } from "supertest";
import { resolutionFixtures } from "./helpers/resolution-fixtures.js";
import { holdFulfillmentLock, waitForFulfillmentBlock } from "./helpers/fulfillment-fixtures.js";

const testDatabase = process.env.DATABASE_TEST_URL;
if (testDatabase) {
  const url = new URL(testDatabase);
  assert.ok(["postgres:", "postgresql:"].includes(url.protocol));
  assert.match(decodeURIComponent(url.pathname.slice(1)), /(?:^|[_-])test(?:ing)?(?:$|[_-])/i,
    "Stock races require an explicitly named isolated test database");
}
process.env.DATABASE_URL = testDatabase ?? "postgresql://test:test@127.0.0.1:1/resolution_stock_races_test";
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "resolution-stock-races-test-only-secret-".repeat(4);
process.env.APP_ORIGIN = "http://localhost:8088";
process.env.COOKIE_SECURE = "false";
process.env.LOG_LEVEL = "silent";
const { createApp } = await import("../src/app.js");
const { db } = await import("../src/db.js");
const { signAccess } = await import("../src/auth/crypto.js");
const app = createApp({ credentialLimit: 1000, mailer: async () => {} });
const fixtures = resolutionFixtures(db, app, signAccess, testDatabase ?? process.env.DATABASE_URL);
const { actor, shop, product, checkout, post } = fixtures;

// Catalogue/auth construction is shared. Both checkouts, captures, refunds and
// adjustments use HTTP. Expectations below are arithmetic over initial stock
// and ordered commands, independent of the production mutation implementation.
async function orderedStockRace(productIds: string[], first: () => Test, second: () => Test): Promise<[Response, Response]> {
  const sorted = [...productIds].sort();
  const barrier = await holdFulfillmentLock(db, async tx => {
    for (const id of sorted) await tx.$queryRaw`SELECT id FROM "Product" WHERE id = ${id}::uuid FOR UPDATE`;
  });
  const leading = first().timeout({ response: 12_000, deadline: 15_000 }).then(response => response);
  let following: Promise<Response> | undefined;
  try {
    const [firstPid] = await waitForFulfillmentBlock(db, barrier.pid);
    assert.ok(firstPid);
    following = second().timeout({ response: 12_000, deadline: 15_000 }).then(response => response);
    // Shared seller User locks must put the second operation behind the first.
    // This proves execution order without depending on request timing or FIFO.
    await waitForFulfillmentBlock(db, firstPid);
    await waitForFulfillmentBlock(db, barrier.pid, 2);
  } finally {
    barrier.release(); await barrier.done;
    await Promise.allSettled([leading, ...(following ? [following] : [])]);
  }
  assert.ok(following);
  return Promise.all([leading, following]);
}

async function orderGraph(id: string) {
  return db.storeOrder.findUniqueOrThrow({ where: { id }, include: {
    items: { orderBy: { id: "asc" } }, shipment: true, cancellation: true,
    statusHistory: { orderBy: { id: "asc" } },
    paymentAllocation: { include: { statusHistory: { orderBy: { id: "asc" } } } },
    checkoutOrder: { include: { successfulPayment: true } },
  } });
}

after(() => db.$disconnect());
describe("resolution shared-stock races through actual HTTP checkout", { skip: !testDatabase, concurrency: false }, () => {
  before(fixtures.setup); after(fixtures.retire);
  for (const competitor of ["adjustment", "capture", "cancellation"] as const) for (const first of ["target", "competitor"] as const)
    test(`${first} first: paid cancellation versus ${competitor} preserves exact simple and variant stock chains`, async () => {
      const seller = await shop(), buyerA = await actor(), buyerB = await actor();
      const simple = await product(seller), variant = await product(seller, true);
      assert.ok(variant.variantId);
      const checkoutA = await checkout(buyerA, [{ product: simple, quantity: 2 }, { product: variant, quantity: 3 }]);
      const orderA = await orderGraph(checkoutA.read.storeOrders[0]!.id);
      const checkoutB = competitor === "adjustment" ? null
        : await checkout(buyerB, [{ product: simple, quantity: 4 }, { product: variant, quantity: 5 }], competitor === "cancellation");
      const orderB = checkoutB ? await orderGraph(checkoutB.read.storeOrders[0]!.id) : null;
      const productIds = [simple.id, variant.id];
      const beforeProducts = await db.product.findMany({ where: { id: { in: productIds } }, orderBy: { id: "asc" } });
      const beforeVariant = await db.productVariant.findUniqueOrThrow({ where: { id: variant.variantId } });
      const movementWhere = { OR: [{ productId: simple.id }, { variantId: variant.variantId }] };
      const previousMovements = await db.inventoryMovement.findMany({ where: movementWhere, orderBy: { id: "asc" } });
      const beforeIds = new Set(previousMovements.map(row => row.id));
      const targetKey = randomUUID(), competitorKey = randomUUID();
      const cancelA = () => post(`/orders/${orderA.id}/cancel`, buyerA,
        { expectedVersion: orderA.version, reason: "BUYER_CHANGED_MIND" }, targetKey);
      // The current seller API accepts a versioned delta. Express an absolute
      // desired stock against the observed snapshot; stale intent must reject.
      const desiredStock = 25, adjustmentDelta = desiredStock - beforeVariant.stockQuantity;
      const adjustmentVersion = beforeProducts.find(row => row.id === variant.id)!.version;
      const compete = () => competitor === "adjustment"
        ? post("/seller/inventory/adjustments", seller.owner,
          { variantId: variant.variantId, expectedVersion: adjustmentVersion, quantityDelta: adjustmentDelta,
            reason: "Counted stock is 25 before concurrent paid cancellation" }, competitorKey)
        : competitor === "capture"
          ? post(`/payments/${checkoutB!.created.paymentId}/confirm-demo`, buyerB, { outcome: "SUCCESS" }, competitorKey)
          : post(`/orders/${orderB!.id}/cancel`, buyerB,
            { expectedVersion: orderB!.version, reason: "BUYER_ORDER_MISTAKE" }, competitorKey);
      const [leading, following] = await orderedStockRace(productIds,
        first === "target" ? cancelA : compete, first === "target" ? compete : cancelA);
      assert.equal(leading.status, 200, JSON.stringify(leading.body));
      const staleAdjustment = competitor === "adjustment" && first === "target";
      assert.equal(following.status, staleAdjustment ? 409 : 200, JSON.stringify(following.body));
      if (staleAdjustment) assert.equal(following.body.error.code, "VERSION_CONFLICT");

      const currentA = await orderGraph(orderA.id);
      assert.equal(currentA.status, "CANCELLED"); assert.equal(currentA.version, orderA.version + 1);
      assert.equal(currentA.paymentAllocation!.status, "REFUNDED");
      assert.equal(currentA.paymentAllocation!.version, orderA.paymentAllocation!.version + 1);
      assert.equal(currentA.checkoutOrder.status, "PAID"); assert.equal(currentA.checkoutOrder.successfulPayment!.status, "REFUNDED");
      assert.ok(currentA.refundedAt); assert.deepEqual(currentA.refundedAt, currentA.cancelledAt);
      assert.deepEqual(currentA.refundedAt, currentA.paymentAllocation!.refundedAt);
      assert.equal(currentA.shipment, null); assert.deepEqual(currentA.items, orderA.items);
      assert.equal(currentA.statusHistory.filter(row => row.toStatus === "CANCELLED").length, 1);
      assert.equal(currentA.paymentAllocation!.statusHistory.filter(row => row.toStatus === "REFUNDED").length, 1);
      for (const field of ["grossAmountMinor", "platformFeeMinor", "sellerAmountMinor", "commissionRateBps", "currency"] as const)
        assert.equal(currentA.paymentAllocation![field], orderA.paymentAllocation![field]);
      const currentB = orderB ? await orderGraph(orderB.id) : null;
      if (currentB) {
        assert.equal(currentB.status, competitor === "capture" ? "PAID" : "CANCELLED");
        assert.equal(currentB.paymentAllocation!.status, competitor === "capture" ? "HELD" : "REFUNDED");
        assert.equal(currentB.checkoutOrder.status, "PAID");
        assert.equal(currentB.checkoutOrder.successfulPayment!.status, competitor === "capture" ? "PAID" : "REFUNDED");
        assert.deepEqual(currentB.items, orderB!.items); assert.equal(currentB.shipment, null);
        assert.equal(currentB.checkoutOrder.successfulPaymentId, checkoutB!.created.paymentId);
        assert.equal(currentB.cancellation !== null, competitor === "cancellation");
      }

      const allMovements = await db.inventoryMovement.findMany({ where: movementWhere, orderBy: { id: "asc" } });
      assert.deepEqual(allMovements.filter(row => beforeIds.has(row.id)), previousMovements,
        "Concurrent operations never rewrite the original capture history");
      const createdMovements = allMovements.filter(row => !beforeIds.has(row.id));
      assert.equal(createdMovements.length, competitor === "adjustment" ? staleAdjustment ? 2 : 3 : 4);
      assert.equal(new Set(createdMovements.map(row => row.operationKey)).size, createdMovements.length);
      const afterProducts = await db.product.findMany({ where: { id: { in: productIds } }, orderBy: { id: "asc" } });
      const afterVariant = await db.productVariant.findUniqueOrThrow({ where: { id: variant.variantId } });

      for (const target of [{ product: simple, variantId: null, quantityA: 2, quantityB: 4 },
        { product: variant, variantId: variant.variantId, quantityA: 3, quantityB: 5 }]) {
        const parentBefore = beforeProducts.find(row => row.id === target.product.id)!;
        const parentAfter = afterProducts.find(row => row.id === target.product.id)!;
        const initial = target.variantId ? beforeVariant.stockQuantity : parentBefore.stockQuantity!;
        const itemA = orderA.items.find(row => row.productId === target.product.id)!;
        const itemB = orderB?.items.find(row => row.productId === target.product.id);
        const targetEffect = { reason: "ORDER_CANCELLATION", delta: target.quantityA, actorId: buyerA.id, itemId: itemA.id,
          operationKey: `cancellation:${currentA.cancellation!.id}:${itemA.id}` };
        const competitorEffects = competitor === "adjustment"
          ? !staleAdjustment && target.variantId ? [{ reason: "SELLER_ADJUSTMENT", delta: adjustmentDelta, actorId: seller.owner.id,
            itemId: null, operationKey: null }] : []
          : [{ reason: competitor === "capture" ? "PAYMENT_CAPTURE" : "ORDER_CANCELLATION",
            delta: competitor === "capture" ? -target.quantityB : target.quantityB, actorId: buyerB.id, itemId: itemB!.id,
            operationKey: competitor === "capture" ? `payment:${checkoutB!.created.paymentId}:${itemB!.id}`
              : `cancellation:${currentB!.cancellation!.id}:${itemB!.id}` }];
        const expected = first === "target" ? [targetEffect, ...competitorEffects] : [...competitorEffects, targetEffect];
        const actual = createdMovements.filter(row => target.variantId ? row.variantId === target.variantId : row.productId === target.product.id);
        assert.equal(actual.length, expected.length);
        let running = initial;
        for (const effect of expected) {
          const movement = actual.find(row => row.reason === effect.reason && row.orderItemId === effect.itemId)!;
          assert.ok(movement, `Missing ${effect.reason} for ${target.product.id}`);
          assert.equal(movement.quantityBefore, running); assert.equal(movement.quantityDelta, effect.delta);
          running += effect.delta; assert.equal(movement.quantityAfter, running);
          assert.equal(movement.actorUserId, effect.actorId); assert.equal(movement.storeId, seller.store.id);
          assert.equal(movement.productId, target.variantId ? null : target.product.id);
          assert.equal(movement.variantId, target.variantId);
          if (effect.operationKey) assert.equal(movement.operationKey, effect.operationKey);
          else assert.match(movement.operationKey!, /^product-adjust:[a-f0-9-]{36}$/);
        }
        assert.equal(target.variantId ? afterVariant.stockQuantity : parentAfter.stockQuantity, running);
        assert.equal(parentAfter.version, parentBefore.version + expected.length);
        if (target.variantId) assert.equal(parentAfter.stockQuantity, null, "Variant restock must not touch parent stock");
      }
      assert.equal(afterProducts.find(row => row.id === simple.id)!.stockQuantity, competitor === "capture" ? 16 : 20);
      assert.equal(afterVariant.stockQuantity, competitor === "capture" ? 15 : competitor === "adjustment" && !staleAdjustment ? 28 : 20);

      // Lost outcomes or stale seller intent keep their original key: both exact
      // receipts/rejections replay without repeating any stock or money effect.
      const targetResult = first === "target" ? leading : following;
      const competitorResult = first === "target" ? following : leading;
      assert.deepEqual((await cancelA()).body, targetResult.body);
      assert.deepEqual((await compete()).body, competitorResult.body);
      assert.deepEqual(await db.inventoryMovement.findMany({ where: movementWhere, orderBy: { id: "asc" } }), allMovements);
      assert.deepEqual(await db.product.findMany({ where: { id: { in: productIds } }, orderBy: { id: "asc" } }), afterProducts);
      assert.deepEqual(await db.productVariant.findUniqueOrThrow({ where: { id: variant.variantId } }), afterVariant);
      assert.deepEqual(await orderGraph(orderA.id), currentA);
      if (currentB) assert.deepEqual(await orderGraph(currentB.id), currentB);
    });

  test("reciprocal Store owners cancel their purchases without User-lock inversion or duplicate refunds/restock", async () => {
    const ownerA = await actor(), ownerB = await actor(), storeA = await shop(ownerA), storeB = await shop(ownerB);
    const productA = await product(storeA), productB = await product(storeB);
    const purchaseA = await checkout(ownerA, [{ product: productB, quantity: 2 }]);
    const purchaseB = await checkout(ownerB, [{ product: productA, quantity: 3 }]);
    const beforeOrders = await Promise.all([orderGraph(purchaseA.read.storeOrders[0]!.id), orderGraph(purchaseB.read.storeOrders[0]!.id)]);
    const productIds = [productA.id, productB.id];
    const beforeProducts = await db.product.findMany({ where: { id: { in: productIds } }, orderBy: { id: "asc" } });
    const beforeMovements = await db.inventoryMovement.findMany({ where: { productId: { in: productIds } }, orderBy: { id: "asc" } });
    const beforeMovementIds = new Set(beforeMovements.map(row => row.id));
    const beforeCarts = await db.cart.findMany({ where: { userId: { in: [ownerA.id, ownerB.id] } }, orderBy: { id: "asc" },
      include: { items: { orderBy: { id: "asc" } } } });
    const keys = [randomUUID(), randomUUID()];
    const commands = [() => post(`/orders/${beforeOrders[0]!.id}/cancel`, ownerA,
      { expectedVersion: beforeOrders[0]!.version, reason: "BUYER_CHANGED_MIND" }, keys[0]!),
    () => post(`/orders/${beforeOrders[1]!.id}/cancel`, ownerB,
      { expectedVersion: beforeOrders[1]!.version, reason: "BUYER_ORDER_MISTAKE" }, keys[1]!)];
    const higherUserId = [ownerA.id, ownerB.id].sort()[1]!;
    const barrier = await holdFulfillmentLock(db,
      tx => tx.$queryRaw`SELECT id FROM "User" WHERE id = ${higherUserId}::uuid FOR NO KEY UPDATE`);
    const first = commands[0]!().timeout({ response: 12_000, deadline: 15_000 }).then(response => response);
    let second: Promise<Response> | undefined;
    try {
      const [firstPid] = await waitForFulfillmentBlock(db, barrier.pid);
      assert.ok(firstPid);
      second = commands[1]!().timeout({ response: 12_000, deadline: 15_000 }).then(response => response);
      // Both operations need exactly the same two User rows in opposite business
      // roles. The first holds the lower UUID while blocked on the higher UUID;
      // the second must wait behind it, rather than creating a lock inversion.
      await waitForFulfillmentBlock(db, firstPid);
      await waitForFulfillmentBlock(db, barrier.pid, 2);
    } finally {
      barrier.release(); await barrier.done;
      await Promise.allSettled([first, ...(second ? [second] : [])]);
    }
    assert.ok(second);
    const responses = await Promise.all([first, second]);
    responses.forEach(response => assert.equal(response.status, 200, JSON.stringify(response.body)));
    const afterOrders = await Promise.all(beforeOrders.map(order => orderGraph(order.id)));
    const afterProducts = await db.product.findMany({ where: { id: { in: productIds } }, orderBy: { id: "asc" } });
    const afterMovements = await db.inventoryMovement.findMany({ where: { productId: { in: productIds } }, orderBy: { id: "asc" } });
    assert.deepEqual(afterMovements.filter(row => beforeMovementIds.has(row.id)), beforeMovements);
    const newMovements = afterMovements.filter(row => !beforeMovementIds.has(row.id));
    assert.equal(newMovements.length, 2);
    for (const [index, current] of afterOrders.entries()) {
      const previous = beforeOrders[index]!, buyer = index === 0 ? ownerA : ownerB;
      const item = previous.items[0]!, productBefore = beforeProducts.find(row => row.id === item.productId)!;
      const productAfter = afterProducts.find(row => row.id === item.productId)!;
      assert.equal(current.status, "CANCELLED"); assert.equal(current.version, previous.version + 1);
      assert.equal(current.paymentAllocation!.status, "REFUNDED");
      assert.equal(current.paymentAllocation!.version, previous.paymentAllocation!.version + 1);
      assert.equal(current.checkoutOrder.status, "PAID"); assert.equal(current.checkoutOrder.successfulPayment!.status, "REFUNDED");
      assert.equal(current.checkoutOrder.successfulPayment!.version, previous.checkoutOrder.successfulPayment!.version + 1);
      assert.equal(current.cancellation!.initiatedByType, "BUYER"); assert.equal(current.cancellation!.initiatedByUserId, buyer.id);
      assert.ok(current.refundedAt); assert.deepEqual(current.refundedAt, current.cancelledAt);
      assert.deepEqual(current.refundedAt, current.paymentAllocation!.refundedAt);
      assert.deepEqual(current.items, previous.items); assert.equal(current.shipment, null);
      assert.equal(current.statusHistory.filter(row => row.toStatus === "CANCELLED").length, 1);
      assert.equal(current.paymentAllocation!.statusHistory.filter(row => row.toStatus === "REFUNDED").length, 1);
      for (const field of ["grossAmountMinor", "platformFeeMinor", "sellerAmountMinor", "commissionRateBps", "currency"] as const)
        assert.equal(current.paymentAllocation![field], previous.paymentAllocation![field]);
      for (const field of ["paidAt", "totalAmountMinor", "currency", "checkoutOrderId"] as const)
        assert.deepEqual(current.checkoutOrder.successfulPayment![field], previous.checkoutOrder.successfulPayment![field]);
      for (const field of ["paidAt", "successfulPaymentId", "totalAmountMinor", "currency", "version"] as const)
        assert.deepEqual(current.checkoutOrder[field], previous.checkoutOrder[field]);
      const movement = newMovements.find(row => row.orderItemId === item.id)!;
      assert.ok(movement); assert.equal(movement.reason, "ORDER_CANCELLATION");
      assert.equal(movement.actorUserId, buyer.id); assert.equal(movement.productId, item.productId);
      assert.equal(movement.variantId, null); assert.equal(movement.quantityBefore, productBefore.stockQuantity);
      assert.equal(movement.quantityDelta, item.quantity); assert.equal(movement.quantityAfter, productBefore.stockQuantity! + item.quantity);
      assert.equal(movement.operationKey, `cancellation:${current.cancellation!.id}:${item.id}`);
      assert.equal(productAfter.stockQuantity, 20); assert.equal(productAfter.version, productBefore.version + 1);
    }
    assert.deepEqual(await db.cart.findMany({ where: { userId: { in: [ownerA.id, ownerB.id] } }, orderBy: { id: "asc" },
      include: { items: { orderBy: { id: "asc" } } } }), beforeCarts);
    for (const [index, command] of commands.entries()) assert.deepEqual((await command()).body, responses[index]!.body);
    assert.deepEqual(await Promise.all(beforeOrders.map(order => orderGraph(order.id))), afterOrders);
    assert.deepEqual(await db.product.findMany({ where: { id: { in: productIds } }, orderBy: { id: "asc" } }), afterProducts);
    assert.deepEqual(await db.inventoryMovement.findMany({ where: { productId: { in: productIds } }, orderBy: { id: "asc" } }), afterMovements);
  });
});
