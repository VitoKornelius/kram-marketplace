import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { CheckoutCreatedReceipt, CheckoutDeliveryInput, FulfillmentReceipt, ReturnReceipt,
  ReviewMutationReceipt, StoreOrderStatus } from "@marketplace/shared";
import { db } from "../../src/db.js";
import { addItem, getCart, removeItem } from "../../src/cart/service.js";
import { createCheckout, previewCheckout, confirmDemoPayment } from "../../src/checkout/service.js";
import { confirmOrder, startProcessing, shipOrder, confirmReceipt } from "../../src/fulfillment/service.js";
import { cancelCheckout, cancelOrder, openDispute } from "../../src/resolution/service.js";
import { requestReturn, decideReturn, shipReturn, receiveReturn } from "../../src/returns/service.js";
import { createProductReview, createStoreReview, createReply } from "../../src/reviews/service.js";
import { start as startChat, send as sendChat, markRead } from "../../src/chat/service.js";
import { collectView } from "../../src/analytics-events/service.js";
import { updatePlatformSetting } from "../../src/platform-settings/service.js";
import type { DemoActor, DemoCatalog, DemoProduct, DemoScenarioResult, DemoStore } from "./types.js";

// This module is imported only after the entrypoint has verified and locked the
// isolated demo database. All mutations below go through the production services.
const operation = (actor: DemoActor) => ({ actorId: actor.actorId, sessionId: actor.sessionId,
  key: randomUUID(), requestId: randomUUID() });

function receipt<T>(response: { status: number; body: unknown }): T {
  assert.ok(response.status >= 200 && response.status < 300, `Demo service returned HTTP ${response.status}`);
  assert.ok(response.body && typeof response.body === "object" && "data" in response.body, "Demo service receipt missing data");
  return (response.body as { data: T }).data;
}

const delivery = (buyer: DemoActor): CheckoutDeliveryInput => ({
  recipientFirstName: "Демо", recipientLastName: "Покупець", recipientPhone: "+380500000000",
  recipientEmail: buyer.email, city: "Київ", deliveryMethod: "BRANCH", requestedCarrier: "Демо доставка",
  branchNumber: "1", addressLine: null, postalCode: null,
  deliveryNote: "Навчальне замовлення. Фізичне відправлення не виконується.",
});

function productAt(store: DemoStore, index: number): DemoProduct {
  const product = store.products.find(row => row.index === index);
  assert.ok(product, `Missing demo product ${store.slug}/${index}`);
  assert.equal(Boolean(product.defaultVariantId), index >= 16, "Unexpected demo purchase target mode");
  return product;
}

async function orderState(id: string) {
  return db.storeOrder.findUniqueOrThrow({ where: { id }, include: { items: true } });
}

async function advance(owner: DemoActor, id: string, to: "PROCESSING" | "SHIPPED") {
  const order = await orderState(id);
  let result = receipt<FulfillmentReceipt>(await confirmOrder(operation(owner), id, { expectedVersion: order.version }));
  result = receipt<FulfillmentReceipt>(await startProcessing(operation(owner), id, { expectedVersion: result.version }));
  if (to === "SHIPPED") result = receipt<FulfillmentReceipt>(await shipOrder(operation(owner), id,
    { expectedVersion: result.version, carrier: "Демо доставка", trackingNumber: `DEMO-${randomUUID()}` }));
  return result;
}

