import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, describe, test } from "node:test";
import request from "supertest";
import type { AdminDashboardDTO, AdminFinanceDTO, AdminOrderIndexDTO, AdminPaymentDetailDTO } from "@marketplace/shared";
import type { Prisma } from "../src/generated/prisma/client.js";
import { poolForTests } from "./helpers/db-fixtures.js";
import { seedFulfillment } from "./helpers/fulfillment-fixtures.js";
import { deactivateFixtureCategories } from "./helpers/fixture-cleanup.js";

const testDatabase = process.env.DATABASE_TEST_URL;
if (testDatabase) assert.match(new URL(testDatabase).pathname, /(?:^|[_/-])test(?:ing)?(?:$|[_-])/i);
process.env.DATABASE_URL = testDatabase ?? "postgresql://test:test@127.0.0.1:1/admin_operations_test";
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "admin-operations-fixture-only-secret-".repeat(4);
process.env.APP_ORIGIN = "http://localhost:8088";
process.env.LOG_LEVEL = "silent";
const { createApp } = await import("../src/app.js");
const { db } = await import("../src/db.js");
const { signAccess } = await import("../src/auth/crypto.js");
const { paymentsInput, orderIndexInput } = await import("../src/admin-operations/validation.js");
const { readFinance, safeCount } = await import("../src/admin-operations/finance.js");
const { getAdminFinance } = await import("../src/admin-operations/reads.js");
const app = createApp({ credentialLimit: 1000, mailer: async () => {} }), pool = poolForTests();
const actors = new Set<string>(), categories = new Set<string>();
type Actor = { id: string; sessionId: string; bearer: string };
async function actor(id?: string, role: "USER" | "ADMIN" = "USER"): Promise<Actor> {
  if (!id) id = (await db.user.create({ data: { email: `operations-${randomUUID()}@example.invalid`, role,
    firstName: "Operations", lastName: "Fixture", passwordHash: "private-fixture-password" } })).id;
  actors.add(id);
  const session = await db.authSession.create({ data: { userId: id, refreshTokenHash: randomUUID() + randomUUID(),
    expiresAt: new Date(Date.now() + 3_600_000) } });
  return { id, sessionId: session.id, bearer: `Bearer ${await signAccess(id, session.id)}` };
}
async function fixture(options: Parameters<typeof seedFulfillment>[1] = {}) {
  const value = await seedFulfillment(pool!, { stage: "PAID", ...options });
  for (const order of value.orders) { categories.add(order.categoryId); actors.add(order.userId); }
  return { ...value, buyer: await actor(value.buyerId) };
}
function get(path: string, as: Actor) { return request(app).get(`/api/v1${path}`).set("Authorization", as.bearer); }
function post(path: string, as: Actor, body: object) {
  return request(app).post(`/api/v1${path}`).set("Authorization", as.bearer).set("Origin", process.env.APP_ORIGIN!)
    .set("Idempotency-Key", randomUUID()).send(body);
}
async function finance(as: Actor): Promise<AdminFinanceDTO> { return (await get("/admin/finance", as).expect(200)).body.data; }
function delta(after: string, before: string) { return BigInt(after) - BigInt(before); }
function privateKeys(value: unknown): string[] {
  if (value === null || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([key, nested]) => [key, ...privateKeys(nested)]);
}
const forbidden = ["passwordHash", "refreshTokenHash", "idempotencyKey", "providerPaymentId", "failureMessage", "failureCode",
  "email", "phone", "recipientEmail", "recipientPhone", "addressLine", "deliverySnapshot", "actorUserId", "metadata"];

