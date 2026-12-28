import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import type { Response, Test } from "supertest";
import type { ResolutionActor } from "./helpers/resolution-fixtures.js";
import { returnsFixtures } from "./helpers/returns-fixtures.js";
import { holdFulfillmentLock, waitForFulfillmentBlock } from "./helpers/fulfillment-fixtures.js";

// Explicit opt-in: never use the developer/runtime database for these writes.
const testDatabase = process.env.DATABASE_TEST_URL;
if (testDatabase) {
  const url = new URL(testDatabase);
  assert.ok(["postgres:", "postgresql:"].includes(url.protocol));
  assert.match(decodeURIComponent(url.pathname.slice(1)), /(?:^|[_-])test(?:ing)?(?:$|[_-])/i,
    "Return transition races require an explicitly named isolated test database");
}
process.env.DATABASE_URL = testDatabase ?? "postgresql://test:test@127.0.0.1:1/returns_transition_races_test";
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "returns-transition-races-test-only-secret-".repeat(4);
process.env.APP_ORIGIN = "http://localhost:8088";
process.env.COOKIE_SECURE = "false";
process.env.LOG_LEVEL = "silent";
const { createApp } = await import("../src/app.js");
const { db } = await import("../src/db.js");
const { signAccess } = await import("../src/auth/crypto.js");
const app = createApp({ credentialLimit: 1000, mailer: async () => {} });
const f = returnsFixtures(db, app, signAccess, testDatabase ?? process.env.DATABASE_URL);
type Flow = Awaited<ReturnType<typeof f.shipped>>;
type Command = { key: string; actorId: string; execute: () => Test };

function command(path: string, actor: ResolutionActor, body: object): Command {
  const key = randomUUID();
  return { key, actorId: actor.id, execute: () => f.post(path, actor, body, key) };
}
function error(response: Response, code: string) {
  assert.equal(response.status, 409, JSON.stringify(response.body));
  assert.equal(response.body.error.code, code); assert.ok(response.body.error.requestId);
  assert.equal(response.headers["cache-control"], "no-store");
}
function requestReturn(flow: Flow) {
  return command(`/orders/${flow.order.id}/returns`, flow.buyer,
    { expectedVersion: flow.order.version, reason: "WRONG_ITEM", comment: "The delivered items differ from the whole original order." });
}
function confirmReceipt(flow: Flow) {
  return command(`/orders/${flow.order.id}/confirm-receipt`, flow.buyer,
    { expectedVersion: flow.order.version, acknowledged: true });
}
function openDispute(flow: Flow) {
  return command(`/orders/${flow.order.id}/disputes`, flow.buyer,
    { expectedVersion: flow.order.version, reason: "WRONG_ITEM", description: "Please review the delivered items against the original order." });
}

/** The leader owns participant locks before waiting on CheckoutOrder. Prove a
 * real follower -> leader -> barrier PostgreSQL wait chain before release. This
 * also exercises child re-reading when REQUEST adds a row without changing the
 * order version. No timer, HTTP launch order, or optimistic race is the proof. */
async function orderedRace(flow: Flow, first: Command, second: Command) {
  const before = await f.businessState(flow.created.checkoutId);
  const barrier = await holdFulfillmentLock(db,
    tx => tx.$queryRaw`SELECT id FROM "CheckoutOrder" WHERE id = ${flow.created.checkoutId}::uuid FOR UPDATE`);
  const leading = first.execute().timeout({ response: 12_000, deadline: 15_000 }).then(response => response);
  let following: Promise<Response> | undefined;
  try {
    const [firstPid] = await waitForFulfillmentBlock(db, barrier.pid); assert.ok(firstPid);
    following = second.execute().timeout({ response: 12_000, deadline: 15_000 }).then(response => response);
    await waitForFulfillmentBlock(db, firstPid);
    await waitForFulfillmentBlock(db, barrier.pid, 2);
    assert.equal(await f.businessState(flow.created.checkoutId), before, "No business write may escape the held barrier");
  } finally {
    barrier.release();
    try { await barrier.done; }
    finally { await Promise.allSettled([leading, ...(following ? [following] : [])]); }
  }
  assert.ok(following);
  return Promise.all([leading, following]);
}

