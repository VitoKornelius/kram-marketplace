import { randomUUID } from "node:crypto";
import type { ReturnDetailDTO, ReturnReceipt, ResolutionReceipt } from "@marketplace/shared";
import { exact, resolutionFixtures, type ResolutionActor } from "./resolution-fixtures.js";

/** Shared, real HTTP workflows for physical-return tests; no fabricated paid graphs. */
export function returnsFixtures(...args: Parameters<typeof resolutionFixtures>) {
  const f = resolutionFixtures(...args), db = args[0];
  async function shipped(options: { variant?: boolean; priceMinor?: bigint; quantity?: number } = {}) {
    const buyer = await f.actor(), seller = await f.shop(), item = await f.product(seller, options.variant ?? false, options.priceMinor ?? 10000n);
    const checkout = await f.checkout(buyer, [{ product: item, quantity: options.quantity ?? 1 }]);
    const initial = checkout.read.storeOrders[0]!;
    await f.advance(seller.owner, initial.id, initial.version, "SHIPPED");
    const order = await f.buyerOrder(buyer, initial.id);
    return { buyer, seller, item, order, ...checkout };
  }
  async function requested(options: Parameters<typeof shipped>[0] = {}) {
    const flow = await shipped(options);
    const body = { expectedVersion: flow.order.version, reason: "WRONG_ITEM", comment: "Отриманий товар не відповідає замовленню." };
    const key = randomUUID();
    const row = (await f.post(`/orders/${flow.order.id}/returns`, flow.buyer, body, key).expect(201)).body.data as ReturnReceipt;
    return { ...flow, row, requestBody: body, requestKey: key };
  }
  async function approved(options: Parameters<typeof shipped>[0] = {}) {
    const flow = await requested(options);
    const row = (await f.post(`/seller/returns/${flow.row.returnId}/approve`, flow.seller.owner,
      { expectedVersion: flow.row.version, decisionReason: "Повернення товарів погоджено." }).expect(200)).body.data as ReturnReceipt;
    return { ...flow, row };
  }
  async function dispatched(options: Parameters<typeof shipped>[0] = {}) {
    const flow = await approved(options);
    const row = (await f.post(`/returns/${flow.row.returnId}/ship`, flow.buyer, { expectedVersion: flow.row.version,
      returnCarrier: "Зворотний перевізник", returnTrackingNumber: `RETURN-${randomUUID()}` }).expect(200)).body.data as ReturnReceipt;
    return { ...flow, row };
  }
  async function required(options: Parameters<typeof shipped>[0] = {}) {
    const flow = await shipped(options), admin = await f.actor("ADMIN");
    const opened = (await f.post(`/orders/${flow.order.id}/disputes`, flow.buyer, { expectedVersion: flow.order.version,
      reason: "WRONG_ITEM", description: "Потрібне повернення отриманого товару." }).expect(201)).body.data;
    const decision = (await f.post(`/admin/disputes/${opened.disputeId}/resolve`, admin, { expectedVersion: opened.version,
      decision: "BUYER", returnRequired: true, decisionReason: "Повернути кошти після отримання повернення.",
      expectedReturnVersion: null, returnRequest: { reason: "WRONG_ITEM", comment: "Повернення за рішенням адміністратора." } }).expect(200)).body.data as ResolutionReceipt;
    const row = (await f.post(`/returns/${decision.returnRequest!.id}/ship`, flow.buyer, { expectedVersion: decision.returnRequest!.version,
      returnCarrier: "Зворотний перевізник", returnTrackingNumber: `REQUIRED-${randomUUID()}` }).expect(200)).body.data as ReturnReceipt;
    return { ...flow, admin, decision, row };
  }
  /** Valid legacy data may preserve an approval time without knowing its actor. */
  async function legacyApprovedTerminal(status: "REJECTED" | "CANCELLED") {
    const flow = await shipped();
    const now = (await db.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() AS "now"`)[0]!.now;
    const legacy = await db.returnRequest.create({ data: { storeOrderId: flow.order.id, storeId: flow.seller.store.id, buyerId: flow.buyer.id,
      reason: "WRONG_ITEM", comment: "Історичний запит; автор первісного погодження невідомий.", status, requestedAt: now, createdAt: now,
      approvedAt: now, approvedByUserId: null, ...(status === "REJECTED" ? { rejectedAt: now } : {}), decisionReason: "Історичне закриття запиту." } });
    return { ...flow, legacy };
  }
  async function detail(as: ResolutionActor, id: string, scope: "BUYER" | "SELLER" | "ADMIN" = "BUYER"): Promise<ReturnDetailDTO> {
    const prefix = scope === "BUYER" ? "" : scope === "SELLER" ? "/seller" : "/admin";
    return (await f.get(`${prefix}/returns/${id}`, as).expect(200)).body.data;
  }
  async function businessState(checkoutId: string) {
    const rows = await db.returnRequest.findMany({ where: { storeOrder: { checkoutOrderId: checkoutId } }, orderBy: { id: "asc" },
      include: { events: { orderBy: { returnVersion: "asc" } } } });
    return exact({ original: await f.businessState(checkoutId), returns: rows,
      returnNotices: await db.notification.findMany({ where: { entityId: { in: rows.map(row => row.id) } }, orderBy: { id: "asc" } }),
      returnAudits: await db.adminAuditLog.findMany({ where: { entityId: { in: rows.map(row => row.id) } }, orderBy: { id: "asc" } }) });
  }
  return { ...f, shipped, requested, approved, dispatched, required, legacyApprovedTerminal, detail, businessState };
}