describe("admin operations strict query and amount boundaries", () => {
  test("exact paging and identifiers reject coercion, duplicates and unknown filters", () => {
    assert.deepEqual(paymentsInput.parse({}), { page: 1, pageSize: 20 });
    assert.equal(paymentsInput.parse({ publicNumber: "9223372036854775807" }).publicNumber, "9223372036854775807");
    for (const value of ["0", "01", "-1", "+1", "1.1", "1e2", "0x20", " 1", "1 ", ["1", "2"], 1]) {
      assert.equal(paymentsInput.safeParse({ page: value }).success, false);
      assert.equal(orderIndexInput.safeParse({ page: value }).success, false);
    }
    for (const query of [{ page: "100001" }, { pageSize: "101" }, { publicNumber: "9223372036854775808" },
      { publicNumber: " 2" }, { publicNumber: "1e2" }, { publicNumber: "bad" }, { status: "DISPUTED" }, { buyerId: randomUUID() }]) assert.equal(paymentsInput.safeParse(query).success, false);
    assert.equal(orderIndexInput.safeParse({ publicNumber: "9007199254740993-1", blockedSeller: "true", status: "SHIPPED" }).success, true);
    for (const query of [{ status: "PENDING_PAYMENT" }, { blockedSeller: "true", status: "COMPLETED" },
      { blockedSeller: "TRUE" }, { blockedSeller: true }, { publicNumber: " 123-1" }, { publicNumber: "1e2-1" },
      { storeId: "bad" }, { search: "unknown" }]) assert.equal(orderIndexInput.safeParse(query).success, false);
    assert.equal(safeCount("9007199254740991"), Number.MAX_SAFE_INTEGER);
    assert.throws(() => safeCount(9007199254740992n), { code: "FINANCE_DATA_INCONSISTENT" });
  });
  test("empty finance is zero and inconsistent lineage fails closed", async () => {
    let step = 0;
    const tx = { $queryRaw: async () => ++step === 1 ? [{ invalid: false }] : step === 2 ? [{ count: 0n, gross: "0" }] : [] } as unknown as Prisma.TransactionClient;
    const result = await readFinance(tx, new Date("2026-10-24T12:00:00.000Z"));
    assert.equal(result.grossPaidMinor, "0"); assert.equal(result.netPaidMinor, "0"); assert.equal(result.earnedPlatformFeeMinor, "0");
    assert.equal(result.successfulPaymentCount, 0); assert.equal(result.allocationCount, 0);
    assert.deepEqual(Object.values(result.byStatus).map(bucket => bucket.count), [0, 0, 0, 0, 0]);
    const bad = { $queryRaw: async () => [{ invalid: true }] } as unknown as Prisma.TransactionClient;
    await assert.rejects(readFinance(bad, new Date()), { status: 503, code: "FINANCE_DATA_INCONSISTENT" });
  });
});

