import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, describe, test } from "node:test";
import request, { type Response } from "supertest";
import type { CartAddReceipt, CartDTO, CartMutationReceipt } from "@marketplace/shared";
import { deactivateFixtureCategories } from "./helpers/fixture-cleanup.js";

const testDatabase = process.env.DATABASE_TEST_URL;
if (testDatabase) assert.match(new URL(testDatabase).pathname, /(?:^|[_/-])test(?:ing)?(?:$|[_-])/i, "Cart fixtures require an isolated test database");
process.env.DATABASE_URL = testDatabase ?? "postgresql://test:test@127.0.0.1:1/cart_test";
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "cart-integration-only-secret-".repeat(4);
process.env.APP_ORIGIN = "http://localhost:8088";
process.env.LOG_LEVEL = "silent";
const { createApp } = await import("../src/app.js");
const { db } = await import("../src/db.js");
const { signAccess } = await import("../src/auth/crypto.js");
const app = createApp({ credentialLimit: 1000, mailer: async () => {} });
const prefix = `cart-${randomUUID().slice(0, 8)}`;
const actors: string[] = [], categories: string[] = [];
type Actor = { id: string; bearer: string; sessionId: string };
async function actor(role: "USER" | "ADMIN" = "USER"): Promise<Actor> {
  const user = await db.user.create({ data: { email: `${prefix}-${randomUUID()}@example.invalid`, firstName: "Cart",
    lastName: "Fixture", passwordHash: "unused-cart-fixture-hash", role } });
  actors.push(user.id);
  const session = await db.authSession.create({ data: { userId: user.id, refreshTokenHash: randomUUID() + randomUUID(),
    expiresAt: new Date(Date.now() + 3600000) } });
  return { id: user.id, sessionId: session.id, bearer: `Bearer ${await signAccess(user.id, session.id)}` };
}
function send(method: "post" | "patch" | "delete", path: string, as: Actor, body: object, key = randomUUID()) {
  return request(app)[method](`/api/v1/cart${path}`).set("Authorization", as.bearer).set("Origin", process.env.APP_ORIGIN!)
    .set("Idempotency-Key", key).send(body);
}
function code(response: Response, expected: string) { assert.equal(response.body.error.code, expected); assert.ok(response.body.error.requestId); }
async function get(as: Actor): Promise<CartDTO> {
  const response = await request(app).get("/api/v1/cart").set("Authorization", as.bearer).expect(200);
  assert.equal(response.headers["cache-control"], "no-store"); return response.body.data;
}
async function fixture(owner?: Actor) {
  owner ??= await actor();
  const slug = `${prefix}-${randomUUID()}`;
  const category = await db.category.create({ data: { name: "Cart category", slug, path: slug, status: "ACTIVE" } });
  categories.push(category.id);
  const store = await db.store.create({ data: { ownerId: owner.id, name: "Крамниця кошика", slug,
    shortDescription: "Isolated cart fixture", status: "ACTIVE" } });
  return { owner, store, category };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
async function simple(f: Fixture, price = 10000n, stock = 20, salePriceMinor: bigint | null = null) {
  return db.$transaction(async tx => {
    const product = await tx.product.create({ data: { storeId: f.store.id, categoryId: f.category.id,
      name: "Публічна назва", slug: `${prefix}-${randomUUID()}`, description: "<p>Fixture</p>", priceMinor: price,
      salePriceMinor, stockQuantity: stock, publicationStatus: "ACTIVE", publishedAt: new Date() } });
    await tx.skuRegistry.create({ data: { storeId: f.store.id, productId: product.id, sku: `CART-${randomUUID().toUpperCase()}` } });
    return product;
  });
}
async function variantProduct(f: Fixture) {
  return db.$transaction(async tx => {
    const product = await tx.product.create({ data: { storeId: f.store.id, categoryId: f.category.id,
      name: "Товар з варіантами", slug: `${prefix}-${randomUUID()}`, description: "<p>Fixture</p>", priceMinor: 10000n,
      salePriceMinor: 8000n, hasVariants: true, stockQuantity: null, publicationStatus: "ACTIVE", publishedAt: new Date() } });
    const option = await tx.productOption.create({ data: { productId: product.id, name: "Колір", position: 0 } });
    const variants = [];
    for (const [position, label] of ["Синій", "Червоний"].entries()) {
      const value = await tx.productOptionValue.create({ data: { productOptionId: option.id, label, value: label, position } });
      const variant = await tx.productVariant.create({ data: { productId: product.id, storeId: f.store.id,
        combinationKey: value.id, stockQuantity: position === 0 ? 5 : 7,
        priceOverrideMinor: position === 0 ? null : 12000n, salePriceOverrideMinor: position === 0 ? null : 9000n } });
      await tx.productVariantOptionValue.create({ data: { variantId: variant.id, productOptionId: option.id, optionValueId: value.id } });
      await tx.skuRegistry.create({ data: { storeId: f.store.id, variantId: variant.id, sku: `CART-V-${randomUUID().toUpperCase()}` } });
      variants.push(variant);
    }
    return { product, variants };
  });
}
async function add(as: Actor, productId: string, quantity = 1, variantId: string | null = null, status = 201, key = randomUUID()): Promise<CartAddReceipt> {
  return (await send("post", "/items", as, { productId, variantId, quantity }, key).expect(status)).body.data;
}
const lines = (cart: CartDTO) => cart.groups.flatMap(group => group.items);

after(async () => {
  if (testDatabase) {
    await deactivateFixtureCategories(db, categories);
    await db.authSession.updateMany({ where: { userId: { in: actors } }, data: { revokedAt: new Date() } });
    await db.user.updateMany({ where: { id: { in: actors } }, data: { status: "BLOCKED", blockedAt: new Date(), blockedReason: "Completed isolated cart fixture" } });
  }
  await db.$disconnect();
});

describe("persistent buyer cart HTTP contract", { skip: !testDatabase, concurrency: false }, () => {
  test("GET establishes one stable identity, preserves timestamps and scopes active USER/ADMIN sessions", async () => {
    await request(app).get("/api/v1/cart").expect(401);
    for (const role of ["USER", "ADMIN"] as const) {
      const buyer = await actor(role), first = await get(buyer), second = await get(buyer);
      assert.equal(first.id, second.id); assert.equal(first.version, 1); assert.equal(first.updatedAt, second.updatedAt);
      assert.equal(first.lineCount, 0); assert.equal(first.eligibleSelectedSubtotalMinor, "0"); assert.equal(first.selectionReady, false);
      await request(app).get("/api/v1/cart?buyerId=forged").set("Authorization", buyer.bearer).expect(400);
      await request(app).get("/api/v1/cart").set("Authorization", buyer.bearer).send({}).expect(400);
      await db.user.update({ where: { id: buyer.id }, data: { status: "BLOCKED" } });
      code(await request(app).get("/api/v1/cart").set("Authorization", buyer.bearer).expect(403), "ACCOUNT_BLOCKED");
    }
  });

  test("strict writes reject forged fields, invalid numbers, absent variants, Origin and missing key", async () => {
    const buyer = await actor(), f = await fixture(), p = await simple(f);
    const body = { productId: p.id, variantId: null, quantity: 1 };
    for (const quantity of [0, -1, 1.2, "2", true, 2147483648, null]) await send("post", "/items", buyer, { ...body, quantity }).expect(400);
    for (const extra of [{ buyerId: buyer.id }, { cartId: randomUUID() }, { storeId: f.store.id }, { priceMinor: "1" }, { itemKey: `product:${p.id}` }])
      await send("post", "/items", buyer, { ...body, ...extra }).expect(400);
    await send("post", "/items", buyer, { productId: p.id, quantity: 1 }).expect(400);
    await send("post", "/items?unexpected=1", buyer, body).expect(400);
    code(await request(app).post("/api/v1/cart/items").set("Authorization", buyer.bearer).set("Origin", process.env.APP_ORIGIN!).send(body).expect(400), "IDEMPOTENCY_KEY_REQUIRED");
    code(await request(app).post("/api/v1/cart/items").set("Authorization", buyer.bearer).set("Idempotency-Key", randomUUID()).send(body).expect(403), "ORIGIN_NOT_ALLOWED");
    await db.authSession.update({ where: { id: buyer.sessionId }, data: { revokedAt: new Date() } });
    code(await send("post", "/items", buyer, body).expect(401), "SESSION_EXPIRED");
  });

  test("merge preserves unchecked intent and observation; no-op versions, stale writes and delete replay are exact", async () => {
    const buyer = await actor(), f = await fixture(), p = await simple(f), key = randomUUID();
    const added = await add(buyer, p.id, 2, null, 201, key);
    assert.equal(added.version, 2); assert.equal(added.created, true);
    assert.deepEqual(await add(buyer, p.id.toUpperCase(), 2, null, 201, key), added);
    code(await send("post", "/items", buyer, { productId: p.id, variantId: null, quantity: 3 }, key).expect(409), "IDEMPOTENCY_CONFLICT");
    const original = await db.cartItem.findUniqueOrThrow({ where: { id: added.itemId } });
    const deselected = (await send("patch", "/selection", buyer, { expectedVersion: 2, cartItemIds: [added.itemId], isSelected: false }).expect(200)).body.data as CartMutationReceipt;
    const noop = (await send("patch", "/selection", buyer, { expectedVersion: deselected.version, cartItemIds: [added.itemId], isSelected: false }).expect(200)).body.data as CartMutationReceipt;
    assert.equal(noop.changed, false); assert.equal(noop.version, deselected.version);
    const merged = await add(buyer, p.id, 1, null, 200); assert.equal(merged.quantity, 3); assert.equal(merged.isSelected, false);
    const saved = await db.cartItem.findUniqueOrThrow({ where: { id: added.itemId } });
    assert.deepEqual(saved.displaySnapshot, original.displaySnapshot); assert.equal(saved.addedUnitPriceMinor, original.addedUnitPriceMinor);
    assert.equal(saved.addedAt.toISOString(), original.addedAt.toISOString());
    code(await send("patch", `/items/${added.itemId}`, buyer, { expectedVersion: deselected.version, quantity: 3 }).expect(409), "VERSION_CONFLICT");
    const same = (await send("patch", `/items/${added.itemId}`, buyer, { expectedVersion: merged.version, quantity: 3 }).expect(200)).body.data as CartMutationReceipt;
    assert.equal(same.changed, false); assert.equal(same.version, merged.version);
    const other = await add(buyer, (await simple(f)).id), removeKey = randomUUID(), removeBody = { expectedVersion: other.version };
    const deleted = await send("delete", `/items/${added.itemId}`, buyer, removeBody, removeKey).expect(200);
    assert.deepEqual((await send("delete", `/items/${added.itemId}`, buyer, removeBody, removeKey).expect(200)).body, deleted.body);
    await send("delete", `/items/${added.itemId}`, buyer, { expectedVersion: deleted.body.data.version }).expect(404);
    assert.deepEqual(lines(await get(buyer)).map(row => row.id), [other.itemId]);
  });

  test("private rows and all-or-nothing selection cannot cross buyer boundaries, even for admins", async () => {
    const buyer = await actor(), admin = await actor("ADMIN"), f = await fixture(), p = await simple(f);
    const one = await add(buyer, p.id), foreign = await add(admin, p.id);
    await send("patch", `/items/${foreign.itemId}`, buyer, { expectedVersion: one.version, quantity: 2 }).expect(404);
    await send("delete", `/items/${one.itemId}`, admin, { expectedVersion: foreign.version }).expect(404);
    await send("patch", "/selection", buyer, { expectedVersion: one.version, cartItemIds: [one.itemId, foreign.itemId], isSelected: false }).expect(404);
    const unchanged = await get(buyer); assert.equal(unchanged.version, one.version); assert.equal(lines(unchanged)[0]!.isSelected, true);
    await send("patch", "/selection", buyer, { expectedVersion: one.version, cartItemIds: [one.itemId, one.itemId.toUpperCase()], isSelected: false }).expect(400);
  });

  test("seller can buy own store and other stores; every group and real variant uses its own price/stock", async () => {
    const own = await fixture(), other = await fixture(), p = await simple(own, 1000n, 5, 500n), v = await variantProduct(other);
    await add(own.owner, p.id, 2);
    await send("post", "/items", own.owner, { productId: v.product.id, variantId: null, quantity: 1 }).expect(404);
    await send("post", "/items", own.owner, { productId: p.id, variantId: v.variants[0]!.id, quantity: 1 }).expect(404);
    const blue = await add(own.owner, v.product.id, 2, v.variants[0]!.id);
    const red = await add(own.owner, v.product.id, 3, v.variants[1]!.id);
    const cart = await get(own.owner); assert.equal(cart.groups.length, 2); assert.equal(cart.unitCount, 7);
    assert.equal(cart.eligibleSelectedSubtotalMinor, "44000"); assert.equal(cart.selectionReady, true);
    const b = lines(cart).find(row => row.id === blue.itemId)!, r = lines(cart).find(row => row.id === red.itemId)!;
    assert.equal(b.effectiveUnitPriceMinor, "8000"); assert.equal(b.availableQuantity, 5); assert.match(b.variantLabel!, /Синій/);
    assert.equal(r.regularUnitPriceMinor, "12000"); assert.equal(r.effectiveUnitPriceMinor, "9000"); assert.equal(r.availableQuantity, 7);
    assert.notEqual(r.sku, b.sku); assert.equal(r.image, null);
    assert.ok(cart.groups.every(group => group.store.href === `/store/${group.store.slug}`));
    const state = await db.product.findUniqueOrThrow({ where: { id: p.id } }); assert.equal(state.stockQuantity, 5);
    assert.deepEqual((await db.productVariant.findMany({ where: { productId: v.product.id }, orderBy: { stockQuantity: "asc" } })).map(row => row.stockQuantity), [5, 7]);
    assert.equal(await db.inventoryMovement.count({ where: { storeId: { in: [own.store.id, other.store.id] } } }), 0);
    assert.equal(await db.checkoutOrder.count({ where: { buyerId: own.owner.id } }), 0);
    assert.equal(await db.payment.count({ where: { checkoutOrder: { buyerId: own.owner.id } } }), 0);
    const events = await db.analyticsEvent.findMany({ where: { storeId: { in: [own.store.id, other.store.id] } } });
    assert.equal(events.length, 3);
    assert.ok(events.every(event => event.eventType === "ADD_TO_CART" && event.source === "BACKEND_CART" && event.userId === own.owner.id));
    assert.deepEqual(events.map(event => (event.metadata as { quantity: number }).quantity).sort(), [2, 2, 3]);
  });

  test("stock shortage and hidden edits retain intent without leaking current private fields", async () => {
    const buyer = await actor(), f = await fixture(), p = await simple(f), added = await add(buyer, p.id, 4);
    await db.product.update({ where: { id: p.id }, data: { stockQuantity: 2, priceMinor: 12000n } });
    let cart = await get(buyer), line = lines(cart)[0]!;
    assert.equal(line.quantity, 4); assert.equal(line.unavailabilityReason, "INSUFFICIENT_STOCK"); assert.equal(line.lineSubtotalMinor, "48000");
    assert.equal(line.priceChanged, true); assert.equal(cart.eligibleSelectedSubtotalMinor, "0"); assert.equal(cart.selectedUnavailableCount, 1);
    await send("patch", `/items/${added.itemId}`, buyer, { expectedVersion: cart.version, quantity: 2 }).expect(200);
    await db.product.update({ where: { id: p.id }, data: { publicationStatus: "ARCHIVED", name: "PRIVATE PRODUCT EDIT", priceMinor: 1n } });
    await db.store.update({ where: { id: f.store.id }, data: { status: "BLOCKED", name: "PRIVATE STORE EDIT", slug: `${prefix}-private-${randomUUID()}` } });
    cart = await get(buyer); line = lines(cart)[0]!;
    assert.equal(line.displaySource, "ADDED_SNAPSHOT"); assert.equal(line.product.name, "Публічна назва"); assert.equal(line.product.href, null);
    assert.equal(line.effectiveUnitPriceMinor, null); assert.equal(line.availableQuantity, null); assert.equal(line.image, null);
    assert.equal(cart.groups[0]!.store.name, f.store.name); assert.equal(cart.groups[0]!.store.slug, null); assert.doesNotMatch(JSON.stringify(cart), /PRIVATE/);
    code(await send("patch", `/items/${added.itemId}`, buyer, { expectedVersion: cart.version, quantity: 1 }).expect(409), "CART_ITEM_UNAVAILABLE");
    await send("patch", "/selection", buyer, { expectedVersion: cart.version, cartItemIds: [added.itemId], isSelected: false }).expect(200);
    cart = await get(buyer); assert.equal(cart.unitCount, 2); assert.equal(cart.selectedUnavailableCount, 0);
    await send("delete", `/items/${added.itemId}`, buyer, { expectedVersion: cart.version }).expect(200);
  });

  test("bigint arithmetic handles zero, >2^53, line and aggregate overflow, and terminal failures replay", async () => {
    const buyer = await actor(), f = await fixture(), exact = await simple(f, 9007199254740993n, 20), zero = await simple(f, 0n, 20);
    await add(buyer, exact.id, 2); await add(buyer, zero.id, 3);
    let cart = await get(buyer); assert.equal(cart.eligibleSelectedSubtotalMinor, "18014398509481986");
    assert.equal(lines(cart).find(row => row.productId === zero.id)!.maxQuantity, 20);
    const max = await simple(f, 9223372036854775807n, 5), failureKey = randomUUID();
    const body = { productId: max.id, variantId: null, quantity: 2 };
    const failure = await send("post", "/items", buyer, body, failureKey).expect(409); code(failure, "CART_AMOUNT_LIMIT_EXCEEDED");
    assert.equal((await get(buyer)).version, cart.version);
    await db.product.update({ where: { id: max.id }, data: { priceMinor: 1n } });
    assert.deepEqual((await send("post", "/items", buyer, body, failureKey).expect(409)).body, failure.body);
    const maxLine = await add(buyer, max.id, 2);
    await db.product.update({ where: { id: max.id }, data: { priceMinor: 9223372036854775807n } });
    cart = await get(buyer); assert.equal(cart.eligibleSelectedSubtotalMinor, null); assert.equal(cart.selectedUnavailableCount, 1);
    assert.deepEqual(cart.issues, ["SELECTED_ITEMS_UNAVAILABLE", "AMOUNT_LIMIT_EXCEEDED"]);
    await send("patch", "/selection", buyer, { expectedVersion: maxLine.version, cartItemIds: [maxLine.itemId], isSelected: false }).expect(200);
    cart = await get(buyer); assert.equal(cart.eligibleSelectedSubtotalMinor, "18014398509481986"); assert.equal(cart.selectionReady, true);
    const sumBuyer = await actor(); await add(sumBuyer, max.id);
    await add(sumBuyer, (await simple(f, 1n)).id);
    const overflow = await get(sumBuyer); assert.equal(overflow.selectedUnavailableCount, 0); assert.equal(overflow.eligibleSelectedSubtotalMinor, null);
    assert.deepEqual(overflow.issues, ["AMOUNT_LIMIT_EXCEEDED"]); assert.equal(overflow.selectionReady, false);
  });

  test("the 200-line limit permits merging, rejects a new line atomically and replays its refusal", async () => {
    const buyer = await actor(), f = await fixture(), cart = await get(buyer);
    const ids = Array.from({ length: 200 }, () => randomUUID());
    await db.$transaction(async tx => {
      await tx.product.createMany({ data: ids.map(id => ({ id, storeId: f.store.id, categoryId: f.category.id,
        name: "Граничний товар", slug: `${prefix}-${id}`, description: "<p>Fixture</p>", priceMinor: 100n,
        stockQuantity: 10, publicationStatus: "ACTIVE" as const, publishedAt: new Date() })) });
      await tx.skuRegistry.createMany({ data: ids.map(id => ({ storeId: f.store.id, productId: id, sku: `CART-${id.toUpperCase()}` })) });
      await tx.cartItem.createMany({ data: ids.map(id => ({ cartId: cart.id, productId: id, itemKey: `product:${id}`, quantity: 1 })) });
    }, { timeout: 15000 });
    const extra = await simple(f), key = randomUUID(), body = { productId: extra.id, variantId: null, quantity: 1 };
    const failure = await send("post", "/items", buyer, body, key).expect(409); code(failure, "CART_LIMIT_REACHED");
    assert.equal((await get(buyer)).version, cart.version);
    const merged = await add(buyer, ids[0]!, 1, null, 200); assert.equal(merged.quantity, 2);
    assert.equal((await get(buyer)).lineCount, 200);
    await send("delete", `/items/${merged.itemId}`, buyer, { expectedVersion: merged.version }).expect(200);
    assert.deepEqual((await send("post", "/items", buyer, body, key).expect(409)).body, failure.body);
    await add(buyer, extra.id); assert.equal((await get(buyer)).lineCount, 200);
  });

  test("version exhaustion blocks real mutations while an eligible no-op preserves the maximum", async () => {
    const buyer = await actor(), f = await fixture(), p = await simple(f), added = await add(buyer, p.id);
    await db.cart.update({ where: { id: added.cartId }, data: { version: 2147483647 } });
    code(await send("patch", `/items/${added.itemId}`, buyer, { expectedVersion: 2147483647, quantity: 2 }).expect(409), "CART_VERSION_LIMIT_REACHED");
    code(await send("post", "/items", buyer, { productId: p.id, variantId: null, quantity: 1 }).expect(409), "CART_VERSION_LIMIT_REACHED");
    const noop = (await send("patch", `/items/${added.itemId}`, buyer, { expectedVersion: 2147483647, quantity: 1 }).expect(200)).body.data as CartMutationReceipt;
    assert.equal(noop.changed, false); assert.equal(noop.version, 2147483647);
    const cart = await get(buyer); assert.equal(cart.version, 2147483647); assert.equal(lines(cart)[0]!.quantity, 1);
  });
});