async function graph(flow: Flow) {
  const order = await db.storeOrder.findUniqueOrThrow({ where: { id: flow.order.id }, include: {
    items: { orderBy: { id: "asc" } }, shipment: true, cancellation: true, dispute: true,
    statusHistory: { orderBy: { id: "asc" } },
    paymentAllocation: { include: { statusHistory: { orderBy: { id: "asc" } } } },
    checkoutOrder: { include: { successfulPayment: true } },
    returnRequest: { include: { events: { orderBy: { returnVersion: "asc" } } } },
  } });
  const ids = [order.checkoutOrderId, order.id, ...(order.returnRequest ? [order.returnRequest.id] : []),
    ...(order.dispute ? [order.dispute.id] : [])];
  return { order, stock: await f.stock([flow.item]),
    movements: await db.inventoryMovement.findMany({ where: { orderItem: { storeOrderId: order.id } }, orderBy: { id: "asc" } }),
    notices: await db.notification.findMany({ where: { entityId: { in: ids } }, orderBy: { id: "asc" } }),
    audits: await db.adminAuditLog.findMany({ where: { entityId: { in: ids } }, orderBy: { id: "asc" } }),
    returnCount: await db.returnRequest.count({ where: { storeOrderId: order.id } }),
    disputeCount: await db.dispute.count({ where: { storeOrderId: order.id } }),
  };
}
type Graph = Awaited<ReturnType<typeof graph>>;