describe("admin read-only finance, dashboard and paid index HTTP", { skip: !testDatabase, concurrency: false }, () => {
  test("current identity, session, strict inputs and no-store are required for every new route", async () => {
    const admin = await actor(undefined, "ADMIN"), user = await actor(), pending = await fixture({ paid: false });
    const paths = ["/admin/finance", "/admin/finance/payments", `/admin/finance/payments/${pending.paymentId}`, "/admin/dashboard", "/admin/order-index"];
    for (const path of paths) {
      const anonymous = await request(app).get(`/api/v1${path}`).expect(401); assert.equal(anonymous.headers["cache-control"], "no-store");
      await get(path, user).expect(403);
      const success = await get(path, admin).expect(200); assert.equal(success.headers["cache-control"], "no-store");
      await get(path, admin).send({ injected: true }).expect(400);
    }
    for (const query of ["page=1&page=2", "page=1e2", "page=100001", "pageSize=101", "status=unknown", "publicNumber=1e2", "publicNumber=bad", "unknown=1"])
      await get(`/admin/finance/payments?${query}`, admin).expect(400);
    for (const query of ["page=1&page=2", "blockedSeller=true&blockedSeller=false", "status=EXPIRED", "publicNumber=%201-1", "storeId=not-uuid"])
      await get(`/admin/order-index?${query}`, admin).expect(400);
    await get("/admin/finance?from=2026-01-01", admin).expect(400);
    await get("/admin/dashboard?status=OPEN", admin).expect(400);
    await get(`/admin/finance/payments/${pending.paymentId}?status=PENDING`, admin).expect(400);
    await get("/admin/finance/payments/not-uuid", admin).expect(400);
    await get(`/admin/finance/payments/${randomUUID()}`, admin).expect(404);
    await db.user.update({ where: { id: admin.id }, data: { status: "BLOCKED", blockedAt: new Date(), blockedReason: "Read guard fixture" } });
    for (const path of paths) await get(path, admin).expect(403);
    await assert.rejects(getAdminFinance({ actorId: admin.id, sessionId: admin.sessionId }), { code: "ACCOUNT_BLOCKED" });
    await db.user.update({ where: { id: admin.id }, data: { status: "ACTIVE", blockedAt: null, blockedReason: null, role: "USER" } });
    await assert.rejects(getAdminFinance({ actorId: admin.id, sessionId: admin.sessionId }), { code: "FORBIDDEN" });
    await db.user.update({ where: { id: admin.id }, data: { role: "ADMIN" } });
    await db.authSession.update({ where: { id: admin.sessionId }, data: { revokedAt: new Date() } });
    await get("/admin/finance", admin).expect(401);
    await assert.rejects(getAdminFinance({ actorId: admin.id, sessionId: admin.sessionId }), { code: "SESSION_EXPIRED" });
  });
  test("multi-store, zero and aggregates beyond Int64 count each paid Payment once", async () => {
    const admin = await actor(undefined, "ADMIN"), before = await finance(admin);
    const multi = await fixture({ stores: 2 }), zero = await fixture({ amount: 0n });
    const huge = 9_000_000_000_000_000_000n;
    await fixture({ amount: huge }); await fixture({ amount: huge });
    const result = await finance(admin);
    assert.equal(delta(result.grossPaidMinor, before.grossPaidMinor), huge * 2n + multi.total);
    assert.equal(delta(result.allocatedGrossMinor, before.allocatedGrossMinor), huge * 2n + multi.total);
    assert.equal(result.successfulPaymentCount - before.successfulPaymentCount, 4);
    assert.equal(result.allocationCount - before.allocationCount, 5);
    assert.equal(result.byStatus.HELD.count - before.byStatus.HELD.count, 5);
    assert.equal(delta(result.earnedPlatformFeeMinor, before.earnedPlatformFeeMinor), 0n);
    assert.equal(delta(result.netPaidMinor, before.netPaidMinor), huge * 2n + multi.total);
    const detail = (await get(`/admin/finance/payments/${zero.paymentId}`, admin).expect(200)).body.data as AdminPaymentDetailDTO;
    assert.equal(detail.totalAmountMinor, "0"); assert.equal(detail.allocations[0]!.grossAmountMinor, "0");
    assert.equal(detail.allocations[0]!.platformFeeMinor, "0"); assert.equal(detail.provider, "DEMO");
  });
  test("partial/full refunds, disputed snapshots and earned fees stay distinct, including zero refunds", async () => {
    const admin = await actor(undefined, "ADMIN"), before = await finance(admin), f = await fixture({ stores: 2, amount: 0n });
    await post(`/orders/${f.orders[0]!.orderId}/cancel`, f.buyer, { expectedVersion: 0, reason: "BUYER_CHANGED_MIND" }).expect(200);
    const partial = (await get(`/admin/finance/payments/${f.paymentId}`, admin).expect(200)).body.data as AdminPaymentDetailDTO;
    assert.equal(partial.status, "PARTIALLY_REFUNDED");
    const partiallyRefunded = await finance(admin);
    assert.equal(partiallyRefunded.byStatus.REFUNDED.count - before.byStatus.REFUNDED.count, 1);
    assert.equal(delta(partiallyRefunded.refundedMinor, before.refundedMinor), 0n);
    assert.equal(delta(partiallyRefunded.netPaidMinor, before.netPaidMinor), 30n);
    await post(`/orders/${f.orders[1]!.orderId}/cancel`, f.buyer, { expectedVersion: 0, reason: "BUYER_CHANGED_MIND" }).expect(200);
    assert.equal((await get(`/admin/finance/payments/${f.paymentId}`, admin).expect(200)).body.data.status, "REFUNDED");
    const refunded = await finance(admin);
    assert.equal(delta(refunded.refundedMinor, before.refundedMinor), 30n);
    assert.equal(delta(refunded.netPaidMinor, before.netPaidMinor), 0n);
    assert.equal(delta(refunded.earnedPlatformFeeMinor, before.earnedPlatformFeeMinor), 0n);
    const disputed = await fixture({ stage: "SHIPPED", amount: 101n });
    await post(`/orders/${disputed.orders[0]!.orderId}/disputes`, disputed.buyer,
      { expectedVersion: 3, reason: "NOT_RECEIVED", description: "Operational dispute fixture" }).expect(201);
    const held = await finance(admin);
    assert.equal(delta(held.byStatus.DISPUTED.grossMinor, refunded.byStatus.DISPUTED.grossMinor), 101n);
    assert.equal(delta(held.byStatus.DISPUTED.feeSnapshotMinor, refunded.byStatus.DISPUTED.feeSnapshotMinor), 5n);
    assert.equal(delta(held.earnedPlatformFeeMinor, refunded.earnedPlatformFeeMinor), 0n);
    const completed = await fixture({ stage: "SHIPPED", amount: 101n });
    await post(`/orders/${completed.orders[0]!.orderId}/confirm-receipt`, completed.buyer, { expectedVersion: 3, acknowledged: true }).expect(200);
    const earned = await finance(admin);
    assert.equal(delta(earned.earnedPlatformFeeMinor, held.earnedPlatformFeeMinor), 5n);
    assert.equal(delta(earned.releasedSellerMinor, held.releasedSellerMinor), 96n);
  });
  test("payment DTOs exclude auth, gateway secrets, raw errors and delivery; unpaid allocations are empty", async () => {
    const admin = await actor(undefined, "ADMIN"), pending = await fixture({ paid: false });
    await db.payment.update({ where: { id: pending.paymentId }, data: { providerPaymentId: `secret-${randomUUID()}`,
      failureMessage: "private provider diagnostic", failureCode: "INTERNAL_PROVIDER_DETAIL" } });
    const detail = (await get(`/admin/finance/payments/${pending.paymentId}`, admin).expect(200)).body.data as AdminPaymentDetailDTO;
    assert.deepEqual(detail.allocations, []); assert.equal(detail.status, "PENDING");
    const list = (await get(`/admin/finance/payments?publicNumber=${detail.publicNumber}&status=PENDING&pageSize=1`, admin).expect(200)).body.data;
    assert.equal(list.total, 1); assert.equal(list.items[0].id, pending.paymentId); assert.equal(list.pageSize, 1);
    for (const key of forbidden) { assert.equal(privateKeys(detail).includes(key), false, key); assert.equal(privateKeys(list).includes(key), false, key); }
    assert.equal((await get(`/admin/finance/payments?publicNumber=${detail.publicNumber}&page=2&pageSize=1`, admin).expect(200)).body.data.items.length, 0);
    await request(app).post(`/api/v1/admin/finance/payments/${pending.paymentId}`).set("Authorization", admin.bearer).send({ status: "PAID" }).expect(404);
  });
  test("paid index filters blocked nonterminal obligations and leaves exact lookup compatible", async () => {
    const admin = await actor(undefined, "ADMIN"), f = await fixture({ stores: 2 }), unpaid = await fixture({ paid: false });
    await db.user.update({ where: { id: f.orders[0]!.userId }, data: { status: "BLOCKED", blockedAt: new Date(), blockedReason: "Blocked seller fixture" } });
    await db.store.update({ where: { id: f.orders[1]!.storeId }, data: { status: "BLOCKED" } });
    const list = (await get(`/admin/order-index?buyerId=${f.buyerId}&blockedSeller=true&pageSize=1`, admin).expect(200)).body.data as AdminOrderIndexDTO;
    assert.equal(list.total, 2); assert.equal(list.items.length, 1); assert.equal(list.items[0]!.blockedSellerObligation, true);
    assert.equal(list.items[0]!.lineCount, 1);
    const keys = privateKeys(list); for (const key of [...forbidden, "itemsSnapshot", "trackingNumber", "productName"]) assert.equal(keys.includes(key), false, key);
    const second = (await get(`/admin/order-index?buyerId=${f.buyerId}&blockedSeller=true&pageSize=1&page=2`, admin).expect(200)).body.data as AdminOrderIndexDTO;
    assert.notEqual(second.items[0]!.id, list.items[0]!.id);
    assert.equal((await get(`/admin/order-index?buyerId=${unpaid.buyerId}`, admin).expect(200)).body.data.total, 0);
    const exact = (await get(`/admin/order-index?storeId=${f.orders[0]!.storeId}&status=PAID`, admin).expect(200)).body.data as AdminOrderIndexDTO;
    assert.equal(exact.total, 1); assert.equal(exact.items[0]!.id, f.orders[0]!.orderId);
    const original = (await get(`/admin/orders?publicNumber=${exact.items[0]!.publicNumber}`, admin).expect(200)).body.data;
    assert.ok(original); await get("/admin/orders", admin).expect(400);
    await post(`/orders/${f.orders[0]!.orderId}/cancel`, f.buyer, { expectedVersion: 0, reason: "BUYER_CHANGED_MIND" }).expect(200);
    assert.equal((await get(`/admin/order-index?buyerId=${f.buyerId}&blockedSeller=true`, admin).expect(200)).body.data.total, 1);
    const terminal = (await get(`/admin/order-index?buyerId=${f.buyerId}&blockedSeller=false&status=CANCELLED`, admin).expect(200)).body.data as AdminOrderIndexDTO;
    assert.equal(terminal.total, 1); assert.equal(terminal.items[0]!.blockedSellerObligation, false);
  });
  test("dashboard shares asOf with finance and cards resolve to matching real filters", async () => {
    const admin = await actor(undefined, "ADMIN");
    const dashboard = (await get("/admin/dashboard", admin).expect(200)).body.data as AdminDashboardDTO;
    assert.equal(dashboard.asOf, dashboard.finance.asOf);
    for (const action of dashboard.actions) {
      const api = action.key === "BLOCKED_SELLER_OBLIGATIONS" ? "/admin/order-index?blockedSeller=true" : action.href;
      const response = await get(api, admin).expect(200);
      // Store list has the established {stores,pagination} envelope; other queues use total.
      const body = response.body.data;
      const total = body.total ?? body.pagination?.totalItems ?? body.pagination?.total ?? response.body.pagination?.totalItems;
      assert.equal(total, action.count, action.key);
    }
    assert.equal(dashboard.actions.some(action => action.href.includes("reviews") && action.href.includes("PUBLISHED")), false);
  });
  test("a corrupt paid status/allocation relationship is refused and the fixture rolls back", async () => {
    const f = await fixture(), marker = new Error("rollback deliberately inconsistent fixture");
    await assert.rejects(db.$transaction(async tx => {
      await tx.storeOrder.update({ where: { id: f.orders[0]!.orderId }, data: { status: "DISPUTED", disputedAt: new Date() } });
      await assert.rejects(readFinance(tx, new Date()), { status: 503, code: "FINANCE_DATA_INCONSISTENT" });
      throw marker;
    }), error => error === marker);
    assert.equal((await db.storeOrder.findUniqueOrThrow({ where: { id: f.orders[0]!.orderId } })).status, "PAID");
  });
});

after(async () => {
  try {
    if (testDatabase) {
      await deactivateFixtureCategories(db, [...categories]);
      await db.authSession.updateMany({ where: { userId: { in: [...actors] } }, data: { revokedAt: new Date() } });
      await db.user.updateMany({ where: { id: { in: [...actors] } }, data: { status: "BLOCKED", blockedAt: new Date(), blockedReason: "Completed operations fixture" } });
    }
  } finally { await pool?.end(); await db.$disconnect(); }
});
