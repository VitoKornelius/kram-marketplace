import { randomUUID } from "node:crypto";
import request from "supertest";
import type { ReviewMutationReceipt } from "@marketplace/shared";
import { resolutionFixtures, type ResolutionActor } from "./resolution-fixtures.js";

/** Reviews use real paid and completed order flows; fixtures never invent eligibility statuses. */
export function reviewsFixtures(...args: Parameters<typeof resolutionFixtures>) {
  const f = resolutionFixtures(...args), db = args[0], app = args[1];
  function mutate(method: "post" | "patch" | "delete", path: string, actor: ResolutionActor, body: object, key = randomUUID()) {
    return request(app)[method](`/api/v1${path}`).set("Authorization", actor.bearer).set("Origin", process.env.APP_ORIGIN!)
      .set("Idempotency-Key", key).send(body);
  }
  async function purchased(options: { buyer?: ResolutionActor; seller?: Awaited<ReturnType<typeof f.shop>>;
    item?: Awaited<ReturnType<typeof f.product>>; completed?: boolean } = {}) {
    const buyer = options.buyer ?? await f.actor(), seller = options.seller ?? await f.shop(), item = options.item ?? await f.product(seller);
    const checkout = await f.checkout(buyer, [{ product: item }]), initial = checkout.read.storeOrders[0]!;
    const version = await f.advance(seller.owner, initial.id, initial.version, "SHIPPED");
    if (options.completed !== false) await f.post(`/orders/${initial.id}/confirm-receipt`, buyer, { expectedVersion: version, acknowledged: true }).expect(200);
    const order = await f.buyerOrder(buyer, initial.id);
    const basis = await db.orderItem.findFirstOrThrow({ where: { storeOrderId: order.id, productId: item.id }, select: { id: true } });
    return { buyer, seller, item, order, basis, ...checkout };
  }
  async function productReview(flow: Awaited<ReturnType<typeof purchased>>, rating = 5, comment = "Відгук покупця") {
    return (await f.post(`/products/${flow.item.id}/reviews`, flow.buyer, { verifiedOrderItemId: flow.basis.id, rating, comment }).expect(201))
      .body.data as ReviewMutationReceipt;
  }
  async function storeReview(flow: Awaited<ReturnType<typeof purchased>>, overallRating = 5) {
    return (await f.post(`/orders/${flow.order.id}/store-review`, flow.buyer,
      { overallRating, communicationRating: 4, processingSpeedRating: 3, serviceRating: 2 }).expect(201)).body.data as ReviewMutationReceipt;
  }
  const publicGet = (path: string) => request(app).get(`/api/v1${path}`);
  return { ...f, mutate, purchased, productReview, storeReview, publicGet };
}