function unchangedAssets(before: Graph, current: Graph) {
  assert.deepEqual(current.order.checkoutOrder, before.order.checkoutOrder, "No parent payment or checkout mutation");
  assert.deepEqual(current.order.items, before.order.items, "Original item and money snapshots remain immutable");
  assert.equal(current.stock, before.stock); assert.deepEqual(current.movements, before.movements);
  assert.deepEqual(current.audits, before.audits); assert.deepEqual(current.order.cancellation, before.order.cancellation);
  assert.equal(current.order.refundedAt, null); assert.equal(current.order.paymentAllocation!.refundedAt, null);
  assert.equal(current.order.paymentAllocation!.paidOutAt, null);
}
function returnOnly(before: Graph, current: Graph) {
  unchangedAssets(before, current);
  const { returnRequest: _beforeReturn, ...beforeOrder } = before.order;
  const { returnRequest: _currentReturn, ...currentOrder } = current.order;
  assert.deepEqual(currentOrder, beforeOrder, "Return-only transitions cannot change order, shipment, allocation, or their histories");
  assert.equal(current.disputeCount, 0);
}
type OrdinaryAction = "REQUEST" | "APPROVE" | "REJECT" | "CANCEL" | "SHIP";
const actionStatus = { REQUEST: "REQUESTED", APPROVE: "APPROVED", REJECT: "REJECTED", CANCEL: "CANCELLED", SHIP: "RETURN_SHIPPED" } as const;
function ordinaryReturn(flow: Flow, current: Graph, actions: OrdinaryAction[], before?: Graph) {
  assert.equal(current.returnCount, 1); const row = current.order.returnRequest; assert.ok(row);
  assert.equal(row.storeOrderId, flow.order.id); assert.equal(row.storeId, flow.seller.store.id); assert.equal(row.buyerId, flow.buyer.id);
  assert.equal(row.disputeId, null); assert.equal(row.reason, "WRONG_ITEM");
  assert.equal(row.status, actionStatus[actions.at(-1)!]); assert.equal(row.version, actions.length - 1);
  assert.deepEqual(row.events.map((event) => [event.action, event.fromStatus, event.toStatus, event.returnVersion,
    event.actorType, event.actorUserId]), actions.map((action, index) => [action,
    index === 0 ? null : actionStatus[actions[index - 1]!], actionStatus[action], index,
    action === "APPROVE" || action === "REJECT" ? "STORE" : "BUYER",
    action === "APPROVE" || action === "REJECT" ? flow.seller.owner.id : flow.buyer.id]));
  assert.deepEqual(row.requestedAt, row.events[0]!.createdAt);
  assert.deepEqual(row.approvedAt, row.events.find(event => event.action === "APPROVE")?.createdAt ?? null);
  assert.equal(row.approvedByUserId, actions.includes("APPROVE") ? flow.seller.owner.id : null);
  assert.deepEqual(row.rejectedAt, row.events.find(event => event.action === "REJECT")?.createdAt ?? null);
  assert.deepEqual(row.returnShippedAt, row.events.find(event => event.action === "SHIP")?.createdAt ?? null);
  if (!actions.includes("SHIP")) { assert.equal(row.returnCarrier, null); assert.equal(row.returnTrackingNumber, null); }
  for (const field of ["returnReceivedAt", "refundedAt", "restockedAt"] as const) assert.equal(row[field], null);
  assert.equal(row.restockDecision, "PENDING");
  if (before?.order.returnRequest) {
    const original = before.order.returnRequest;
    for (const field of ["id", "publicNumber", "storeOrderId", "storeId", "buyerId", "reason", "comment", "requestedAt", "createdAt"] as const)
      assert.deepEqual(row[field], original[field]);
    assert.deepEqual(row.events.slice(0, original.events.length), original.events);
  }
  return row;
}
type Notice = Pick<Graph["notices"][number], "entityId" | "type" | "context" | "recipientUserId">;
function partyNotices(flow: Flow, entityId: string, type: string): Notice[] {
  return [{ entityId, type, context: "BUYER", recipientUserId: flow.buyer.id },
    { entityId, type, context: "SELLER", recipientUserId: flow.seller.owner.id }];
}
function exactNotices(before: Graph, current: Graph, expected: Notice[]) {
  const priorIds = new Set(before.notices.map(notice => notice.id));
  assert.deepEqual(current.notices.filter(notice => priorIds.has(notice.id)), before.notices);
  const added = current.notices.filter(notice => !priorIds.has(notice.id));
  const signature = (notice: Notice) => JSON.stringify([notice.entityId, notice.type, notice.context, notice.recipientUserId]);
  assert.deepEqual(added.map(signature).sort(), expected.map(signature).sort());
  assert.equal(new Set(current.notices.map(notice => notice.deduplicationKey)).size, current.notices.length);
  for (const notice of added.filter(value => value.entityId === current.order.returnRequest?.id)) {
    const event = current.order.returnRequest!.events.at(-1)!;
    assert.equal(notice.deduplicationKey,
      `RETURN:${current.order.returnRequest!.id}:${event.id}:${notice.context}:${notice.recipientUserId}:${notice.type}`);
  }
}
function orderTransition(flow: Flow, before: Graph, current: Graph, kind: "receipt" | "dispute") {
  unchangedAssets(before, current);
  const order = current.order, allocation = order.paymentAllocation!, oldAllocation = before.order.paymentAllocation!;
  const status = kind === "receipt" ? "COMPLETED" : "DISPUTED", allocationStatus = kind === "receipt" ? "RELEASED" : "DISPUTED";
  const reason = kind === "receipt" ? "CONFIRM_RECEIPT" : "OPEN_DISPUTE";
  const occurredAt = kind === "receipt" ? order.completedAt : order.disputedAt; assert.ok(occurredAt);
  const newHistory = order.statusHistory.filter(event => !before.order.statusHistory.some(previous => previous.id === event.id));
  const newAllocationHistory = allocation.statusHistory.filter(event => !oldAllocation.statusHistory.some(previous => previous.id === event.id));
  assert.equal(newHistory.length, 1); assert.equal(newAllocationHistory.length, 1);
  assert.deepEqual(order.statusHistory.filter(event => event.id !== newHistory[0]!.id), before.order.statusHistory);
  assert.deepEqual(allocation.statusHistory.filter(event => event.id !== newAllocationHistory[0]!.id), oldAllocation.statusHistory);
  for (const [event, from, to] of [[newHistory[0]!, "SHIPPED", status], [newAllocationHistory[0]!, "HELD", allocationStatus]] as const) {
    assert.equal(event.fromStatus, from); assert.equal(event.toStatus, to); assert.equal(event.reason, reason);
    assert.equal(event.actorType, "BUYER"); assert.equal(event.actorUserId, flow.buyer.id); assert.deepEqual(event.createdAt, occurredAt);
  }
  assert.deepEqual(allocation, { ...oldAllocation, status: allocationStatus, version: oldAllocation.version + 1,
    releasedAt: kind === "receipt" ? occurredAt : null, disputedAt: kind === "dispute" ? occurredAt : null,
    updatedAt: allocation.updatedAt, statusHistory: allocation.statusHistory });
  assert.deepEqual(order, { ...before.order, status, version: before.order.version + 1,
    completedAt: kind === "receipt" ? occurredAt : null, disputedAt: kind === "dispute" ? occurredAt : null,
    updatedAt: order.updatedAt, statusHistory: order.statusHistory, paymentAllocation: allocation,
    shipment: order.shipment, dispute: order.dispute });
  assert.equal(current.returnCount, 0); assert.equal(order.returnRequest, null);
  assert.deepEqual(order.shipment, kind === "receipt" ? { ...before.order.shipment, status: "RECEIVED_CONFIRMED",
    receivedConfirmedAt: occurredAt, updatedAt: order.shipment!.updatedAt } : before.order.shipment);
  if (kind === "receipt") { assert.equal(current.disputeCount, 0); assert.equal(order.dispute, null); }
  else {
    assert.equal(current.disputeCount, 1); const dispute = order.dispute; assert.ok(dispute);
    assert.equal(dispute.storeOrderId, order.id); assert.equal(dispute.storeId, order.storeId);
    assert.equal(dispute.buyerId, flow.buyer.id); assert.equal(dispute.openedByUserId, flow.buyer.id);
    assert.equal(dispute.status, "OPEN"); assert.equal(dispute.version, 0); assert.equal(dispute.returnRequired, false);
    assert.equal(dispute.decision, null); assert.equal(dispute.resolvedAt, null); assert.deepEqual(dispute.openedAt, occurredAt);
  }
}
async function exactReplays(flow: Flow, commands: Command[], responses: Response[]) {
  const settled = await f.businessState(flow.created.checkoutId);
  for (let index = 0; index < commands.length; index++) {
    const replay = await commands[index]!.execute().timeout({ response: 12_000, deadline: 15_000 });
    assert.equal(replay.status, responses[index]!.status); assert.deepEqual(replay.body, responses[index]!.body);
    const claims = await db.idempotencyRecord.findMany({ where: { actorUserId: commands[index]!.actorId, key: commands[index]!.key } });
    assert.equal(claims.length, 1); assert.equal(claims[0]!.status, responses[index]!.status < 400 ? "SUCCEEDED" : "FAILED");
  }
  assert.equal(await f.businessState(flow.created.checkoutId), settled, "Both success and rejection replay without any duplicate business effect");
}

