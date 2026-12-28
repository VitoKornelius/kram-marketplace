import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import type { Response, Test } from "supertest";
import type { ReturnReceipt } from "@marketplace/shared";
import { returnsFixtures } from "./helpers/returns-fixtures.js";
import type { ResolutionActor } from "./helpers/resolution-fixtures.js";
import { holdFulfillmentLock, waitForFulfillmentBlock } from "./helpers/fulfillment-fixtures.js";

const testDatabase = process.env.DATABASE_TEST_URL;
if (testDatabase) {
  const url = new URL(testDatabase);
  assert.ok(["postgres:", "postgresql:"].includes(url.protocol));
  assert.match(decodeURIComponent(url.pathname.slice(1)), /(?:^|[_-])test(?:ing)?(?:$|[_-])/i,
    "Return boundaries require an explicitly named isolated test database");
}
process.env.DATABASE_URL = testDatabase ?? "postgresql://test:test@127.0.0.1:1/returns_boundaries_test";
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "returns-boundaries-test-only-secret-".repeat(4);
process.env.APP_ORIGIN = "http://localhost:8088";
process.env.COOKIE_SECURE = "false";
process.env.LOG_LEVEL = "silent";
const { createApp } = await import("../src/app.js");
const { db } = await import("../src/db.js");
const { signAccess } = await import("../src/auth/crypto.js");
const app = createApp({ credentialLimit: 1000, mailer: async () => {} });
const f = returnsFixtures(db, app, signAccess, testDatabase ?? process.env.DATABASE_URL);
type Flow = Awaited<ReturnType<typeof f.dispatched>>;
const INT_MAX = 2147483647;

function error(response: Response, code: string) {
  assert.equal(response.status, 409, JSON.stringify(response.body)); assert.equal(response.body.error.code, code);
  assert.ok(response.body.error.requestId); assert.equal(response.headers["cache-control"], "no-store");
}
function sellerReceive(flow: Pick<Flow, "row" | "seller">, key = randomUUID(), restockDecision: "RESTOCK" | "DO_NOT_RESTOCK" = "RESTOCK") {
  return f.post(`/seller/returns/${flow.row.returnId}/receive-and-refund`, flow.seller.owner,
    { expectedVersion: flow.row.version, restockDecision, reason: "Every ordered unit was physically received and inspected." }, key);
}
async function graph(orderId: string) {
  return db.storeOrder.findUniqueOrThrow({ where: { id: orderId }, include: {
    items: { orderBy: { id: "asc" } }, shipment: true, statusHistory: { orderBy: { id: "asc" } },
    returnRequest: { include: { events: { orderBy: { returnVersion: "asc" } } } },
    paymentAllocation: { include: { statusHistory: { orderBy: { id: "asc" } } } },
    checkoutOrder: { include: { successfulPayment: true } }, dispute: true,
  } });
}
async function assertSingleRefund(flow: { row: ReturnReceipt; order: { id: string } }, restock: boolean) {
  const order = await graph(flow.order.id), row = order.returnRequest!;
  assert.equal(order.status, "REFUNDED"); assert.equal(order.paymentAllocation!.status, "REFUNDED");
  assert.equal(row.status, "REFUNDED"); assert.equal(row.version, flow.row.version + 2);
  assert.equal(row.restockDecision, restock ? "RESTOCK" : "DO_NOT_RESTOCK");
  assert.equal(row.events.filter(event => event.action === "RECEIVE").length, 1);
  assert.equal(row.events.filter(event => event.action === "REFUND").length, 1);
  assert.deepEqual(row.events.slice(-2).map(event => event.returnVersion), [flow.row.version + 1, flow.row.version + 2]);
  assert.deepEqual(row.events.at(-2)!.createdAt, row.events.at(-1)!.createdAt);
  assert.equal(order.statusHistory.filter(event => event.toStatus === "REFUNDED").length, 1);
  assert.equal(order.paymentAllocation!.statusHistory.filter(event => event.toStatus === "REFUNDED").length, 1);
  const movements = await db.inventoryMovement.findMany({ where: { orderItem: { storeOrderId: order.id }, reason: "RETURN_RESTOCK" } });
  assert.equal(movements.length, restock ? order.items.length : 0);
  for (const item of order.items) {
    const movement = movements.find(value => value.orderItemId === item.id);
    if (restock) { assert.ok(movement); assert.equal(movement.quantityDelta, item.quantity);
      assert.equal(movement.operationKey, `return:${row.id}:${item.id}`); }
  }
  return order;
}

