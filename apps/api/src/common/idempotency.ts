import { createHash, randomInt, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { Prisma, type IdempotencyRecord } from "../generated/prisma/client.js";
import { db } from "../db.js";
import { ApiError, apiErrorBody } from "../errors.js";

type HttpResult = { status: number; body: unknown; headers?: Record<string, string> };
export type CommittedBusinessRejection = { kind: "committed-rejection"; error: ApiError };
type BusinessResult = { status: number; body: unknown } | CommittedBusinessRejection;
type Options = {
  actorUserId: string;
  scope: string;
  key: string;
  payload: unknown;
  requestId: string;
  execute: (tx: Prisma.TransactionClient, claim: { recordId: string }) => Promise<BusinessResult>;
};
type Identity = Pick<Options, "actorUserId" | "scope" | "key">;
type RecordWithClock = IdempotencyRecord & { dbNow: Date };
type Claim = { recordId: string; token: string };
type Acquisition = { claim: Claim } | { response: HttpResult };
class IdempotencyBusy extends Error {}

const terminalBusinessCodes = new Set([
  "REPORT_ALREADY_OPEN", "SLUG_ALREADY_EXISTS",
  "REVIEW_NOT_ELIGIBLE", "REVIEW_ALREADY_EXISTS", "REVIEW_REPLY_ALREADY_EXISTS",
  "STATUS_CONFLICT", "VERSION_CONFLICT", "OWNER_BLOCKED", "CATEGORY_UNAVAILABLE",
  "INSUFFICIENT_STOCK", "PRICE_CHANGED",
  "CATEGORY_CYCLE", "CATEGORY_DEPTH_EXCEEDED", "CATEGORY_HAS_SCHEMA", "CATEGORY_PARENT_INACTIVE",
  "CATEGORY_SLUG_EXISTS", "CATEGORY_IN_USE", "ATTRIBUTE_IN_USE", "ATTRIBUTE_TYPE_LOCKED",
  "ATTRIBUTE_OPTIONS_EXIST", "ATTRIBUTE_SLUG_EXISTS", "ATTRIBUTE_NOT_SELECTABLE", "ATTRIBUTE_INACTIVE",
  "OPTION_IN_USE", "OPTION_VALUE_EXISTS", "SCHEMA_REQUIRES_MIGRATION", "VARIANT_ATTRIBUTE_IN_USE",
  "CATEGORY_NOT_LEAF", "CATEGORY_INACTIVE",
  "PRODUCT_SLUG_EXISTS", "SKU_ALREADY_EXISTS", "PRODUCT_INCOMPLETE", "PRODUCT_CATEGORY_MIGRATION_REQUIRED",
  "PRODUCT_VARIANTS_UNSUPPORTED", "IMAGE_LIMIT_REACHED", "IMAGE_ALREADY_ATTACHED", "IMAGE_REQUIRED",
  "IMAGE_ORDER_INVALID", "STOCK_LIMIT_EXCEEDED", "UPLOAD_LIMIT_REACHED",
  "PRODUCT_MODE_CHANGE_NOT_ALLOWED", "VARIANT_COMBINATION_EXISTS", "VARIANT_CONFIGURATION_LOCKED",
  "VARIANT_LIMIT_REACHED", "VARIANT_PRICE_CONFLICT", "VARIANT_OPTIONS_INCOMPLETE", "ATTRIBUTE_VALUE_OVERLAP",
  "COLLECTION_SLUG_EXISTS", "DRAFT_EXISTS", "DESIGN_INCOMPLETE", "DESIGN_REFERENCES_INVALID",
  "CART_ITEM_UNAVAILABLE", "CART_LIMIT_REACHED", "CART_AMOUNT_LIMIT_EXCEEDED", "CART_VERSION_LIMIT_REACHED",
  "CHECKOUT_SELECTION_EMPTY", "CHECKOUT_ITEMS_UNAVAILABLE", "CHECKOUT_AMOUNT_LIMIT_EXCEEDED",
  "CHECKOUT_QUOTE_EXPIRED", "CHECKOUT_QUOTE_STALE", "CHECKOUT_QUOTE_USED",
  "PAYMENT_ATTEMPT_PENDING", "CHECKOUT_EXPIRED", "VERSION_LIMIT_REACHED",
  "ORDER_HAS_ACTIVE_DISPUTE", "ORDER_HAS_ACTIVE_RETURN", "TRACKING_ALREADY_USED",
  "DISPUTE_ALREADY_EXISTS", "RETURN_WORKFLOW_UNAVAILABLE", "EVIDENCE_LIMIT_REACHED",
  "EVIDENCE_ALREADY_ATTACHED", "UPLOAD_NOT_AVAILABLE",
  "RETURN_ALREADY_EXISTS", "RETURN_DETAILS_REQUIRED", "RETURN_DISPATCHED_REQUIRES_ADJUDICATION",
  "EVIDENCE_NOT_AVAILABLE",
]);

function validationError() {
  return new ApiError(400, "VALIDATION_ERROR", "Перевірте ключ і дані запиту.");
}

function canonicalJson(value: unknown, ancestors = new Set<object>()): string {
  if (value === null) return "null";
  if (typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number" && Number.isFinite(value)) return JSON.stringify(value);
  if (typeof value !== "object" || ancestors.has(value)) throw validationError();
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      // Reject holes/undefined instead of silently changing validated input.
      return `[${Array.from(value, item => canonicalJson(item, ancestors)).join(",")}]`;
    }
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) throw validationError();
    const object = value as Record<string, unknown>;
    return `{${Object.keys(object).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(object[key], ancestors)}`).join(",")}}`;
  } finally {
    ancestors.delete(value);
  }
}

function errorResult(requestId: string, code: string, message: string, status = 409): HttpResult {
  return { status, body: { error: { code, message, requestId } } };
}

function inProgress(requestId: string): HttpResult {
  return { ...errorResult(requestId, "IDEMPOTENCY_IN_PROGRESS", "Цей запит ще виконується. Повторіть його трохи згодом."), headers: { "Retry-After": "1" } };
}

// The pg adapter preserves SQLSTATE as originalCode; raw Prisma queries can also
// expose it in meta.code. Traverse only known error-container fields, never text.
function postgresCode(error: unknown, visited = new Set<object>()): string | undefined {
  if (!error || typeof error !== "object" || visited.has(error) || visited.size >= 12) return undefined;
  visited.add(error);
  const item = error as Record<string, unknown>;
  for (const field of ["originalCode", "sqlState", "code"]) {
    const code = item[field];
    if (code === "40001" || code === "40P01" || code === "55P03") return code;
  }
  for (const field of ["cause", "meta", "driverAdapterError", "originalError"]) {
    const code = postgresCode(item[field], visited);
    if (code) return code;
  }
  return undefined;
}

function retryable(error: unknown): boolean {
  const code = postgresCode(error);
  if (code === "40001" || code === "40P01") return true;
  // @prisma/adapter-pg maps exactly 40001/40P01 to TransactionWriteConflict.
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2034";
}

function classify(row: RecordWithClock, hash: string, requestId: string): HttpResult | undefined {
  if (row.requestHash !== hash) return errorResult(requestId, "IDEMPOTENCY_CONFLICT", "Цей ключ уже використано з іншими даними.");
  if (row.status !== "PROCESSING") {
    if (row.dbNow >= row.expiresAt) return errorResult(requestId, "IDEMPOTENCY_KEY_EXPIRED", "Строк повторного отримання результату завершився. Використаний ключ не можна виконати знову.");
    if (row.responseStatus === null) throw new Error("Missing terminal idempotency status");
    return { status: row.responseStatus, body: row.responseBody };
  }
  if (row.lockedUntil > row.dbNow) return inProgress(requestId);
  return undefined;
}

async function readRecord(identity: Identity): Promise<RecordWithClock | undefined> {
  const rows = await db.$queryRaw<RecordWithClock[]>`
    SELECT *, clock_timestamp() AS "dbNow" FROM "IdempotencyRecord"
    WHERE "actorUserId" = ${identity.actorUserId}::uuid AND "scope" = ${identity.scope} AND "key" = ${identity.key}`;
  return rows[0];
}

async function lockRecord(tx: Prisma.TransactionClient, identity: Identity): Promise<RecordWithClock> {
  try {
    const rows = await tx.$queryRaw<RecordWithClock[]>`
      SELECT *, clock_timestamp() AS "dbNow" FROM "IdempotencyRecord"
      WHERE "actorUserId" = ${identity.actorUserId}::uuid AND "scope" = ${identity.scope} AND "key" = ${identity.key}
      FOR UPDATE NOWAIT`;
    if (!rows[0]) throw new Error("Idempotency claim disappeared");
    return rows[0];
  } catch (error) {
    // Only this lock's 55P03 means another executor owns the idempotency row.
    if (postgresCode(error) === "55P03") throw new IdempotencyBusy();
    throw error;
  }
}

async function acquire(identity: Identity, hash: string, requestId: string): Promise<Acquisition> {
  let row = await readRecord(identity);
  if (!row) {
    const recordId = randomUUID(), token = randomUUID();
    const inserted = await db.$transaction(async tx => {
      await tx.$executeRaw`SET LOCAL transaction_timeout = '5s'`;
      return tx.$executeRaw`
        WITH tick AS (SELECT clock_timestamp() AS t)
        INSERT INTO "IdempotencyRecord"
          ("id", "actorUserId", "scope", "key", "requestHash", "status", "processingToken",
           "processingStartedAt", "lockedUntil", "expiresAt", "createdAt", "updatedAt")
        SELECT ${recordId}::uuid, ${identity.actorUserId}::uuid, ${identity.scope}, ${identity.key}, ${hash},
          'PROCESSING', ${token}::uuid, t, t + interval '60 seconds', t + interval '24 hours', t, t FROM tick
        ON CONFLICT ("actorUserId", "scope", "key") DO NOTHING`;
    }, { maxWait: 2_000, timeout: 4_000 });
    if (inserted === 1) return { claim: { recordId, token } };
    row = await readRecord(identity);
    if (!row) throw new Error("Conflicting idempotency claim disappeared");
  }
  const response = classify(row, hash, requestId);
  if (response) return { response };

  return db.$transaction(async tx => {
    await tx.$executeRaw`SET LOCAL transaction_timeout = '5s'`;
    const current = await lockRecord(tx, identity);
    const response = classify(current, hash, requestId);
    if (response) return { response };
    const token = randomUUID();
    const changed = await tx.$executeRaw`
      WITH tick AS (SELECT clock_timestamp() AS t)
      UPDATE "IdempotencyRecord" SET "processingToken" = ${token}::uuid,
        "processingStartedAt" = tick.t, "lockedUntil" = tick.t + interval '60 seconds', "updatedAt" = tick.t
      FROM tick WHERE "id" = ${current.id}::uuid AND "status" = 'PROCESSING'
        AND "processingToken" = ${current.processingToken}::uuid AND "lockedUntil" <= tick.t`;
    if (changed !== 1) return { response: inProgress(requestId) };
    return { claim: { recordId: current.id, token } };
  }, { maxWait: 2_000, timeout: 4_000 });
}

function normalizeSuccess(result: { status: number; body: unknown }): HttpResult {
  if (!Number.isInteger(result.status) || result.status < 200 || result.status >= 300) {
    throw new Error("Business failures must be raised before idempotency finalization");
  }
  if (result.status === 204) return { status: 204, body: null };
  const serialized = JSON.stringify(result.body);
  if (serialized === undefined) throw new Error("Missing idempotency response body");
  return { status: result.status, body: JSON.parse(serialized) as unknown };
}

/** Call only after authentication/authorization and strict request validation. */
export async function runIdempotentOperation(options: Options): Promise<HttpResult> {
  if (typeof options.key !== "string" || !options.key.trim() || [...options.key].length > 128) throw validationError();
  if (!options.scope.trim() || [...options.scope].length > 100) throw new Error("Invalid server idempotency scope");
  const identity: Identity = { actorUserId: options.actorUserId, scope: options.scope, key: options.key };
  const hash = createHash("sha256").update(canonicalJson(options.payload)).digest("hex");
  let claim: Claim | undefined;

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      if (!claim) {
        const acquisition = await acquire(identity, hash, options.requestId);
        if ("response" in acquisition) return acquisition.response;
        claim = acquisition.claim;
      }
      const ownedClaim = claim;
      return await db.$transaction(async tx => {
        await tx.$executeRaw`SET LOCAL transaction_timeout = '15s'`;
        const row = await lockRecord(tx, identity);
        if (row.requestHash !== hash || row.status !== "PROCESSING") {
          const response = classify(row, hash, options.requestId);
          if (response) return response;
          throw new Error("Unexpected idempotency state");
        }
        if (row.id !== ownedClaim.recordId || row.processingToken !== ownedClaim.token || row.lockedUntil <= row.dbNow) {
          return inProgress(options.requestId);
        }

        // Keep the idempotency lock outside this savepoint: terminal business
        // failures roll back every effect without releasing execution ownership.
        await tx.$executeRaw`SAVEPOINT idempotent_business`;
        let result: HttpResult, failureCode: string | null = null;
        try {
          const businessResult = await options.execute(tx, { recordId: row.id });
          if ("kind" in businessResult) {
            // Only expiry may intentionally commit state while returning rejection.
            // Price/stock and all unexpected failures retain rollback semantics.
            if (businessResult.kind !== "committed-rejection" || !(businessResult.error instanceof ApiError)
              || businessResult.error.status !== 409 || businessResult.error.code !== "CHECKOUT_EXPIRED") {
              throw new Error("Unsupported committed business rejection");
            }
            failureCode = businessResult.error.code;
            result = { status: 409, body: apiErrorBody(options.requestId, businessResult.error) };
          } else result = normalizeSuccess(businessResult);
        } catch (error) {
          if (error instanceof ApiError && error.status === 503 && error.code === "MAINTENANCE_MODE") {
            // A purchase pause is transient. Roll back business effects but retain
            // the key/hash and our outer row lock while releasing this claim.
            await tx.$executeRaw`ROLLBACK TO SAVEPOINT idempotent_business`;
            await tx.$executeRaw`RELEASE SAVEPOINT idempotent_business`;
            const released = await tx.$executeRaw`
              WITH tick AS (SELECT date_trunc('milliseconds', clock_timestamp()) AS t)
              UPDATE "IdempotencyRecord" SET
                "processingStartedAt" = LEAST("processingStartedAt", tick.t - interval '1 millisecond'),
                "lockedUntil" = tick.t, "updatedAt" = tick.t
              FROM tick WHERE "id" = ${row.id}::uuid AND "status" = 'PROCESSING'
                AND "processingToken" = ${ownedClaim.token}::uuid`;
            if (released !== 1) throw new Error("Idempotency ownership was lost before claim release");
            return { status: 503, body: apiErrorBody(options.requestId, error), headers: { "Retry-After": "5" } };
          }
          if (!(error instanceof ApiError) || error.status < 400 || error.status >= 500 || !terminalBusinessCodes.has(error.code)) throw error;
          await tx.$executeRaw`ROLLBACK TO SAVEPOINT idempotent_business`;
          failureCode = error.code;
          result = { status: error.status, body: apiErrorBody(options.requestId, error) };
        }
        await tx.$executeRaw`RELEASE SAVEPOINT idempotent_business`;
        const serialized = JSON.stringify(result.body);
        const status = failureCode ? "FAILED" : "SUCCEEDED";
        const changed = await tx.$executeRaw`
          WITH tick AS (SELECT clock_timestamp() AS t)
          UPDATE "IdempotencyRecord" SET "status" = ${status}::"IdempotencyStatus",
            "responseStatus" = ${result.status}, "responseBody" = ${serialized}::jsonb,
            "errorCode" = ${failureCode}, "completedAt" = tick.t,
            "expiresAt" = tick.t + interval '24 hours', "updatedAt" = tick.t
          FROM tick WHERE "id" = ${row.id}::uuid AND "status" = 'PROCESSING'
            AND "processingToken" = ${ownedClaim.token}::uuid`;
        if (changed !== 1) throw new Error("Idempotency ownership was lost before commit");
        return result;
      }, { isolationLevel: "ReadCommitted", maxWait: 2_000, timeout: 10_000 });
    } catch (error) {
      if (error instanceof IdempotencyBusy) return inProgress(options.requestId);
      if (!retryable(error) || attempt === 2) throw error;
      await delay((attempt === 0 ? 50 : 150) + randomInt(0, 51));
    }
  }
  throw new Error("Idempotency attempt limit exceeded");
}
