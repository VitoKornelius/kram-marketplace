import assert from "node:assert/strict";
import { test } from "node:test";
import { validateDemoEnvironment } from "../scripts/demo/guard.js";

const environment = () => ({ DEMO_MODE: "isolated-local", COMPOSE_PROJECT_NAME: "marketplace-demo",
  DATABASE_URL: `postgresql://marketplace_demo_runtime:${"a".repeat(64)}@db:5432/marketplace_demo`,
  UPLOAD_DIR: "/app/data/uploads", DEMO_STATE_DIR: "/app/data/demo-state", NODE_ENV: "production",
  APP_ORIGIN: "http://127.0.0.1:18088", COOKIE_SECURE: "false", JWT_SECRET: "b".repeat(64), DEMO_ACCOUNT_PASSWORD: "c".repeat(32) });

test("demo preflight admits only an explicit isolated runtime target before application imports", () => {
  assert.equal(new URL(validateDemoEnvironment(environment()).connectionString).pathname, "/marketplace_demo");
  for (const patch of [
    { DATABASE_URL: undefined }, { DEMO_MODE: undefined }, { COMPOSE_PROJECT_NAME: "marketplace-v1" },
    { DATABASE_URL: environment().DATABASE_URL.replace("/marketplace_demo", "/marketplace") },
    { DATABASE_URL: environment().DATABASE_URL.replace("@db:", "@example.com:") },
    { DATABASE_URL: environment().DATABASE_URL.replace("marketplace_demo_runtime:", "marketplace_demo_owner:") },
    { DATABASE_URL: environment().DATABASE_URL + "?options=-c%20session_replication_role%3Dreplica" },
    { DATABASE_URL: environment().DATABASE_URL + "#ignored" }, { UPLOAD_DIR: "/tmp/uploads" },
    { DEMO_STATE_DIR: "/app/data/uploads" }, { APP_ORIGIN: "https://example.com" },
    { APP_ORIGIN: "http://127.0.0.1:18088/path" }, { APP_ORIGIN: "http://localhost:18088" }, { JWT_SECRET: "weak" }, { DEMO_ACCOUNT_PASSWORD: "password" },
  ]) assert.throws(() => validateDemoEnvironment({ ...environment(), ...patch }));
});

test("demo owner preflight cannot be used as a runtime login and errors never expose credentials", () => {
  const env = { ...environment(), DATABASE_URL: environment().DATABASE_URL.replace("marketplace_demo_runtime:", "marketplace_demo_owner:") };
  assert.doesNotThrow(() => validateDemoEnvironment(env, true));
  assert.throws(() => validateDemoEnvironment(env), error => {
    assert.ok(error instanceof Error); assert.ok(!error.message.includes("a".repeat(64))); return true;
  });
  assert.throws(() => validateDemoEnvironment(environment(), true));
});
