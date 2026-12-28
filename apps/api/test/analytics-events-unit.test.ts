import assert from "node:assert/strict";
import test from "node:test";
import { createHmac } from "node:crypto";
import type { Prisma } from "../src/generated/prisma/client.js";
import { viewDeduplicationKey, viewInput } from "../src/analytics-events/validation.js";
import { analyticsCookieLifetimeMs, issueGuestSession, readGuestSession } from "../src/analytics-events/session.js";
import { BoundedRateLimit } from "../src/analytics-events/rate-limit.js";
import { writeCartAdd, writeCheckoutStarted } from "../src/analytics-events/writers.js";

const productId = "10000000-0000-4000-8000-000000000001", variantId = "10000000-0000-4000-8000-000000000002";
const storeId = "10000000-0000-4000-8000-000000000003", actorId = "10000000-0000-4000-8000-000000000004";
const sessionId = "10000000-0000-4000-8000-000000000005", operationId = "10000000-0000-4000-8000-000000000006";
const secret = "test-only".repeat(10), now = Date.parse("2026-10-26T12:29:59.999Z");

test("view validation rejects authority, metadata, wrong target combinations and commerce events", () => {
  const product = { eventType: "PRODUCT_VIEW", productId };
  assert.deepEqual(viewInput.parse(product), product);
  assert.deepEqual(viewInput.parse({ ...product, variantId }), { ...product, variantId });
  for (const field of ["sessionId", "userId", "occurredAt", "source", "metadata", "deduplicationKey", "storeId", "referrerPath", "pagePath"])
    assert.throws(() => viewInput.parse({ ...product, [field]: "forged" }));
  for (const value of [{ eventType: "STORE_VIEW", storeId, productId }, { eventType: "STORE_VIEW", storeId, variantId },
    { ...product, variantId: null }, { ...product, productId: "bad" }, { eventType: "ADD_TO_CART", productId },
    { eventType: "CHECKOUT_STARTED", storeId }, {}]) assert.throws(() => viewInput.parse(value));
});

test("dedup keeps variants together, separates identities/types, and rolls exactly at the UTC 30-minute edge", () => {
  const product = { eventType: "PRODUCT_VIEW" as const, productId };
  const key = viewDeduplicationKey(product, sessionId, new Date(now));
  assert.equal(key, viewDeduplicationKey({ ...product, variantId }, sessionId, new Date(now - 5000)));
  assert.notEqual(key, viewDeduplicationKey(product, actorId, new Date(now)));
  assert.notEqual(key, viewDeduplicationKey({ eventType: "STORE_VIEW", storeId: productId }, sessionId, new Date(now)));
  assert.notEqual(key, viewDeduplicationKey(product, sessionId, new Date(now + 1)));
  const mixed = "abcdefab-abcd-4abc-8abc-abcdefabcdef";
  assert.equal(viewInput.parse({ ...product, productId: mixed.toUpperCase() }).eventType, "PRODUCT_VIEW");
  assert.deepEqual(viewInput.parse({ ...product, productId: mixed.toUpperCase() }), { ...product, productId: mixed });
});

test("guest cookie is server issued, expires exactly, and rejects tampering, foreign purpose, wrong secret and JWTs", () => {
  const issued = issueGuestSession(secret, now);
  assert.equal(readGuestSession(issued.cookie, secret, now), issued.sessionId);
  assert.equal(readGuestSession(issued.cookie, secret, now + analyticsCookieLifetimeMs - 1), issued.sessionId);
  assert.equal(readGuestSession(issued.cookie, secret, now + analyticsCookieLifetimeMs), null);
  assert.equal(readGuestSession(issued.cookie, "other-secret", now), null);
  assert.equal(readGuestSession(issued.cookie, secret, now - 1), null);
  const parts = issued.cookie.split("."), payload = `${parts[0]}.${parts[1]}`;
  const wrongPurpose = createHmac("sha256", secret).update(payload).digest("base64url");
  for (const invalid of [undefined, {}, "", "a.b.c", `${payload}.${wrongPurpose}`, `${issued.cookie}x`,
    issued.cookie.replace(issued.sessionId, productId), "x".repeat(1000)]) assert.equal(readGuestSession(invalid, secret, now), null);
  assert.notEqual(issueGuestSession(secret, now).sessionId, issued.sessionId);
});

test("rate windows limit exact request counts, isolate keys and retain limits under bounded-map pressure", () => {
  const limiter = new BoundedRateLimit(2, 60_000, 2);
  assert.equal(limiter.take("a", now), 0);
  assert.equal(limiter.take("a", now), 0);
  assert.equal(limiter.take("a", now + 1), 60);
  assert.equal(limiter.take("b", now + 10), 0);
  assert.equal(limiter.take("c", now + 20), 60);
  assert.equal(limiter.size, 2);
  assert.equal(limiter.take("a", now + 59_999), 1);
  assert.equal(limiter.take("c", now + 60_000), 0);
  assert.equal(limiter.size, 2);
  assert.equal(limiter.take("a", now + 60_001), 1);
  assert.equal(limiter.take("a", now + 60_010), 0);
  assert.equal(limiter.size, 2);
});

test("commerce writers retain request increment and server operation identity, and propagate write failure", async () => {
  const calls: { sql: string; values: unknown[] }[] = [];
  const tx = { $executeRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
    calls.push({ sql: strings.join("?"), values }); return 1;
  } } as unknown as Prisma.TransactionClient;
  await writeCartAdd(tx, { actorId, sessionId }, { operationId, storeId, productId, variantId: null, cartItemId: variantId, quantity: 3 });
  assert.ok(calls[0]!.values.includes(`ADD_TO_CART:${operationId}`));
  assert.ok(calls[0]!.values.includes(sessionId));
  assert.deepEqual(JSON.parse(calls[0]!.values.at(-1) as string), { operationId, cartItemId: variantId, quantity: 3 });
  await writeCheckoutStarted(tx, { actorId, sessionId }, { operationId, storeId, checkoutOrderId: productId });
  await writeCheckoutStarted(tx, { actorId, sessionId }, { operationId, storeId: variantId, checkoutOrderId: productId });
  assert.ok(calls[1]!.values.includes(`CHECKOUT_STARTED:${operationId}:${storeId}`));
  assert.ok(calls[2]!.values.includes(`CHECKOUT_STARTED:${operationId}:${variantId}`));
  assert.deepEqual(JSON.parse(calls[1]!.values.at(-1) as string), { operationId, checkoutOrderId: productId });
  for (const call of calls) assert.match(call.sql, /ON CONFLICT \("deduplicationKey"\) DO NOTHING/);
  const broken = { $executeRaw: async () => { throw new Error("write failed"); } } as unknown as Prisma.TransactionClient;
  await assert.rejects(writeCartAdd(broken, { actorId, sessionId }, { operationId, storeId, productId, variantId: null, cartItemId: variantId, quantity: 3 }), /write failed/);
  await assert.rejects(writeCheckoutStarted(broken, { actorId, sessionId }, { operationId, storeId, checkoutOrderId: productId }), /write failed/);
});