/** First command retains participant locks while blocked by the supplied lock.
 * The follower must demonstrably wait behind it before either can settle. */
async function orderedRace(lock: Parameters<typeof holdFulfillmentLock>[1], first: () => Test, second: () => Test) {
  const barrier = await holdFulfillmentLock(db, lock);
  const leading = first().timeout({ response: 12_000, deadline: 15_000 }).then(response => response);
  let following: Promise<Response> | undefined;
  try {
    const [firstPid] = await waitForFulfillmentBlock(db, barrier.pid); assert.ok(firstPid);
    following = second().timeout({ response: 12_000, deadline: 15_000 }).then(response => response);
    await waitForFulfillmentBlock(db, firstPid); await waitForFulfillmentBlock(db, barrier.pid, 2);
  } finally {
    barrier.release(); await barrier.done;
    await Promise.allSettled([leading, ...(following ? [following] : [])]);
  }
  assert.ok(following); return Promise.all([leading, following]);
}
const orderedCheckout = (checkoutId: string, first: () => Test, second: () => Test) => orderedRace(
  tx => tx.$queryRaw`SELECT id FROM "CheckoutOrder" WHERE id = ${checkoutId}::uuid FOR UPDATE`, first, second);

async function dispatchOrder(buyer: ResolutionActor, owner: ResolutionActor, order: { id: string; version: number }) {
  const version = await f.advance(owner, order.id, order.version, "SHIPPED");
  let row = (await f.post(`/orders/${order.id}/returns`, buyer, { expectedVersion: version, reason: "WRONG_ITEM" }).expect(201)).body.data as ReturnReceipt;
  row = (await f.post(`/seller/returns/${row.returnId}/approve`, owner,
    { expectedVersion: row.version, decisionReason: "Return all original order lines." }).expect(200)).body.data;
  return (await f.post(`/returns/${row.returnId}/ship`, buyer, { expectedVersion: row.version,
    returnCarrier: "Boundary carrier", returnTrackingNumber: randomUUID() }).expect(200)).body.data as ReturnReceipt;
}

