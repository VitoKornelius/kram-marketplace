import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import request from "supertest";

// This test-file process deliberately points at a closed loopback port. It never
// stops the runtime database, mutates data, or falls back to a developer DB.
process.env.DATABASE_URL = "postgresql://http_test:http_test@127.0.0.1:1/http_test";
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "http-foundation-test-only-secret-".repeat(4);
process.env.APP_ORIGIN = "http://localhost:8088";
process.env.LOG_LEVEL = "silent";
const { app } = await import("../src/app.js");
const { db } = await import("../src/db.js");
after(async () => db.$disconnect());

test("liveness is independent of database connectivity and carries secure response headers", async () => {
  const response = await request(app).get("/api/v1/health").expect(200);
  assert.equal(response.body.data.status, "ok");
  assert.match(response.headers["x-request-id"], /^[0-9a-f-]{36}$/);
  assert.equal(response.body.data.database, undefined);
  assert.equal(response.headers["x-powered-by"], undefined);
  assert.equal(response.headers["x-content-type-options"], "nosniff");
  assert.equal(response.headers["referrer-policy"], "no-referrer");
});

test("unavailable database makes readiness503 while liveness stays200", { timeout: 15_000 }, async () => {
  const response = await request(app).get("/api/v1/ready").expect(503);
  assert.equal(response.body.error.code, "DATABASE_UNAVAILABLE");
  assert.equal(response.body.error.requestId, response.headers["x-request-id"]);
  assert.ok(!JSON.stringify(response.body).includes("postgresql"));
  assert.equal(response.body.error.stack, undefined);
  await request(app).get("/api/v1/health").expect(200);
});

test("unknown route returns structured error and caller-supplied request IDs are replaced", async () => {
  const response = await request(app).get("/not-found").set("X-Request-Id", "untrusted-request-id").expect(404);
  assert.equal(response.body.error.code, "RESOURCE_NOT_FOUND");
  assert.equal(response.body.error.requestId, response.headers["x-request-id"]);
  assert.notEqual(response.headers["x-request-id"], "untrusted-request-id");
  const next = await request(app).get("/not-found").expect(404);
  assert.notEqual(next.headers["x-request-id"], response.headers["x-request-id"]);
});

test("malformed JSON returns a structured400 without echoing the request body", async () => {
  const sensitive = "malformed-json-password-sentinel";
  const response = await request(app).post("/api/v1/auth/login").set("Origin", process.env.APP_ORIGIN!)
    .set("Content-Type", "application/json").send(`{"password":"${sensitive}",`).expect(400);
  assert.equal(response.body.error.code, "VALIDATION_ERROR");
  assert.equal(response.body.error.requestId, response.headers["x-request-id"]);
  assert.ok(!JSON.stringify(response.body).includes(sensitive));
  assert.equal(response.body.error.stack, undefined);
});

test("oversized JSON returns structured413 before routing or database work", async () => {
  const response = await request(app).post("/api/v1/auth/register").set("Origin", process.env.APP_ORIGIN!)
    .send({ password: "sensitive-oversized-body-" + "x".repeat(1024 * 1024) }).expect(413);
  assert.equal(response.body.error.code, "PAYLOAD_TOO_LARGE");
  assert.equal(response.body.error.requestId, response.headers["x-request-id"]);
  assert.ok(!JSON.stringify(response.body).includes("sensitive-oversized-body"));
  assert.equal(response.body.error.stack, undefined);
});

test("missing configuration names required fields without printing supplied secret values", async () => {
  const secretSentinel = "too-short-private-secret";
  const execute = promisify(execFile);
  let captured: { code?: number; stdout?: string; stderr?: string } | undefined;
  try {
    await execute(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", "await import('./src/config.ts')"], {
      cwd: fileURLToPath(new URL("../", import.meta.url)),
      env: { ...process.env, DATABASE_URL: "", JWT_SECRET: secretSentinel }, timeout: 10_000,
    });
  } catch (error) { captured = error as typeof captured; }
  assert.ok(captured, "Application configuration must fail closed");
  assert.notEqual(captured.code, 0);
  const output = `${captured.stdout ?? ""}\n${captured.stderr ?? ""}`;
  assert.match(output, /Invalid or missing environment configuration/);
  assert.match(output, /DATABASE_URL/);
  assert.match(output, /JWT_SECRET/);
  assert.ok(!output.includes(secretSentinel));
});

test("malformed APP_ORIGIN fails with a field diagnostic without leaking its raw value", async () => {
  const privateOrigin = "invalid-origin-private-marker-76";
  const execute = promisify(execFile);
  let captured: { code?: number; stdout?: string; stderr?: string } | undefined;
  try {
    await execute(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", "await import('./src/config.ts')"], {
      cwd: fileURLToPath(new URL("../", import.meta.url)),
      env: { ...process.env, APP_ORIGIN: privateOrigin }, timeout: 10_000,
    });
  } catch (error) { captured = error as typeof captured; }
  assert.ok(captured, "Malformed origins must prevent startup");
  assert.notEqual(captured.code, 0);
  const output = `${captured.stdout ?? ""}\n${captured.stderr ?? ""}`;
  assert.match(output, /Invalid or missing environment configuration: APP_ORIGIN/);
  assert.doesNotMatch(output, /TypeError|ERR_INVALID_URL/);
  assert.ok(!output.includes(privateOrigin), "Configuration diagnostics must not echo malformed values");
});
