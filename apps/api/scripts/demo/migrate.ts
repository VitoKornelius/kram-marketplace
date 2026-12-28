import { spawnSync } from "node:child_process";
import { provisionRuntimeRole } from "../provision-runtime-role.mjs";
import { validateDemoEnvironment } from "./guard.js";
import { DEMO_DATABASE, DEMO_ROLE } from "./manifest.js";

try {
  const target = validateDemoEnvironment(process.env, true);
  const result = spawnSync(process.execPath, ["/app/node_modules/prisma/build/index.js", "migrate", "deploy"], { stdio: "inherit" });
  if (result.error || result.status !== 0) throw new Error("Demo migration failed.");
  await provisionRuntimeRole({ connectionString: target.connectionString, password: process.env.APP_DATABASE_PASSWORD ?? "",
    roleName: DEMO_ROLE, expectedDatabase: DEMO_DATABASE });
  process.stdout.write("Isolated demo migrations and restricted runtime role are ready.\n");
} catch {
  process.stderr.write("Demo migration/provisioning failed. Check the isolated configuration; no credentials are logged.\n");
  process.exitCode = 1;
}