after(() => db.$disconnect());
describe("physical-return critical boundaries through real HTTP workflows", {
  skip: testDatabase ? false : "Set DATABASE_TEST_URL to an isolated database with migration 202610240012_returns applied", concurrency: false,
}, () => {
  // Existing serialized fixture setup restores the original commission setting;
  // retirement affects only this fixture's identities/categories, never history.
  before(f.setup); after(f.retire);

  for (const scope of ["SELLER", "ADMIN"] as const) for (const duplicate of ["same-key", "different-key"] as const)
    test(`${scope} ${duplicate} duplicate receipt has one financial/stock result and an exact replay`, async () => {
      const flow = await f.required(), key = randomUUID();
      const proof = (await f.post(`/disputes/${flow.row.disputeId}/evidence`, flow.buyer,
        { expectedVersion: flow.row.disputeVersion, description: "Current evidence that the Store received all original items." }).expect(201)).body.data;
      const adminBody = { expectedVersion: flow.row.version, expectedDisputeVersion: proof.version, restockDecision: "DO_NOT_RESTOCK",
        reason: "Receipt established by the attached current proof.", evidenceIds: [proof.evidenceId], evidenceReviewed: true };
      const execute = (idempotencyKey: string) => scope === "SELLER" ? sellerReceive(flow, idempotencyKey)
        : f.post(`/admin/returns/${flow.row.returnId}/receive-and-refund`, flow.admin, adminBody, idempotencyKey);
      const before = await graph(flow.order.id), product = await db.product.findUniqueOrThrow({ where: { id: flow.item.id } });
      let winner: Response;
      if (duplicate === "different-key") {
        const [accepted, rejected] = await orderedCheckout(flow.created.checkoutId, () => execute(key), () => execute(randomUUID()));
        assert.equal(accepted!.status, 200, JSON.stringify(accepted!.body)); error(rejected!, "STATUS_CONFLICT"); winner = accepted!;
      } else {
        const barrier = await holdFulfillmentLock(db,
          tx => tx.$queryRaw`SELECT id FROM "CheckoutOrder" WHERE id = ${flow.created.checkoutId}::uuid FOR UPDATE`);
        const pending = execute(key).timeout({ response: 12_000, deadline: 15_000 }).then(response => response);
        try {
          await waitForFulfillmentBlock(db, barrier.pid);
          error(await execute(key).timeout({ response: 3_000, deadline: 5_000 }), "IDEMPOTENCY_IN_PROGRESS");
        } finally { barrier.release(); await barrier.done; await Promise.allSettled([pending]); }
        winner = await pending; assert.equal(winner.status, 200, JSON.stringify(winner.body));
      }
      const settled = await assertSingleRefund(flow, scope === "SELLER");
      assert.deepEqual(settled.shipment, before.shipment); assert.deepEqual(settled.items, before.items);
      assert.equal(settled.checkoutOrder.successfulPayment!.version, before.checkoutOrder.successfulPayment!.version + 1);
      assert.equal(settled.checkoutOrder.successfulPayment!.status, "REFUNDED");
      const afterProduct = await db.product.findUniqueOrThrow({ where: { id: flow.item.id } });
      assert.equal(afterProduct.stockQuantity, product.stockQuantity! + (scope === "SELLER" ? 1 : 0));
      assert.equal(afterProduct.version, product.version + (scope === "SELLER" ? 1 : 0));
      const snapshot = await f.businessState(flow.created.checkoutId);
      assert.deepEqual((await execute(key).expect(200)).body, winner.body); assert.equal(await f.businessState(flow.created.checkoutId), snapshot);
    });

  test("Admin receipt wins a same-key different-actor race and the later Seller cannot restock or refund again", async () => {
    const flow = await f.required(), key = randomUUID();
    const proof = (await f.post(`/disputes/${flow.row.disputeId}/evidence`, flow.buyer,
      { expectedVersion: flow.row.disputeVersion, description: "Attached receipt proof" }).expect(201)).body.data;
    const admin = () => f.post(`/admin/returns/${flow.row.returnId}/receive-and-refund`, flow.admin,
      { expectedVersion: flow.row.version, expectedDisputeVersion: proof.version, restockDecision: "DO_NOT_RESTOCK",
        reason: "Current proof establishes physical receipt.", evidenceIds: [proof.evidenceId], evidenceReviewed: true }, key);
    const stock = await f.stock([flow.item]);
    const [accepted, rejected] = await orderedCheckout(flow.created.checkoutId, admin, () => sellerReceive(flow, key));
    assert.equal(accepted!.status, 200); error(rejected!, "STATUS_CONFLICT");
    const settled = await assertSingleRefund(flow, false); assert.equal(await f.stock([flow.item]), stock);
    assert.equal(settled.returnRequest!.events.at(-1)!.actorUserId, flow.admin.id);
    const claims = await db.idempotencyRecord.findMany({ where: { key, actorUserId: { in: [flow.admin.id, flow.seller.owner.id] } } });
    assert.equal(claims.length, 2); assert.equal(claims.filter(value => value.status === "SUCCEEDED").length, 1);
    assert.equal(claims.filter(value => value.status === "FAILED").length, 1);
  });

  test("two variant lines of one Product restore exact targets and increment the parent version once", async () => {
    const seller = await f.shop(), buyer = await f.actor(), first = await f.product(seller, true);
    const option = await db.productOption.findFirstOrThrow({ where: { productId: first.id } });
    const second = await db.$transaction(async tx => {
      const value = await tx.productOptionValue.create({ data: { productOptionId: option.id, label: "Red", value: "red", position: 1 } });
      const variant = await tx.productVariant.create({ data: { productId: first.id, storeId: seller.store.id, combinationKey: value.id, stockQuantity: 20 } });
      await tx.productVariantOptionValue.create({ data: { variantId: variant.id, productOptionId: option.id, optionValueId: value.id } });
      await tx.skuRegistry.create({ data: { storeId: seller.store.id, variantId: variant.id, sku: `RETURN-BOUNDARY-${randomUUID().toUpperCase()}` } });
      return { ...first, variantId: variant.id };
    });
    const paid = await f.checkout(buyer, [{ product: first, quantity: 2 }, { product: second, quantity: 3 }]);
    const order = paid.read.storeOrders[0]!, row = await dispatchOrder(buyer, seller.owner, order);
    const before = await graph(order.id), parent = await db.product.findUniqueOrThrow({ where: { id: first.id } });
    const variants = await db.productVariant.findMany({ where: { productId: first.id }, orderBy: { id: "asc" } });
    assert.equal(before.items.length, 2); assert.equal(new Set(before.items.map(item => item.variantId)).size, 2);
    const refunded = await sellerReceive({ seller, row }).expect(200);
    assert.equal(refunded.body.data.refundAmountMinor, "50000");
    await assertSingleRefund({ order, row }, true);
    const saved = await db.product.findUniqueOrThrow({ where: { id: first.id } });
    assert.equal(saved.stockQuantity, null); assert.equal(saved.version, parent.version + 1);
    const restored = await db.productVariant.findMany({ where: { productId: first.id }, orderBy: { id: "asc" } });
    const movements = await db.inventoryMovement.findMany({ where: { reason: "RETURN_RESTOCK", orderItem: { storeOrderId: order.id } } });
    assert.equal(movements.length, 2);
    for (const item of before.items) {
      const previous = variants.find(value => value.id === item.variantId)!, current = restored.find(value => value.id === item.variantId)!;
      const movement = movements.find(value => value.orderItemId === item.id)!;
      assert.equal(current.stockQuantity, 20); assert.equal(current.stockQuantity, previous.stockQuantity + item.quantity);
      assert.equal(movement.productId, null); assert.equal(movement.variantId, item.variantId);
      assert.equal(movement.quantityBefore, previous.stockQuantity); assert.equal(movement.quantityAfter, current.stockQuantity);
    }
  });

  for (const boundary of ["stock", "return-version", "product-version", "payment-version"] as const)
    test(`${boundary} exhaustion fails before any return, stock, money, history, or notice is committed`, async () => {
      const flow = await f.dispatched({ variant: true, quantity: 2 });
      // Targeted mutable counter/stock boundary overrides preserve all original
      // return events and physical facts; no synthetic receipt/refund is inserted.
      if (boundary === "stock") await db.productVariant.update({ where: { id: flow.item.variantId! }, data: { stockQuantity: INT_MAX - 1 } });
      else if (boundary === "product-version") await db.product.update({ where: { id: flow.item.id }, data: { version: INT_MAX } });
      else if (boundary === "payment-version") await db.payment.update({ where: { id: flow.created.paymentId }, data: { version: INT_MAX } });
      else {
        await db.returnRequest.update({ where: { id: flow.row.returnId }, data: { version: INT_MAX - 1 } });
        flow.row = { ...flow.row, version: INT_MAX - 1 };
      }
      const before = await f.businessState(flow.created.checkoutId), key = randomUUID();
      const rejected = await sellerReceive(flow, key); error(rejected, boundary === "stock" ? "STOCK_LIMIT_EXCEEDED" : "VERSION_LIMIT_REACHED");
      assert.equal(await f.businessState(flow.created.checkoutId), before);
      const claim = await db.idempotencyRecord.findFirstOrThrow({ where: { actorUserId: flow.seller.owner.id, key } });
      assert.equal(claim.status, "FAILED"); assert.deepEqual((await sellerReceive(flow, key)).body, rejected.body);
      assert.equal(await f.businessState(flow.created.checkoutId), before);
      if (boundary === "return-version") {
        const edge = await f.dispatched();
        await db.returnRequest.update({ where: { id: edge.row.returnId }, data: { version: INT_MAX - 2 } });
        edge.row = { ...edge.row, version: INT_MAX - 2 };
        await sellerReceive(edge).expect(200); assert.equal((await assertSingleRefund(edge, true)).returnRequest!.version, INT_MAX);
      }
    });

  test("a max-version partial parent stays unchanged for another partial refund but blocks the final aggregate transition", async () => {
    const buyer = await f.actor(), shops = [await f.shop(), await f.shop(), await f.shop()];
    const products = await Promise.all(shops.map(seller => f.product(seller)));
    const paid = await f.checkout(buyer, products.map(product => ({ product }))), rows: ReturnReceipt[] = [];
    for (let index = 0; index < shops.length; index++) {
      const order = paid.read.storeOrders.find(value => value.store.id === shops[index]!.store.id)!;
      rows.push(await dispatchOrder(buyer, shops[index]!.owner, order));
    }
    await sellerReceive({ seller: shops[0]!, row: rows[0]! }).expect(200);
    await db.payment.update({ where: { id: paid.created.paymentId }, data: { version: INT_MAX } });
    const parent = await db.payment.findUniqueOrThrow({ where: { id: paid.created.paymentId } }); assert.equal(parent.status, "PARTIALLY_REFUNDED");
    await sellerReceive({ seller: shops[1]!, row: rows[1]! }).expect(200);
    assert.deepEqual(await db.payment.findUniqueOrThrow({ where: { id: paid.created.paymentId } }), parent);
    const beforeFinal = await f.businessState(paid.created.checkoutId);
    error(await sellerReceive({ seller: shops[2]!, row: rows[2]! }), "VERSION_LIMIT_REACHED");
    assert.equal(await f.businessState(paid.created.checkoutId), beforeFinal);
    const allocations = await db.paymentAllocation.findMany({ where: { paymentId: paid.created.paymentId } });
    assert.equal(allocations.filter(value => value.status === "REFUNDED").length, 2);
    assert.equal(allocations.filter(value => value.status === "HELD").length, 1);
  });

  test("archived or blocked historical Products and inactive variants restore original targets for blocked paid participants", async () => {
    for (const publicationStatus of ["ARCHIVED", "BLOCKED"] as const) {
      const flow = await f.dispatched({ variant: true, quantity: 2 });
      await db.product.update({ where: { id: flow.item.id }, data: { publicationStatus,
        ...(publicationStatus === "BLOCKED" ? { blockedAt: new Date(), blockedReason: "Historical boundary fixture" } : {}) } });
      await db.productVariant.update({ where: { id: flow.item.variantId! }, data: { isActive: false } });
      await db.category.update({ where: { id: flow.seller.category.id }, data: { status: "INACTIVE" } });
      await db.store.update({ where: { id: flow.seller.store.id }, data: { status: "BLOCKED", blockedAt: new Date(), moderationReason: "Historical fixture" } });
      await db.user.updateMany({ where: { id: { in: [flow.buyer.id, flow.seller.owner.id] } },
        data: { status: "BLOCKED", blockedAt: new Date(), blockedReason: "Paid obligations remain" } });
      const before = await graph(flow.order.id), product = await db.product.findUniqueOrThrow({ where: { id: flow.item.id } });
      await sellerReceive(flow).expect(200); const saved = await assertSingleRefund(flow, true);
      const variant = await db.productVariant.findUniqueOrThrow({ where: { id: flow.item.variantId! } });
      assert.equal(variant.stockQuantity, 20); assert.equal(variant.isActive, false);
      const parent = await db.product.findUniqueOrThrow({ where: { id: flow.item.id } });
      assert.equal(parent.publicationStatus, publicationStatus); assert.equal(parent.stockQuantity, null); assert.equal(parent.version, product.version + 1);
      assert.deepEqual(saved.items, before.items); assert.deepEqual(saved.shipment, before.shipment);
    }
  });

  for (const first of ["return", "adjustment"] as const) test(`${first} wins the shared Product lock, preserving restock chains and stale seller intent`, async () => {
    const flow = await f.dispatched({ variant: true, quantity: 3 }), variantId = flow.item.variantId!;
    const beforeParent = await db.product.findUniqueOrThrow({ where: { id: flow.item.id } });
    const beforeVariant = await db.productVariant.findUniqueOrThrow({ where: { id: variantId } });
    const beforeMovements = await db.inventoryMovement.findMany({ where: { variantId }, orderBy: { id: "asc" } });
    const ids = new Set(beforeMovements.map(value => value.id)), delta = 25 - beforeVariant.stockQuantity;
    const receiptKey = randomUUID(), adjustKey = randomUUID();
    const receipt = () => sellerReceive(flow, receiptKey);
    const adjustment = () => f.post("/seller/inventory/adjustments", flow.seller.owner, { variantId,
      expectedVersion: beforeParent.version, quantityDelta: delta, reason: "Counted stock intent before concurrent return" }, adjustKey);
    const [leading, following] = await orderedRace(
      tx => tx.$queryRaw`SELECT id FROM "Product" WHERE id = ${flow.item.id}::uuid FOR UPDATE`,
      first === "return" ? receipt : adjustment, first === "return" ? adjustment : receipt);
    assert.equal(leading!.status, 200, JSON.stringify(leading!.body));
    if (first === "return") error(following!, "VERSION_CONFLICT"); else assert.equal(following!.status, 200, JSON.stringify(following!.body));
    const order = await assertSingleRefund(flow, true), parent = await db.product.findUniqueOrThrow({ where: { id: flow.item.id } });
    const variant = await db.productVariant.findUniqueOrThrow({ where: { id: variantId } });
    const all = await db.inventoryMovement.findMany({ where: { variantId }, orderBy: { id: "asc" } });
    assert.deepEqual(all.filter(value => ids.has(value.id)), beforeMovements);
    const changes = all.filter(value => !ids.has(value.id)), restored = changes.find(value => value.reason === "RETURN_RESTOCK")!;
    assert.equal(changes.length, first === "return" ? 1 : 2);
    assert.equal(restored.orderItemId, order.items[0]!.id); assert.equal(restored.productId, null); assert.equal(restored.variantId, variantId);
    assert.equal(restored.quantityBefore, first === "return" ? beforeVariant.stockQuantity : 25);
    assert.equal(restored.quantityDelta, 3); assert.equal(restored.quantityAfter, first === "return" ? 20 : 28);
    if (first === "adjustment") {
      const counted = changes.find(value => value.reason === "SELLER_ADJUSTMENT")!;
      assert.equal(counted.quantityBefore, beforeVariant.stockQuantity); assert.equal(counted.quantityDelta, delta); assert.equal(counted.quantityAfter, 25);
    }
    assert.equal(variant.stockQuantity, first === "return" ? 20 : 28); assert.equal(parent.version, beforeParent.version + changes.length);
    assert.equal(parent.stockQuantity, null);
    const snapshot = await f.businessState(flow.created.checkoutId);
    assert.deepEqual((await receipt()).body, (first === "return" ? leading : following)!.body);
    assert.deepEqual((await adjustment()).body, (first === "return" ? following : leading)!.body);
    assert.equal(await f.businessState(flow.created.checkoutId), snapshot);
  });

  for (const first of ["receive", "escalate"] as const) test(`${first} wins ordinary receipt versus shipped-return escalation without double settlement`, async () => {
    const flow = await f.dispatched(), before = await graph(flow.order.id), stock = await f.stock([flow.item]);
    const receive = () => sellerReceive(flow);
    const escalate = () => f.post(`/orders/${flow.order.id}/disputes`, flow.buyer, { expectedVersion: flow.order.version,
      expectedReturnVersion: flow.row.version, reason: "WRONG_ITEM", description: "Store has not confirmed the dispatched return." });
    const [won, lost] = await orderedCheckout(flow.created.checkoutId, first === "receive" ? receive : escalate, first === "receive" ? escalate : receive);
    assert.equal(won!.status, first === "receive" ? 200 : 201, JSON.stringify(won!.body)); error(lost!, "STATUS_CONFLICT");
    if (first === "receive") { const saved = await assertSingleRefund(flow, true); assert.equal(saved.dispute, null); }
    else {
      const saved = await graph(flow.order.id), row = saved.returnRequest!;
      assert.equal(saved.status, "DISPUTED"); assert.equal(saved.paymentAllocation!.status, "DISPUTED");
      assert.equal(row.status, "RETURN_SHIPPED"); assert.equal(row.version, flow.row.version + 1); assert.equal(row.disputeId, saved.dispute!.id);
      assert.equal(row.returnReceivedAt, null); assert.equal(row.refundedAt, null); assert.equal(row.restockDecision, "PENDING");
      assert.equal(row.events.at(-1)!.action, "DISPUTE_LINKED"); assert.equal(await f.stock([flow.item]), stock);
      assert.deepEqual(saved.checkoutOrder.successfulPayment, before.checkoutOrder.successfulPayment);
      for (const field of ["returnCarrier", "returnTrackingNumber", "returnShippedAt"] as const) assert.deepEqual(row[field], before.returnRequest![field]);
      assert.deepEqual(saved.shipment, before.shipment);
    }
  });
});
