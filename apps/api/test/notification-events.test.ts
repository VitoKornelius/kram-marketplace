import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { exact, resolutionDelivery, resolutionFixtures } from "./helpers/resolution-fixtures.js";

const testDatabase = process.env.DATABASE_TEST_URL;
if (testDatabase) assert.match(new URL(testDatabase).pathname, /(?:^|[_/-])test(?:ing)?(?:$|[_-])/i,
  "Notification event fixtures require an isolated test database");
process.env.DATABASE_URL = testDatabase ?? "postgresql://test:test@127.0.0.1:1/notification_events_test";
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "notification-events-integration-secret-".repeat(4);
process.env.APP_ORIGIN = "http://localhost:8088";
process.env.LOG_LEVEL = "silent";
const { createApp } = await import("../src/app.js");
const { db } = await import("../src/db.js");
const { signAccess } = await import("../src/auth/crypto.js");
const app = createApp({ credentialLimit: 1000, mailer: async () => {} });
const f = resolutionFixtures(db, app, signAccess, testDatabase ?? process.env.DATABASE_URL);
const { actor, shop, product, checkout, post, get } = f;
type Product = Awaited<ReturnType<typeof product>>;
type Shop = Awaited<ReturnType<typeof shop>>;
const stockNotices = (id: string) => db.notification.findMany({ where: { entityId: id, type: { in: ["LOW_STOCK", "OUT_OF_STOCK"] } }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
async function adjustment(s: Shop, p: Product, delta: number, key = randomUUID()) {
  const current = await db.product.findUniqueOrThrow({ where: { id: p.id } });
  const body = { ...(p.variantId ? { variantId: p.variantId } : { productId: p.id }), expectedVersion: current.version,
    quantityDelta: delta, reason: "Перевірка порогу залишку" };
  const response = await post("/seller/inventory/adjustments", s.owner, body, key).expect(200);
  return { body, response, key };
}
async function assertStockNotices(s: Shop, p: Product, types: string[]) {
  const rows = await stockNotices(p.id);
  assert.deepEqual(rows.map(row => row.type).sort(), types.sort());
  const sku = await db.skuRegistry.findFirstOrThrow({ where: p.variantId ? { variantId: p.variantId } : { productId: p.id } });
  for (const row of rows) {
    assert.equal(row.recipientUserId, s.owner.id); assert.equal(row.context, "SELLER");
    assert.equal(row.actionUrl, `/seller/products/${p.id}`); assert.ok(row.body.includes(sku.sku));
    if (p.variantId) assert.ok(row.body.includes("Колір: Синій"));
    const movementId = (row.metadata as { movementId: string }).movementId;
    const movement = await db.inventoryMovement.findUniqueOrThrow({ where: { id: movementId } });
    assert.equal(movement.storeId, s.store.id); assert.equal(movement.variantId, p.variantId);
    assert.equal(movement.productId, p.variantId ? null : p.id);
    assert.equal(row.deduplicationKey, `STOCK:${movement.id}:${row.type}:${s.owner.id}`);
  }
  return rows;
}
// Test-only failure scoped to an exact fixture product, including both stock types.
async function rejectStockNotice(productId: string, action: () => Promise<void>) {
  const name = `notification_fault_${randomUUID().replaceAll("-", "")}`;
  assert.match(productId, /^[a-f0-9-]{36}$/);
  await db.$executeRawUnsafe(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
    IF NEW."entityId" = '${productId}'::uuid AND NEW."type" IN ('LOW_STOCK', 'OUT_OF_STOCK')
    THEN RAISE EXCEPTION 'Injected stock notification failure'; END IF; RETURN NEW; END $$`);
  try {
    await db.$executeRawUnsafe(`CREATE TRIGGER ${name} BEFORE INSERT ON "Notification" FOR EACH ROW EXECUTE FUNCTION ${name}()`);
    try { await action(); } finally { await db.$executeRawUnsafe(`DROP TRIGGER ${name} ON "Notification"`); }
  } finally { await db.$executeRawUnsafe(`DROP FUNCTION ${name}()`); }
}

describe("notification event writers through HTTP", { skip: !testDatabase, concurrency: false }, () => {
  before(f.setup); after(f.retire);
  for (const variant of [false, true]) {
    test(`seller ${variant ? "variant" : "simple"} threshold crossings, replenishment and replay`, async () => {
      const s = await shop(), p = await product(s, variant);
      await db.store.update({ where: { id: s.store.id }, data: { lowStockThreshold: 5 } });
      await db.notificationPreference.upsert({ where: { userId: s.owner.id }, create: { userId: s.owner.id, emailLowStock: false }, update: { emailLowStock: false } });
      const sibling = variant ? await db.$transaction(async tx => {
        const option = await tx.productOption.findFirstOrThrow({ where: { productId: p.id } });
        const value = await tx.productOptionValue.create({ data: { productOptionId: option.id, label: "Червоний", value: "red", position: 1 } });
        const row = await tx.productVariant.create({ data: { productId: p.id, storeId: s.store.id, combinationKey: value.id, stockQuantity: 20 } });
        await tx.productVariantOptionValue.create({ data: { variantId: row.id, productOptionId: option.id, optionValueId: value.id } });
        await tx.skuRegistry.create({ data: { storeId: s.store.id, variantId: row.id, sku: `SIBLING-${randomUUID().toUpperCase()}` } });
        return row;
      }) : null;
      assert.deepEqual(await stockNotices(p.id), []);
      const first = await adjustment(s, p, -15);
      await assertStockNotices(s, p, ["LOW_STOCK"]);
      assert.deepEqual((await post("/seller/inventory/adjustments", s.owner, first.body, first.key).expect(200)).body, first.response.body);
      await adjustment(s, p, -1); await assertStockNotices(s, p, ["LOW_STOCK"]);
      await adjustment(s, p, 6); await assertStockNotices(s, p, ["LOW_STOCK"]);
      await adjustment(s, p, -10); await assertStockNotices(s, p, ["LOW_STOCK", "LOW_STOCK", "OUT_OF_STOCK"]);
      if (sibling) {
        assert.equal((await db.productVariant.findUniqueOrThrow({ where: { id: sibling.id } })).stockQuantity, 20);
        assert.equal((await db.product.findUniqueOrThrow({ where: { id: p.id } })).stockQuantity, null);
        assert.ok((await stockNotices(p.id)).every(row => !row.body.includes("Червоний") && !row.body.includes("SIBLING-")));
      }
      const outsider = await actor();
      await post("/seller/inventory/adjustments", outsider, { ...first.body, expectedVersion: first.body.expectedVersion + 4 }).expect(404);
      assert.equal(await db.inventoryMovement.count({ where: p.variantId ? { variantId: p.variantId } : { productId: p.id } }), 4);
    });
    test(`capture ${variant ? "variant" : "simple"} to zero produces both notices exactly once`, async () => {
      const buyer = await actor(), s = await shop(), p = await product(s, variant);
      await db.store.update({ where: { id: s.store.id }, data: { lowStockThreshold: 5 } });
      const { created } = await checkout(buyer, [{ product: p, quantity: 20 }], false);
      const key = randomUUID(), body = { outcome: "SUCCESS" };
      const response = await post(`/payments/${created.paymentId}/confirm-demo`, buyer, body, key).expect(200);
      const rows = await assertStockNotices(s, p, ["LOW_STOCK", "OUT_OF_STOCK"]);
      assert.deepEqual((await post(`/payments/${created.paymentId}/confirm-demo`, buyer, body, key).expect(200)).body, response.body);
      await post(`/payments/${created.paymentId}/confirm-demo`, buyer, body).expect(409);
      assert.deepEqual(await stockNotices(p.id), rows);
      assert.equal(await db.inventoryMovement.count({ where: { reason: "PAYMENT_CAPTURE", orderItem: { storeOrder: { checkoutOrderId: created.checkoutId } } } }), 1);
      const reread = await get("/notifications", s.owner).expect(200);
      assert.ok(reread.body.data.items.some((row: { id: string }) => row.id === rows[0]!.id));
    });
  }
  test("critical stock notice failure rolls seller adjustment back and a fresh retry commits", async () => {
    const s = await shop(), p = await product(s);
    await db.store.update({ where: { id: s.store.id }, data: { lowStockThreshold: 5 } });
    const before = exact(await db.product.findUniqueOrThrow({ where: { id: p.id } }));
    await rejectStockNotice(p.id, async () => {
      await post("/seller/inventory/adjustments", s.owner, { productId: p.id, expectedVersion: p.version, quantityDelta: -20, reason: "Перевірка відкату" }).expect(500);
    });
    assert.equal(exact(await db.product.findUniqueOrThrow({ where: { id: p.id } })), before);
    assert.equal(await db.inventoryMovement.count({ where: { productId: p.id } }), 0); assert.deepEqual(await stockNotices(p.id), []);
    await adjustment(s, p, -20); await assertStockNotices(s, p, ["LOW_STOCK", "OUT_OF_STOCK"]);
  });
  test("critical stock notice failure rolls capture, financial graph, stock and cart back", async () => {
    const buyer = await actor(), s = await shop(), p = await product(s, true);
    await db.store.update({ where: { id: s.store.id }, data: { lowStockThreshold: 5 } });
    const { created } = await checkout(buyer, [{ product: p, quantity: 20 }], false);
    const before = await f.businessState(created.checkoutId);
    await rejectStockNotice(p.id, async () => {
      await post(`/payments/${created.paymentId}/confirm-demo`, buyer, { outcome: "SUCCESS" }).expect(500);
    });
    assert.equal(await f.businessState(created.checkoutId), before); assert.deepEqual(await stockNotices(p.id), []);
    await post(`/payments/${created.paymentId}/confirm-demo`, buyer, { outcome: "SUCCESS" }).expect(200);
    await assertStockNotices(s, p, ["LOW_STOCK", "OUT_OF_STOCK"]);
  });
  test("paid cancellation includes saved localized reason and explanation without delivery data", async () => {
    const buyer = await actor(), s = await shop(), p = await product(s);
    const { read } = await checkout(buyer, [{ product: p }]);
    const order = read.storeOrders[0]!, comment = "Помилково вибрано кількість товару", key = randomUUID();
    const body = { expectedVersion: order.version, reason: "BUYER_ORDER_MISTAKE", comment };
    const response = await post(`/orders/${order.id}/cancel`, buyer, body, key).expect(200);
    const saved = await db.orderCancellation.findUniqueOrThrow({ where: { storeOrderId: order.id } });
    const rows = await db.notification.findMany({ where: { entityId: order.id, type: "ORDER_CANCELLED" } });
    assert.equal(rows.length, 2); assert.equal(saved.comment, comment); assert.equal(saved.reason, body.reason);
    for (const row of rows) {
      assert.ok(row.body.includes("Помилка під час оформлення замовлення")); assert.ok(row.body.includes(saved.comment!));
      for (const privateValue of [resolutionDelivery.recipientPhone, resolutionDelivery.recipientEmail!, resolutionDelivery.deliveryNote!]) assert.ok(!row.body.includes(privateValue));
    }
    assert.deepEqual((await post(`/orders/${order.id}/cancel`, buyer, body, key).expect(200)).body, response.body);
    assert.equal(await db.notification.count({ where: { entityId: order.id, type: "ORDER_CANCELLED" } }), 2);
  });
});