/** Build nine independent stories; EXPECTED in manifest.ts remains an independent oracle. */
export async function populateScenarios(catalog: DemoCatalog): Promise<DemoScenarioResult> {
  assert.equal(catalog.stores.length, 4);
  assert.equal(catalog.buyers.length, 6);
  const result: DemoScenarioResult = { scenarios: [], conversationIds: [], reviewIds: [] };
  const stores = catalog.stores;
  const buyer = (index: number) => {
    assert.ok(index >= 0 && index < 5, "The sixth demo buyer must stay empty");
    return catalog.buyers[index]!;
  };
  const setting = await db.platformSetting.findUnique({ where: { key: "commissionRateBps" }, select: { version: true } });
  receipt(await updatePlatformSetting(operation(catalog.admin), "commissionRateBps", {
    expectedVersion: setting?.version ?? null, value: 500, reason: "Демонстраційний набір: комісія 5% для контрольних підсумків.",
  }));

  async function conversation(as: DemoActor, store: DemoStore, product: DemoProduct) {
    const started = await startChat(operation(as), { storeId: store.id });
    const id = started.data.id;
    if (!result.conversationIds.includes(id)) {
      result.conversationIds.push(id);
      await sendChat(operation(as), id, randomUUID(), { text: "Вітаю! Підкажіть, будь ласка, чи можна замовити цей товар?",
        productId: product.id, storeOrderId: null, uploadIds: [] });
      const answer = await sendChat(operation(store.owner), id, randomUUID(), {
        text: "Вітаємо! Так, товар доступний. Після оплати підготуємо його до відправлення.",
        productId: product.id, storeOrderId: null, uploadIds: [] });
      await markRead(operation(as), id, answer.id);
      await sendChat(operation(as), id, randomUUID(), { text: "Дякую за відповідь, оформлюю замовлення.",
        productId: null, storeOrderId: null, uploadIds: [] });
    }
  }

  async function checkout(key: string, as: DemoActor, targets: { store: DemoStore; index: number }[], pay = true) {
    const cartBefore = await getCart(as);
    assert.equal(cartBefore.groups.flatMap(group => group.items).length, 0, "Demo checkout requires an empty cart");
    for (const target of targets) {
      const product = productAt(target.store, target.index);
      // Establish chat before ORDER_CREATED and subsequent fulfillment events.
      await conversation(as, target.store, product);
      receipt(await addItem(operation(as), { productId: product.id, variantId: product.defaultVariantId, quantity: 1 }));
    }
    const cart = await getCart(as);
    const quote = await previewCheckout(as, { expectedCartVersion: cart.version, delivery: delivery(as) });
    assert.equal(quote.stores.length, targets.length);
    assert.equal(quote.totalAmountMinor, String(targets.length * 10000));
    for (const group of quote.stores) {
      assert.equal(group.items.length, 1);
      assert.equal(group.itemsSubtotalMinor, "10000");
      assert.equal(group.items[0]!.quantity, 1);
    }
    const created = receipt<CheckoutCreatedReceipt>(await createCheckout(operation(as), { quoteId: quote.quoteId, quoteToken: quote.quoteToken }));
    if (pay) receipt(await confirmDemoPayment(operation(as), created.paymentId, { outcome: "SUCCESS" }));
    const orders = await db.storeOrder.findMany({ where: { checkoutOrderId: created.checkoutId }, orderBy: { sequenceNumber: "asc" } });
    assert.equal(orders.length, targets.length);
    const scenario = { key, checkoutId: created.checkoutId, buyerId: as.actorId,
      storeOrderIds: orders.map(order => order.id), expectedStatuses: [] as string[] };
    result.scenarios.push(scenario);
    return { created, orders, scenario };
  }

  async function expectOrder(id: string, expected: StoreOrderStatus) {
    assert.equal((await orderState(id)).status, expected);
  }

  const completeBuyer = buyer(0);
  const completed = await checkout("four-stores-completed", completeBuyer,
    stores.map((store, index) => ({ store, index: index % 2 === 0 ? 2 : 16 })));
  for (const initial of completed.orders) {
    const store = stores.find(row => row.id === initial.storeId)!;
    const shipped = await advance(store.owner, initial.id, "SHIPPED");
    receipt(await confirmReceipt(operation(completeBuyer), initial.id, { expectedVersion: shipped.version, acknowledged: true }));
    await expectOrder(initial.id, "COMPLETED");
    const order = await orderState(initial.id);
    assert.equal(order.items.length, 1);
    const item = order.items[0]!;
    const productReview = receipt<ReviewMutationReceipt>(await createProductReview(operation(completeBuyer), item.productId,
      { verifiedOrderItemId: item.id, rating: 5, comment: "Товар відповідає опису, якість сподобалась. Зручне оформлення замовлення." }));
    const storeReview = receipt<ReviewMutationReceipt>(await createStoreReview(operation(completeBuyer), order.id,
      { overallRating: 5, communicationRating: 5, processingSpeedRating: 4, serviceRating: 5,
        comment: "Продавець швидко відповів на запитання та охайно підготував замовлення." }));
    result.reviewIds.push(productReview.id, storeReview.id);
    receipt(await createReply(operation(store.owner), { productReviewId: productReview.id,
      content: "Дякуємо за відгук! Раді, що товар вам сподобався." }));
    receipt(await createReply(operation(store.owner), { storeReviewId: storeReview.id,
      content: "Дякуємо за довіру та детальний відгук. Будемо раді вашим наступним замовленням." }));
  }
  completed.scenario.expectedStatuses = completed.orders.map(() => "COMPLETED");

  const paid = await checkout("paid-awaiting-seller", buyer(1), [{ store: stores[0]!, index: 2 }]);
  await expectOrder(paid.orders[0]!.id, "PAID");
  paid.scenario.expectedStatuses = ["PAID"];

  const processing = await checkout("processing", buyer(1), [{ store: stores[1]!, index: 16 }]);
  await advance(stores[1]!.owner, processing.orders[0]!.id, "PROCESSING");
  await expectOrder(processing.orders[0]!.id, "PROCESSING");
  processing.scenario.expectedStatuses = ["PROCESSING"];

  const shipped = await checkout("shipped", buyer(2), [{ store: stores[2]!, index: 2 }]);
  await advance(stores[2]!.owner, shipped.orders[0]!.id, "SHIPPED");
  await expectOrder(shipped.orders[0]!.id, "SHIPPED");
  shipped.scenario.expectedStatuses = ["SHIPPED"];

  const disputed = await checkout("disputed", buyer(2), [{ store: stores[3]!, index: 16 }]);
  const disputeShipped = await advance(stores[3]!.owner, disputed.orders[0]!.id, "SHIPPED");
  receipt(await openDispute(operation(buyer(2)), disputed.orders[0]!.id, { expectedVersion: disputeShipped.version,
    reason: "NOT_RECEIVED", description: "Навчальний спір: відправлення ще не отримане, просимо перевірити доставку." }));
  await expectOrder(disputed.orders[0]!.id, "DISPUTED");
  disputed.scenario.expectedStatuses = ["DISPUTED"];

  const cancelled = await checkout("paid-cancellation-refunded", buyer(3), [{ store: stores[0]!, index: 16 }]);
  receipt(await cancelOrder(operation(buyer(3)), cancelled.orders[0]!.id, "BUYER", {
    expectedVersion: cancelled.orders[0]!.version, reason: "BUYER_CHANGED_MIND", comment: "Навчальне скасування до відправлення." }));
  await expectOrder(cancelled.orders[0]!.id, "CANCELLED");
  cancelled.scenario.expectedStatuses = ["CANCELLED"];

  const returned = await checkout("physical-return-restocked-refunded", buyer(3), [{ store: stores[1]!, index: 16 }]);
  const returnShipped = await advance(stores[1]!.owner, returned.orders[0]!.id, "SHIPPED");
  let returnedReceipt = receipt<ReturnReceipt>(await requestReturn(operation(buyer(3)), returned.orders[0]!.id, {
    expectedVersion: returnShipped.version, reason: "WRONG_ITEM", comment: "Навчальний приклад повернення товару продавцю." }));
  returnedReceipt = receipt<ReturnReceipt>(await decideReturn(operation(stores[1]!.owner), returnedReceipt.returnId, "APPROVE", {
    expectedVersion: returnedReceipt.version, decisionReason: "Погоджено повернення та перевірку комплектності." }));
  returnedReceipt = receipt<ReturnReceipt>(await shipReturn(operation(buyer(3)), returnedReceipt.returnId, {
    expectedVersion: returnedReceipt.version, returnCarrier: "Демо доставка", returnTrackingNumber: `DEMO-RETURN-${randomUUID()}` }));
  returnedReceipt = receipt<ReturnReceipt>(await receiveReturn(operation(stores[1]!.owner), returnedReceipt.returnId, "SELLER", {
    expectedVersion: returnedReceipt.version, restockDecision: "RESTOCK", reason: "Товар отримано цілим, комплектність перевірено, повертаємо на склад." }));
  assert.equal(returnedReceipt.status, "REFUNDED");
  assert.equal(returnedReceipt.restockDecision, "RESTOCK");
  await expectOrder(returned.orders[0]!.id, "REFUNDED");
  returned.scenario.expectedStatuses = ["REFUNDED"];

  // Cancellation intentionally preserves cart lines. Remove them through the cart
  // service before this buyer starts another independent checkout.
  for (const failure of [true, false]) {
    const flow = await checkout(failure ? "failed-payment-unpaid-cancelled" : "unpaid-cancelled", buyer(4),
      [{ store: stores[failure ? 2 : 3]!, index: 2 }], false);
    if (failure) receipt(await confirmDemoPayment(operation(buyer(4)), flow.created.paymentId, { outcome: "FAILURE" }));
    const parent = await db.checkoutOrder.findUniqueOrThrow({ where: { id: flow.created.checkoutId }, select: { version: true } });
    receipt(await cancelCheckout(operation(buyer(4)), flow.created.checkoutId, { expectedVersion: parent.version }));
    await expectOrder(flow.orders[0]!.id, "CANCELLED");
    flow.scenario.expectedStatuses = ["CANCELLED"];
    const cart = await getCart(buyer(4));
    let version = cart.version;
    for (const item of cart.groups.flatMap(group => group.items)) {
      const removed = receipt<{ version: number }>(await removeItem(operation(buyer(4)), item.id, { expectedVersion: version }));
      version = removed.version;
    }
  }

  // Trusted server-generated guest identities belong in service context, never in
  // the public event body. Every session/target pair is unique even within a bucket.
  for (const store of stores) {
    for (let index = 0; index < 6; index++) await collectView({ sessionId: randomUUID() }, { eventType: "STORE_VIEW", storeId: store.id });
    for (const index of [2, 3, 4, 5, 6, 7, 8, 9, 16, 17, 18, 19]) {
      const product = productAt(store, index);
      await collectView({ sessionId: randomUUID() }, { eventType: "PRODUCT_VIEW", productId: product.id,
        ...(product.defaultVariantId ? { variantId: product.defaultVariantId } : {}) });
    }
  }
  assert.equal(result.scenarios.length, 9);
  assert.equal(result.scenarios.reduce((sum, row) => sum + row.storeOrderIds.length, 0), 12);
  return result;
}
