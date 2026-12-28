import assert from "node:assert/strict";
import { test } from "node:test";
import { provisionRuntimeRole } from "../scripts/provision-runtime-role.mjs";

test("runtime provisioning never crosses primary, demo and isolated test database/role pairs", async () => {
  const secret = "b".repeat(64);
  // Port1 is intentionally unreachable: every case must fail validation before any connection attempt.
  const connectionString = `postgresql://marketplace_demo_owner:${"a".repeat(64)}@127.0.0.1:1/marketplace_demo`;
  for (const [roleName, expectedDatabase] of [
    ["marketplace_runtime", "marketplace_demo"], ["marketplace_demo_runtime", "marketplace"],
    ["marketplace_demo_runtime", "other_database"], ["marketplace_demo_owner", "marketplace_demo"],
    ["marketplace_runtime_test_01234567", "marketplace_demo"],
    ["marketplace_runtime", "marketplace"], // correct pair but explicit URL names a different database
  ]) {
    await assert.rejects(provisionRuntimeRole({ connectionString, password: secret, roleName, expectedDatabase }),
      /Unexpected runtime role|Unexpected database|explicit target database/);
  }
  await assert.rejects(provisionRuntimeRole({ connectionString: connectionString.replace("marketplace_demo_owner:", "marketplace_demo_runtime:"),
    password: secret, roleName: "marketplace_demo_runtime", expectedDatabase: "marketplace_demo" }), /separate owner login/);
  await assert.rejects(provisionRuntimeRole({ connectionString, password: "a".repeat(64),
    roleName: "marketplace_demo_runtime", expectedDatabase: "marketplace_demo" }), /credentials must differ/);
});