after(() => db.$disconnect());
describe("independent physical returns: deterministic request and transition races", {
  skip: testDatabase ? false : "Set DATABASE_TEST_URL to an isolated database with migration 202610240012_returns applied", concurrency: false,
}, () => {
  // Real checkout/capture/fulfillment; the fixture restores its commission setting
  // and retires only its own identities/categories while retaining immutable history.
  before(f.setup); after(f.retire);

  for (const winner of ["request", "receipt"] as const)
    test(`${winner} wins ordinary Return creation versus outbound receipt`, async () => {
      const flow = await f.shipped(), before = await graph(flow), request = requestReturn(flow), receipt = confirmReceipt(flow);
      const commands = winner === "request" ? [request, receipt] : [receipt, request];
      const results = await orderedRace(flow, commands[0]!, commands[1]!);
      assert.equal(results[0]!.status, winner === "request" ? 201 : 200, JSON.stringify(results[0]!.body));
      error(results[1]!, winner === "request" ? "ORDER_HAS_ACTIVE_RETURN" : "STATUS_CONFLICT");
      const current = await graph(flow);
      if (winner === "request") {
        returnOnly(before, current); const row = ordinaryReturn(flow, current, ["REQUEST"]);
        assert.equal(current.order.version, flow.order.version, "Creating the child does not invalidate receipt by order version alone");
        assert.equal(row.id, results[0]!.body.data.returnId);
        exactNotices(before, current, partyNotices(flow, row.id, "RETURN_REQUESTED"));
      } else {
        orderTransition(flow, before, current, "receipt");
        exactNotices(before, current, [
          { entityId: flow.order.id, type: "ORDER_COMPLETED", context: "BUYER", recipientUserId: flow.buyer.id },
          { entityId: flow.order.id, type: "PAYMENT_RELEASED", context: "SELLER", recipientUserId: flow.seller.owner.id },
          { entityId: flow.order.id, type: "REVIEW_REMINDER", context: "BUYER", recipientUserId: flow.buyer.id },
        ]);
      }
      await exactReplays(flow, commands, results);
    });

  for (const winner of ["request", "dispute"] as const)
    test(`${winner} wins ordinary Return creation versus dispute opening`, async () => {
      const flow = await f.shipped(), before = await graph(flow), request = requestReturn(flow), dispute = openDispute(flow);
      const admins = await db.user.findMany({ where: { role: "ADMIN", status: "ACTIVE" }, select: { id: true } });
      const commands = winner === "request" ? [request, dispute] : [dispute, request];
      const results = await orderedRace(flow, commands[0]!, commands[1]!);
      assert.equal(results[0]!.status, 201, JSON.stringify(results[0]!.body));
      error(results[1]!, winner === "request" ? "ORDER_HAS_ACTIVE_RETURN" : "STATUS_CONFLICT");
      const current = await graph(flow);
      if (winner === "request") {
        returnOnly(before, current); const row = ordinaryReturn(flow, current, ["REQUEST"]);
        assert.equal(row.id, results[0]!.body.data.returnId);
        exactNotices(before, current, partyNotices(flow, row.id, "RETURN_REQUESTED"));
      } else {
        orderTransition(flow, before, current, "dispute");
        assert.equal(current.order.dispute!.id, results[0]!.body.data.disputeId);
        exactNotices(before, current, [...partyNotices(flow, current.order.dispute!.id, "DISPUTE_OPENED"),
          ...admins.map(admin => ({ entityId: current.order.dispute!.id, type: "DISPUTE_OPENED", context: "ADMIN" as const, recipientUserId: admin.id }))]);
      }
      await exactReplays(flow, commands, results);
    });

  for (const decision of ["approve", "reject"] as const) for (const winner of ["seller", "cancel"] as const)
    test(`${winner} wins seller ${decision} versus buyer cancellation of REQUESTED`, async () => {
      const flow = await f.requested(), before = await graph(flow);
      const decisionReason = decision === "approve" ? "Return all original items for inspection." : "The original delivery matches the order.";
      const cancelReason = "I withdraw the ordinary request before dispatch.";
      const seller = command(`/seller/returns/${flow.row.returnId}/${decision}`, flow.seller.owner,
        { expectedVersion: flow.row.version, decisionReason });
      const cancel = command(`/returns/${flow.row.returnId}/cancel`, flow.buyer, { expectedVersion: flow.row.version, reason: cancelReason });
      const commands = winner === "seller" ? [seller, cancel] : [cancel, seller];
      const results = await orderedRace(flow, commands[0]!, commands[1]!);
      assert.equal(results[0]!.status, 200, JSON.stringify(results[0]!.body));
      // Approval keeps cancellation legal, but the queued v0 intent is stale.
      // All other winners make the queued transition invalid before version checks.
      error(results[1]!, winner === "seller" && decision === "approve" ? "VERSION_CONFLICT" : "STATUS_CONFLICT");
      const current = await graph(flow); returnOnly(before, current);
      const action = winner === "cancel" ? "CANCEL" : decision === "approve" ? "APPROVE" : "REJECT";
      const row = ordinaryReturn(flow, current, ["REQUEST", action], before);
      assert.equal(row.decisionReason, winner === "cancel" ? cancelReason : decisionReason);
      assert.equal(row.events.at(-1)!.reason, row.decisionReason);
      exactNotices(before, current, partyNotices(flow, row.id, `RETURN_${action === "CANCEL" ? "CANCELLED" : action === "APPROVE" ? "APPROVED" : "REJECTED"}`));
      await exactReplays(flow, commands, results);
    });

  for (const winner of ["ship", "cancel"] as const)
    test(`${winner} wins buyer ship-back versus cancellation of APPROVED`, async () => {
      const flow = await f.approved(), before = await graph(flow), carrier = "Independent transition carrier", tracking = randomUUID();
      const ship = command(`/returns/${flow.row.returnId}/ship`, flow.buyer,
        { expectedVersion: flow.row.version, returnCarrier: carrier, returnTrackingNumber: tracking });
      const cancelReason = "I withdraw the approved return before dispatch.";
      const cancel = command(`/returns/${flow.row.returnId}/cancel`, flow.buyer, { expectedVersion: flow.row.version, reason: cancelReason });
      const commands = winner === "ship" ? [ship, cancel] : [cancel, ship];
      const results = await orderedRace(flow, commands[0]!, commands[1]!);
      assert.equal(results[0]!.status, 200, JSON.stringify(results[0]!.body)); error(results[1]!, "STATUS_CONFLICT");
      const current = await graph(flow); returnOnly(before, current);
      const row = ordinaryReturn(flow, current, ["REQUEST", "APPROVE", winner === "ship" ? "SHIP" : "CANCEL"], before);
      assert.deepEqual(row.approvedAt, before.order.returnRequest!.approvedAt);
      assert.equal(row.approvedByUserId, before.order.returnRequest!.approvedByUserId);
      if (winner === "ship") {
        assert.equal(row.returnCarrier, carrier); assert.equal(row.returnTrackingNumber, tracking);
        assert.equal(row.decisionReason, before.order.returnRequest!.decisionReason);
      } else { assert.equal(row.decisionReason, cancelReason); assert.equal(row.events.at(-1)!.reason, cancelReason); }
      exactNotices(before, current, partyNotices(flow, row.id, winner === "ship" ? "RETURN_SHIPPED" : "RETURN_CANCELLED"));
      await exactReplays(flow, commands, results);
    });

  test("distinct-key duplicate creation serializes to one lifetime Return, event, and pair of notices", async () => {
    const flow = await f.shipped(), before = await graph(flow);
    // The payload and actor are identical, so swapping these distinct keys is the
    // same schedule. One proven leader/follower ordering covers this symmetric pair.
    const commands = [requestReturn(flow), requestReturn(flow)];
    assert.notEqual(commands[0]!.key, commands[1]!.key);
    const results = await orderedRace(flow, commands[0]!, commands[1]!);
    assert.equal(results[0]!.status, 201, JSON.stringify(results[0]!.body)); error(results[1]!, "RETURN_ALREADY_EXISTS");
    const current = await graph(flow); returnOnly(before, current);
    const row = ordinaryReturn(flow, current, ["REQUEST"]); assert.equal(row.id, results[0]!.body.data.returnId);
    exactNotices(before, current, partyNotices(flow, row.id, "RETURN_REQUESTED"));
    await exactReplays(flow, commands, results);
  });
});
