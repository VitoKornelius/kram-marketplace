import { acquireDemoDatabase, readMarker, requireEmptyBusinessDatabase, validateDemoDirectories, validateDemoEnvironment, writeMarker } from "./guard.js";
import { DEMO_VERSION } from "./manifest.js";
import { verifyDemo, type DemoVerification } from "./verify.js";

let stage = "preflight";
let client: Awaited<ReturnType<typeof acquireDemoDatabase>> | undefined;
let application: typeof import("../../src/db.js") | undefined;
try {
  const action = process.argv[2] ?? "seed";
  if (action !== "seed" && action !== "verify") throw new Error("Use seed or verify.");
  const target = validateDemoEnvironment(process.env);
  client = await acquireDemoDatabase(target.connectionString);
  await validateDemoDirectories();
  const marker = await readMarker();
  if (marker) {
    if (marker.state !== "COMPLETE" || !marker.report) throw new Error("Partial seed detected; reset only the isolated demo environment.");
    stage = "verify-existing";
    const prior = marker.report as { verification: DemoVerification };
    if (!prior.verification?.tables) throw new Error("Seed marker has no valid verification report.");
    await verifyDemo(client, prior.verification);
    process.stdout.write("Demo matches its complete seed snapshot; no business writes performed.\n");
  } else {
    if (action === "verify") throw new Error("No completed seed exists.");
    stage = "empty-target";
    await requireEmptyBusinessDatabase(client);
    const startedAt = new Date().toISOString();
    await writeMarker({ version: DEMO_VERSION, state: "BUILDING", startedAt }, true);
    // Application imports initialize the Prisma pool only after explicit target,
    // database identity, permissions, advisory lock and empty-state checks.
    application = await import("../../src/db.js");
    stage = "catalog";
    const { buildCatalog } = await import("./catalog.js");
    const catalog = await buildCatalog(process.env.DEMO_ACCOUNT_PASSWORD!);
    stage = "scenarios";
    const { populateScenarios } = await import("./scenarios.js");
    const scenarios = await populateScenarios(catalog);
    stage = "verify-created";
    const verification = await verifyDemo(client);
    await writeMarker({ version: DEMO_VERSION, state: "COMPLETE", startedAt, completedAt: new Date().toISOString(),
      report: { verification, catalog, scenarios } });
    process.stdout.write(`Demo ready: ${verification.controls.stores} stores, ${verification.controls.products} products; finance, stock and stored media verified.\n`);
  }
} catch (error) {
  let message = error instanceof Error ? error.message : "Unknown failure";
  for (const key of ["DATABASE_URL", "APP_DATABASE_PASSWORD", "POSTGRES_PASSWORD", "JWT_SECRET", "DEMO_ACCOUNT_PASSWORD"]) {
    const value = process.env[key]; if (value) message = message.replaceAll(value, "[redacted]");
  }
  message = message.replace(/postgres(?:ql)?:\/\/\S+/gi, "[database URL]").slice(0, 1800);
  process.stderr.write(`Demo ${stage} failed: ${message}\n`);
  process.exitCode = 1;
} finally {
  await application?.db.$disconnect();
  await client?.end();
}
