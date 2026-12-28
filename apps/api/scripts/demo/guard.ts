import pg from "pg";
import { lstat, mkdir, readFile, realpath, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DEMO_DATABASE, DEMO_OWNER, DEMO_PROJECT, DEMO_ROLE, DEMO_STATE_DIR, DEMO_UPLOAD_DIR, DEMO_VERSION } from "./manifest.js";

/** No dotenv, config or app import here: reject the target before any domain code loads. */
export function validateDemoEnvironment(env: NodeJS.ProcessEnv, owner = false) {
  if (env.DEMO_MODE !== "isolated-local" || env.COMPOSE_PROJECT_NAME !== DEMO_PROJECT)
    throw new Error("Demo requires its explicitly isolated project.");
  let url: URL;
  try { url = new URL(env.DATABASE_URL ?? ""); } catch { throw new Error("Explicit demo DATABASE_URL is required."); }
  if (url.protocol !== "postgresql:" || url.hostname !== "db" || url.port !== "5432"
    || url.pathname !== `/${DEMO_DATABASE}` || url.username !== (owner ? DEMO_OWNER : DEMO_ROLE)
    || !/^[a-f0-9]{64}$/.test(url.password) || url.search || url.hash)
    throw new Error("Demo target must be the isolated database with its designated role.");
  if (env.UPLOAD_DIR !== DEMO_UPLOAD_DIR || env.DEMO_STATE_DIR !== DEMO_STATE_DIR)
    throw new Error("Demo storage must use its dedicated container volumes.");
  if (env.NODE_ENV !== "production" || env.COOKIE_SECURE !== "false")
    throw new Error("Demo requires the documented local HTTP environment.");
  let origin: URL;
  try { origin = new URL(env.APP_ORIGIN ?? ""); } catch { throw new Error("Explicit demo APP_ORIGIN is required."); }
  if (origin.origin !== env.APP_ORIGIN || origin.protocol !== "http:" || origin.hostname !== "127.0.0.1" || !origin.port)
    throw new Error("Demo origin must use its explicit 127.0.0.1 HTTP port, separate from primary localhost cookies.");
  if (!/^[a-f0-9]{64}$/.test(env.JWT_SECRET ?? "")) throw new Error("Demo JWT secret must be generated separately.");
  if (!owner && !/^[a-f0-9]{32,64}$/.test(env.DEMO_ACCOUNT_PASSWORD ?? ""))
    throw new Error("Demo account password must be generated for this isolated environment.");
  return { connectionString: url.toString(), stateDir: DEMO_STATE_DIR, uploadDir: DEMO_UPLOAD_DIR };
}

export type DemoMarker = { version: string; state: "BUILDING" | "COMPLETE"; startedAt: string; completedAt?: string; report?: unknown };

export async function validateDemoDirectories() {
  for (const directory of [DEMO_UPLOAD_DIR, DEMO_STATE_DIR]) {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    if ((await realpath(directory)) !== directory || !(await lstat(directory)).isDirectory())
      throw new Error("Demo directories must be real dedicated volume directories.");
  }
}

export async function readMarker(): Promise<DemoMarker | null> {
  const path = join(DEMO_STATE_DIR, "seed.json");
  try {
    const stat = await lstat(path);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 4 * 1024 * 1024) throw new Error("Invalid demo marker.");
    const marker: DemoMarker = JSON.parse(await readFile(path, "utf8"));
    if (marker.version !== DEMO_VERSION || !["BUILDING", "COMPLETE"].includes(marker.state) || !Number.isFinite(Date.parse(marker.startedAt)))
      throw new Error("Demo marker version/state does not match this seed.");
    return marker;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export async function writeMarker(marker: DemoMarker, first = false) {
  const path = join(DEMO_STATE_DIR, "seed.json");
  if (first) await writeFile(path, JSON.stringify(marker, null, 2), { flag: "wx", mode: 0o600 });
  else {
    const temporary = join(DEMO_STATE_DIR, "seed.next.json");
    await writeFile(temporary, JSON.stringify(marker, null, 2), { flag: "wx", mode: 0o600 });
    await rename(temporary, path);
  }
}

export async function acquireDemoDatabase(connectionString: string) {
  const client = new pg.Client({ connectionString, connectionTimeoutMillis: 5000 });
  try {
    await client.connect();
    const row = (await client.query(`SELECT current_database() AS db, current_user AS role,
      r.rolsuper,r.rolcreatedb,r.rolcreaterole,r.rolreplication,r.rolbypassrls,
      has_schema_privilege(current_user,'public','CREATE') AS ddl,
      has_table_privilege(current_user,'"AdminAuditLog"','UPDATE') AS audit_update
      FROM pg_roles r WHERE r.rolname=current_user`)).rows[0];
    if (row.db !== DEMO_DATABASE || row.role !== DEMO_ROLE || row.rolsuper || row.rolcreatedb || row.rolcreaterole
      || row.rolreplication || row.rolbypassrls || row.ddl || row.audit_update)
      throw new Error("Demo database identity/privileges do not match the restricted role.");
    const lock = (await client.query("SELECT pg_try_advisory_lock(220026,22) AS acquired")).rows[0];
    if (!lock.acquired) throw new Error("Another demo seed/verification is active.");
    return client;
  } catch (error) { await client.end().catch(() => {}); throw error; }
}

export async function requireEmptyBusinessDatabase(client: pg.Client) {
  const tables = (await client.query("SELECT tablename FROM pg_tables WHERE schemaname='public' AND tablename NOT IN ('_prisma_migrations','AnalyticsCollectionState') ORDER BY tablename")).rows;
  for (const { tablename } of tables) {
    if (!/^[A-Za-z][A-Za-z0-9]*$/.test(tablename)) throw new Error("Unexpected demo table.");
    if ((await client.query(`SELECT EXISTS(SELECT 1 FROM "${tablename}") AS present`)).rows[0].present)
      throw new Error("Demo database is not empty. Use the documented isolated reset; no data was replaced.");
  }
}
