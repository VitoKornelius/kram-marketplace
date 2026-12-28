import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { after, describe, test } from "node:test";

const testDatabase = process.env.DATABASE_TEST_URL;
if (testDatabase) {
  const parsed = new URL(testDatabase);
  assert.ok(["postgres:", "postgresql:"].includes(parsed.protocol));
  assert.match(decodeURIComponent(parsed.pathname.slice(1)), /(?:^|[_-])test(?:ing)?(?:$|[_-])/i,
    "Refusing idempotency fixture writes outside an explicitly named test database");
}
process.env.DATABASE_URL = testDatabase ?? "postgresql://test:test@127.0.0.1:1/idempotency_test";
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "idempotency-integration-test-only-secret-".repeat(4);
process.env.APP_ORIGIN = "http://localhost:8088";
process.env.COOKIE_SECURE = "false";
process.env.LOG_LEVEL = "silent";

const { db } = await import("../src/db.js");
const { runIdempotentOperation } = await import("../src/common/idempotency.js");
const { ApiError, apiErrorBody, safeBusinessErrorDetails } = await import("../src/errors.js");
type Options = Parameters<typeof runIdempotentOperation>[0];
const actors: string[] = [];

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
async function promptly<T>(promise: Promise<T>, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(message)), 2_000);
    })]);
  } finally { clearTimeout(timer); }
}
async function actor() {
  const id = randomUUID();
  await db.user.create({ data: { id, email: `idempotency-${id}@example.invalid`, passwordHash: "not-a-login-fixture",
    firstName: "Fixture", lastName: "Idempotency" } });
  actors.push(id);
  return id;
}
function options(actorUserId: string, overrides: Partial<Options> = {}): Options {
  return { actorUserId, scope: "test.idempotency", key: randomUUID(), requestId: randomUUID(),
    payload: { expectedVersion: 1, storeId: actorUserId },
    execute: async () => ({ status: 200, body: { data: { ok: true } } }), ...overrides };
}
async function record(input: Options) {
  return db.idempotencyRecord.findUniqueOrThrow({ where: { actorUserId_scope_key: {
    actorUserId: input.actorUserId, scope: input.scope, key: input.key,
  } } });
}
function code(response: Awaited<ReturnType<typeof runIdempotentOperation>>, expected: string) {
  assert.equal(response.status, 409);
  assert.equal((response.body as { error: { code: string } }).error.code, expected);
}
async function stale(input: Options) {
  await db.$executeRaw`
    UPDATE "IdempotencyRecord" SET "processingStartedAt" = clock_timestamp() - interval '61 seconds',
      "lockedUntil" = clock_timestamp() - interval '1 second'
    WHERE "actorUserId" = ${input.actorUserId}::uuid AND "scope" = ${input.scope} AND "key" = ${input.key}`;
}
async function seedStale(input: Options) {
  // The fixture's explicitly written key order is canonical for these two fields.
  const hash = createHash("sha256").update(JSON.stringify(input.payload)).digest("hex");
  const row = await db.idempotencyRecord.create({ data: { actorUserId: input.actorUserId, scope: input.scope,
    key: input.key, requestHash: hash, processingStartedAt: new Date(Date.now() - 61_000),
    lockedUntil: new Date(Date.now() - 1_000), expiresAt: new Date(Date.now() + 86_400_000) } });
  return row;
}

after(async () => {
  if (testDatabase && actors.length) {
    // These actors have no audit/history rows. Never disable or delete append-only histories.
    await db.idempotencyRecord.deleteMany({ where: { actorUserId: { in: actors } } });
    await db.user.deleteMany({ where: { id: { in: actors } } });
  }
  await db.$disconnect();
});

describe("idempotency committed database boundaries", {
  skip: testDatabase ? false : "Set DATABASE_TEST_URL to an isolated migrated test database", concurrency: false,
}, () => {
  test("a concurrent duplicate returns promptly while exactly one business effect commits", async () => {
    const id = await actor(), entered = gate(), release = gate();
    let calls = 0;
    const input = options(id, { execute: async (tx, claim) => {
      calls++;
      await tx.user.update({ where: { id }, data: { displayName: "Committed once" } });
      entered.resolve();
      await release.promise;
      return { status: 201, body: { data: { recordId: claim.recordId, amountMinor: "9007199254740993" } } };
    } });
    const first = runIdempotentOperation(input);
    try {
      await promptly(entered.promise, "First executor did not acquire its transaction");
      const duplicate = await promptly(runIdempotentOperation(input), "Duplicate waited behind the business lock");
      code(duplicate, "IDEMPOTENCY_IN_PROGRESS");
      assert.equal(duplicate.headers?.["Retry-After"], "1");
      assert.equal(calls, 1);
    } finally { release.resolve(); }
    const success = await first;
    assert.equal(success.status, 201);
    assert.equal((await record(input)).status, "SUCCEEDED");
    const replay = await runIdempotentOperation({ ...input, requestId: randomUUID() });
    assert.deepEqual(replay, success);
    assert.equal(calls, 1);
  });

  test("canonical JSON includes nested fields, array order, target and expectedVersion; actor and scope isolate results", async () => {
    const id = await actor();
    let calls = 0;
    const input = options(id, { payload: { target: id, expectedVersion: 1, detail: { z: 2, a: 1 }, list: [1, 2] },
      execute: async () => ({ status: 200, body: { data: { execution: ++calls } } }) });
    const first = await runIdempotentOperation(input);
    const reordered = { list: [1, 2], detail: { a: 1, z: 2 }, expectedVersion: 1, target: id };
    assert.deepEqual(await runIdempotentOperation({ ...input, payload: reordered }), first);
    for (const changed of [
      { ...reordered, expectedVersion: 2 }, { ...reordered, target: randomUUID() },
      { ...reordered, list: [2, 1] }, { ...reordered, detail: { a: 1, z: 3 } },
    ]) code(await runIdempotentOperation({ ...input, payload: changed }), "IDEMPOTENCY_CONFLICT");
    await runIdempotentOperation({ ...input, scope: "test.other-operation" });
    await runIdempotentOperation({ ...input, actorUserId: await actor() });
    assert.equal(calls, 3);
  });

  test("stale takeover rotates ownership once and fences the old token", async () => {
    const id = await actor(), entered = gate(), release = gate();
    let calls = 0;
    const input = options(id, { execute: async tx => {
      calls++;
      await tx.user.update({ where: { id }, data: { displayName: "New owner" } });
      entered.resolve();
      await release.promise;
      return { status: 200, body: { data: { recovered: true } } };
    } });
    const previous = await seedStale(input);
    const winner = runIdempotentOperation(input);
    try {
      await promptly(entered.promise, "Stale takeover did not start");
      const current = await record(input);
      assert.notEqual(current.processingToken, previous.processingToken);
      code(await promptly(runIdempotentOperation(input), "Contender blocked after takeover"), "IDEMPOTENCY_IN_PROGRESS");
      const renewed = await db.$executeRaw`UPDATE "IdempotencyRecord" SET "lockedUntil" = clock_timestamp() + interval '60 seconds'
        WHERE "id" = ${previous.id}::uuid AND "status" = 'PROCESSING' AND "processingToken" = ${previous.processingToken}::uuid`;
      assert.equal(renewed, 0);
    } finally { release.resolve(); }
    await winner;
    assert.equal(calls, 1);
    assert.equal((await record(input)).status, "SUCCEEDED");
  });

  test("an expired lease with a live row lock cannot be stolen or waited on", async () => {
    const id = await actor(), entered = gate(), release = gate();
    let calls = 0;
    const input = options(id, { execute: async () => { calls++; return { status: 200, body: {} }; } });
    const seeded = await seedStale(input);
    const holder = db.$transaction(async tx => {
      await tx.$queryRaw`SELECT "id" FROM "IdempotencyRecord" WHERE "id" = ${seeded.id}::uuid FOR UPDATE`;
      entered.resolve();
      await release.promise;
      await tx.user.update({ where: { id }, data: { displayName: "Original executor committed" } });
      await tx.$executeRaw`UPDATE "IdempotencyRecord" SET "status" = 'SUCCEEDED', "responseStatus" = 200,
        "responseBody" = '{"data":{"original":true}}'::jsonb, "completedAt" = clock_timestamp(),
        "expiresAt" = clock_timestamp() + interval '24 hours' WHERE "id" = ${seeded.id}::uuid`;
    }, { timeout: 10_000 });
    try {
      await promptly(entered.promise, "Original executor did not lock its row");
      code(await promptly(runIdempotentOperation(input), "Stale claimant waited behind a live executor"), "IDEMPOTENCY_IN_PROGRESS");
    } finally { release.resolve(); }
    await holder;
    assert.equal(calls, 0);
    assert.deepEqual((await runIdempotentOperation(input)).body, { data: { original: true } });
  });

  test("terminal business refusals roll back provisional effects and replay the original error body", async () => {
    const id = await actor();
    for (const failureCode of ["STATUS_CONFLICT", "VERSION_CONFLICT", "OWNER_BLOCKED", "CATEGORY_UNAVAILABLE"]) {
      let calls = 0;
      const input = options(id, { execute: async tx => {
        calls++;
        await tx.user.update({ where: { id }, data: { displayName: "Must roll back" } });
        throw new ApiError(409, failureCode, "Перевірена бізнес-відмова.");
      } });
      const response = await runIdempotentOperation(input);
      code(response, failureCode);
      assert.equal((await db.user.findUniqueOrThrow({ where: { id } })).displayName, null);
      const saved = await record(input);
      assert.equal(saved.status, "FAILED");
      assert.equal(saved.errorCode, failureCode);
      assert.deepEqual(await runIdempotentOperation({ ...input, requestId: randomUUID() }), response);
      assert.equal(calls, 1);
    }
  });

  test("unknown and non-allowlisted auth failures roll back and remain recoverable without cached failure", async () => {
    const id = await actor();
    for (const failure of [new Error("Simulated process failure"), new ApiError(403, "FORBIDDEN", "Доступ заборонено.")]) {
      let calls = 0;
      const input = options(id, { execute: async tx => {
        calls++;
        await tx.user.update({ where: { id }, data: { displayName: "Must roll back" } });
        throw failure;
      } });
      await assert.rejects(runIdempotentOperation(input), error => error === failure);
      const unfinished = await record(input);
      assert.equal(unfinished.status, "PROCESSING");
      assert.equal(unfinished.responseBody, null);
      assert.equal((await db.user.findUniqueOrThrow({ where: { id } })).displayName, null);
      code(await runIdempotentOperation(input), "IDEMPOTENCY_IN_PROGRESS");
      assert.equal(calls, 1);
      await stale(input);
      const recovered = await runIdempotentOperation({ ...input, execute: async () => ({ status: 200, body: { data: { recovered: true } } }) });
      assert.equal(recovered.status, 200);
    }
  });

  test("maintenance rolls back effects, preserves the key hash and permits immediate retry without a lease wait", async () => {
    const id = await actor(); let paused = true, calls = 0;
    const input = options(id, { execute: async tx => {
      calls++;
      await tx.user.update({ where: { id }, data: { displayName: "One committed change" } });
      if (paused) throw new ApiError(503, "MAINTENANCE_MODE", "Покупки тимчасово призупинено.");
      return { status: 200, body: { data: { ok: true } } };
    } });
    const rejected = await runIdempotentOperation(input);
    assert.equal(rejected.status, 503); assert.equal(rejected.headers?.["Retry-After"], "5");
    const released = await record(input);
    assert.equal(released.status, "PROCESSING"); assert.equal(released.responseBody, null);
    assert.equal(released.completedAt, null); assert.equal(released.errorCode, null);
    assert.equal((await db.user.findUniqueOrThrow({ where: { id } })).displayName, null);
    code(await runIdempotentOperation({ ...input, payload: { changed: true } }), "IDEMPOTENCY_CONFLICT");
    assert.equal((await runIdempotentOperation(input)).status, 503);
    assert.equal(calls, 2);
    paused = false;
    const result = await runIdempotentOperation(input);
    assert.equal(result.status, 200); assert.equal(calls, 3);
    const completed = await record(input);
    assert.equal(completed.id, released.id); assert.equal(completed.requestHash, released.requestHash);
    assert.notEqual(completed.processingToken, released.processingToken);
    assert.equal((await db.user.findUniqueOrThrow({ where: { id } })).displayName, "One committed change");
    paused = true;
    assert.deepEqual(await runIdempotentOperation(input), result); assert.equal(calls, 3);
  });

  test("unrelated 503 errors retain crash-recovery lease semantics", async () => {
    const id = await actor();
    const failure = new ApiError(503, "DEPENDENCY_UNAVAILABLE", "Unavailable");
    const input = options(id, { execute: async () => { throw failure; } });
    await assert.rejects(runIdempotentOperation(input), error => error === failure);
    code(await runIdempotentOperation(input), "IDEMPOTENCY_IN_PROGRESS");
  });

  test("finalization rejects a changed processing token and rolls back all provisional effects", async () => {
    const id = await actor();
    const input = options(id, { execute: async (tx, claim) => {
      await tx.user.update({ where: { id }, data: { displayName: "Must roll back" } });
      await tx.idempotencyRecord.update({ where: { id: claim.recordId }, data: { processingToken: randomUUID() } });
      return { status: 200, body: { data: { invalidOwnership: true } } };
    } });
    await assert.rejects(runIdempotentOperation(input), /ownership was lost/);
    assert.equal((await db.user.findUniqueOrThrow({ where: { id } })).displayName, null);
    assert.equal((await record(input)).status, "PROCESSING");
  });

  test("retention begins at completion, lost responses replay, and expired keys remain tombstones", async () => {
    const id = await actor();
    let calls = 0;
    const input = options(id, { execute: async () => { calls++; return { status: 200, body: { data: { id, amountMinor: "9999999999999999" } } }; } });
    await seedStale(input);
    await db.$executeRaw`UPDATE "IdempotencyRecord" SET "createdAt" = clock_timestamp() - interval '2 days',
      "expiresAt" = clock_timestamp() - interval '1 day' WHERE "actorUserId" = ${id}::uuid`;
    const first = await runIdempotentOperation(input);
    const completed = await record(input);
    assert.ok(completed.completedAt);
    assert.equal(completed.expiresAt.getTime() - completed.completedAt.getTime(), 86_400_000);
    assert.deepEqual(await runIdempotentOperation({ ...input, requestId: randomUUID() }), first);
    // Put the replay window just before its boundary without a 24-hour wait.
    await db.$executeRaw`UPDATE "IdempotencyRecord" SET "completedAt" = clock_timestamp() - interval '24 hours' + interval '1 minute',
      "expiresAt" = clock_timestamp() + interval '1 minute' WHERE "id" = ${completed.id}::uuid`;
    assert.deepEqual(await runIdempotentOperation(input), first);
    await db.$executeRaw`UPDATE "IdempotencyRecord" SET "completedAt" = clock_timestamp() - interval '24 hours',
      "expiresAt" = clock_timestamp() WHERE "id" = ${completed.id}::uuid`;
    code(await runIdempotentOperation(input), "IDEMPOTENCY_KEY_EXPIRED");
    code(await runIdempotentOperation({ ...input, payload: { expectedVersion: 2, storeId: id } }), "IDEMPOTENCY_CONFLICT");
    code(await runIdempotentOperation(input), "IDEMPOTENCY_KEY_EXPIRED");
    assert.equal(calls, 1);
    assert.equal((await record(input)).status, "SUCCEEDED");
  });

  test("only serialization/deadlock failures retry, with three total attempts and no leaked effects", async () => {
    const id = await actor();
    let calls = 0;
    const input = options(id, { execute: async tx => {
      calls++;
      await tx.$executeRaw`UPDATE "User" SET "firstName" = "firstName" || '!' WHERE "id" = ${id}::uuid`;
      if (calls === 1) await tx.$executeRaw`DO $$ BEGIN RAISE EXCEPTION 'fixture serialization' USING ERRCODE = '40001'; END $$`;
      if (calls === 2) await tx.$executeRaw`DO $$ BEGIN RAISE EXCEPTION 'fixture deadlock' USING ERRCODE = '40P01'; END $$`;
      return { status: 200, body: { data: { committed: true } } };
    } });
    assert.equal((await runIdempotentOperation(input)).status, 200);
    assert.equal(calls, 3);
    assert.equal((await db.user.findUniqueOrThrow({ where: { id } })).firstName, "Fixture!");

    let exhaustedCalls = 0;
    const exhausted = options(id, { execute: async tx => {
      exhaustedCalls++;
      await tx.$executeRaw`UPDATE "User" SET "firstName" = "firstName" || '!' WHERE "id" = ${id}::uuid`;
      await tx.$executeRaw`DO $$ BEGIN RAISE EXCEPTION 'fixture serialization' USING ERRCODE = '40001'; END $$`;
      return { status: 200, body: {} };
    } });
    await assert.rejects(runIdempotentOperation(exhausted));
    assert.equal(exhaustedCalls, 3);
    assert.equal((await record(exhausted)).status, "PROCESSING");
    assert.equal((await db.user.findUniqueOrThrow({ where: { id } })).firstName, "Fixture!");

    let unrelatedCalls = 0;
    const unrelated = options(id, { execute: async tx => {
      unrelatedCalls++;
      await tx.$executeRaw`DO $$ BEGIN RAISE EXCEPTION 'fixture unrelated constraint' USING ERRCODE = '23514'; END $$`;
      return { status: 200, body: {} };
    } });
    await assert.rejects(runIdempotentOperation(unrelated));
    assert.equal(unrelatedCalls, 1);
  });

  test("explicit expiry rejection commits its business effect and cached failure together, exactly once", async () => {
    const id = await actor(); let calls = 0;
    const input = options(id, { execute: async tx => {
      calls++;
      await tx.user.update({ where: { id }, data: { displayName: "expiry marker" } });
      return { kind: "committed-rejection", error: new ApiError(409, "CHECKOUT_EXPIRED", "Строк оплати завершився.") };
    } });
    const first = await runIdempotentOperation(input);
    code(first, "CHECKOUT_EXPIRED");
    assert.equal((await db.user.findUniqueOrThrow({ where: { id } })).displayName, "expiry marker");
    const saved = await record(input);
    assert.equal(saved.status, "FAILED"); assert.equal(saved.errorCode, "CHECKOUT_EXPIRED");
    assert.deepEqual(saved.responseBody, first.body);
    assert.deepEqual(await runIdempotentOperation({ ...input, requestId: randomUUID() }), first);
    assert.equal(calls, 1);
  });

  test("price rejection rolls back business writes while preserving safe details on live and cached responses", async () => {
    const id = await actor(); let calls = 0;
    const details = { priceChanges: [{ sourceCartItemId: randomUUID(), oldRegularUnitPriceMinor: "9007199254740993",
      newRegularUnitPriceMinor: "9007199254740994", oldUnitPriceMinor: "9007199254740993", newUnitPriceMinor: "9007199254740994" }] };
    const error = new ApiError(409, "PRICE_CHANGED", "Ціна змінилася.", details);
    const input = options(id, { execute: async tx => {
      calls++; await tx.user.update({ where: { id }, data: { displayName: "must roll back" } }); throw error;
    } });
    const first = await runIdempotentOperation(input);
    code(first, "PRICE_CHANGED"); assert.deepEqual(first.body, apiErrorBody(input.requestId, error));
    assert.equal((await db.user.findUniqueOrThrow({ where: { id } })).displayName, null);
    assert.deepEqual((await record(input)).responseBody, first.body);
    details.priceChanges[0]!.newUnitPriceMinor = "1";
    assert.deepEqual(await runIdempotentOperation({ ...input, requestId: randomUUID() }), first);
    assert.equal(calls, 1);
  });

  test("committed rejection is unavailable to other errors or statuses and never commits partial writes", async () => {
    const id = await actor();
    for (const error of [new ApiError(409, "PRICE_CHANGED", "Changed"), new ApiError(400, "CHECKOUT_EXPIRED", "Invalid")]) {
      const input = options(id, { execute: async tx => {
        await tx.user.update({ where: { id }, data: { displayName: "must roll back" } });
        return { kind: "committed-rejection", error };
      } });
      await assert.rejects(runIdempotentOperation(input), /Unsupported committed business rejection/);
      assert.equal((await db.user.findUniqueOrThrow({ where: { id } })).displayName, null);
      assert.equal((await record(input)).status, "PROCESSING");
    }
  });

  test("safe business details refuse unexpected fields, identities, oversized amounts and unbounded arrays", () => {
    const valid = { priceChanges: [{ sourceCartItemId: randomUUID(), oldRegularUnitPriceMinor: "10", newRegularUnitPriceMinor: "20", oldUnitPriceMinor: "10", newUnitPriceMinor: "20" }] };
    assert.deepEqual(safeBusinessErrorDetails("PRICE_CHANGED", valid), valid);
    assert.equal(safeBusinessErrorDetails("UNEXPECTED_ERROR", valid), undefined);
    assert.equal(safeBusinessErrorDetails("toString", valid), undefined);
    assert.equal(safeBusinessErrorDetails("PRICE_CHANGED", { ...valid, privateMetadata: "secret" }), undefined);
    for (const change of [
      { ...valid.priceChanges[0], orderItemId: randomUUID() },
      { ...valid.priceChanges[0], newUnitPriceMinor: "9223372036854775808" },
      { ...valid.priceChanges[0], sourceCartItemId: "foreign text" },
      { ...valid.priceChanges[0], newUnitPriceMinor: "-1" },
      { ...valid.priceChanges[0], newUnitPriceMinor: "not-a-number" },
      { ...valid.priceChanges[0], newUnitPriceMinor: "9".repeat(1000) },
    ]) assert.equal(safeBusinessErrorDetails("PRICE_CHANGED", { priceChanges: [change] }), undefined);
    assert.equal(safeBusinessErrorDetails("PRICE_CHANGED", { priceChanges: Array(201).fill(valid.priceChanges[0]) }), undefined);
  });

  test("report duplicate rejection retains only the own report ID through replay and rolls back writes", async () => {
    const id = await actor(), reportId = randomUUID();
    const input = options(id, { scope: "test.reports.duplicate", execute: async tx => {
      await tx.user.update({ where: { id }, data: { displayName: "must roll back" } });
      throw new ApiError(409, "REPORT_ALREADY_OPEN", "Скарга вже відкрита.", { reportId });
    } });
    const first = await runIdempotentOperation(input);
    assert.equal(first.status, 409);
    assert.deepEqual((first.body as { error: { details: unknown } }).error.details, { reportId });
    const replay = await runIdempotentOperation({ ...input, execute: async () => { throw new Error("Replay must not execute"); } });
    assert.deepEqual(replay.body, first.body);
    assert.equal((await db.user.findUniqueOrThrow({ where: { id } })).displayName, null);
    assert.deepEqual(safeBusinessErrorDetails("REPORT_ALREADY_OPEN", { reportId }), { reportId });
    for (const value of [{ reportId, privateMetadata: "secret" }, { reportId: "invalid" }, { reportId, userId: id }, { checkoutId: reportId }])
      assert.equal(safeBusinessErrorDetails("REPORT_ALREADY_OPEN", value), undefined);
    assert.equal(safeBusinessErrorDetails("UNEXPECTED_ERROR", { reportId }), undefined);
  });

  test("malformed keys and non-JSON payloads are rejected before creating a claim", async () => {
    const id = await actor();
    for (const key of ["", "  ", "x".repeat(129)]) {
      await assert.rejects(runIdempotentOperation(options(id, { key })), error => error instanceof ApiError && error.code === "VALIDATION_ERROR");
    }
    for (const payload of [undefined, { amount: 1n }, { value: Infinity }, { value: undefined }]) {
      await assert.rejects(runIdempotentOperation(options(id, { payload })), error => error instanceof ApiError && error.code === "VALIDATION_ERROR");
    }
    assert.equal(await db.idempotencyRecord.count({ where: { actorUserId: id } }), 0);
  });
});
