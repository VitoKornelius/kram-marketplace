import { pathToFileURL } from "node:url";
import pg from "pg";

const quoteIdentifier = value => `"${value.replaceAll('"', '""')}"`;

/** Run only as the migration owner, after deploy. Never print credentials or SQL errors. */
export async function provisionRuntimeRole({ connectionString, password, roleName = "marketplace_runtime", expectedDatabase = "marketplace" }) {
  if (typeof password !== "string" || !/^[a-f0-9]{64}$/.test(password))
    throw new Error("APP_DATABASE_PASSWORD must be a generated 64-character lowercase hex secret");
  const isTest = /^marketplace_runtime_test_[a-f0-9]{8,32}$/.test(roleName);
  const isDemo = roleName === "marketplace_demo_runtime" && expectedDatabase === "marketplace_demo";
  if (roleName !== "marketplace_runtime" && !isTest && !isDemo) throw new Error("Unexpected runtime role name");
  if ((!isTest && !isDemo && expectedDatabase !== "marketplace") || (isTest && !/^marketplace_[a-z0-9_]*test_[a-z0-9_]+$/.test(expectedDatabase)))
    throw new Error("Unexpected database for runtime role provisioning");
  const ownerUrl = new URL(connectionString);
  if (decodeURIComponent(ownerUrl.pathname.slice(1)) !== expectedDatabase || decodeURIComponent(ownerUrl.username) === roleName)
    throw new Error("Provisioning requires the explicit target database and a separate owner login");
  if (decodeURIComponent(ownerUrl.password) === password) throw new Error("Runtime and owner credentials must differ");
  const client = new pg.Client({ connectionString, connectionTimeoutMillis: 5000 });
  const role = quoteIdentifier(roleName), database = quoteIdentifier(expectedDatabase);
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [`marketplace.runtime-role.${roleName}`]);
    const target = (await client.query("SELECT current_database() AS db, current_user AS owner")).rows[0];
    if (target.db !== expectedDatabase || target.owner === roleName) throw new Error("Wrong provisioning target");
    const existing = (await client.query("SELECT oid,rolsuper,rolcreatedb,rolcreaterole,rolreplication,rolbypassrls FROM pg_roles WHERE rolname=$1", [roleName])).rows[0];
    if (existing) {
      if (existing.rolsuper || existing.rolcreatedb || existing.rolcreaterole || existing.rolreplication || existing.rolbypassrls)
        throw new Error("Refusing to take over a privileged existing role");
      const memberships = (await client.query("SELECT 1 FROM pg_auth_members WHERE member=$1 OR roleid=$1 LIMIT 1", [existing.oid])).rowCount;
      const ownership = (await client.query("SELECT 1 FROM pg_shdepend WHERE refclassid='pg_authid'::regclass AND refobjid=$1 AND deptype='o' LIMIT 1", [existing.oid])).rowCount;
      if (memberships || ownership) throw new Error("Existing runtime role has unexpected memberships or ownership");
    } else {
      await client.query(`CREATE ROLE ${role} NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS`);
    }
    // The strict hex validator makes this literal safe; parameter placeholders are not accepted by ALTER ROLE.
    await client.query(`ALTER ROLE ${role} WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS PASSWORD '${password}'`);
    await client.query(`ALTER ROLE ${role} SET TimeZone = 'UTC'`);
    await client.query(`REVOKE ALL PRIVILEGES ON DATABASE ${database} FROM ${role}`);
    await client.query(`REVOKE CREATE, TEMPORARY ON DATABASE ${database} FROM PUBLIC`);
    await client.query(`GRANT CONNECT ON DATABASE ${database} TO ${role}`);
    await client.query("REVOKE CREATE ON SCHEMA public FROM PUBLIC");
    await client.query(`REVOKE ALL PRIVILEGES ON SCHEMA public FROM ${role}`);
    await client.query(`GRANT USAGE ON SCHEMA public TO ${role}`);
    await client.query(`REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA public FROM ${role}`);
    const tables = (await client.query("SELECT tablename FROM pg_tables WHERE schemaname='public' AND tablename <> '_prisma_migrations' ORDER BY tablename")).rows;
    if (!tables.some(row => row.tablename === "AdminAuditLog")) throw new Error("Deploy migrations before runtime provisioning");
    for (const { tablename } of tables) {
      const privileges = tablename === "AdminAuditLog" ? "SELECT, INSERT" : "SELECT, INSERT, UPDATE, DELETE";
      await client.query(`GRANT ${privileges} ON TABLE public.${quoteIdentifier(tablename)} TO ${role}`);
    }
    await client.query(`REVOKE ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public FROM ${role}`);
    await client.query(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${role}`);
    await client.query(`GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO ${role}`);
    await client.query("COMMIT");
    return { roleName, database: expectedDatabase, tables: tables.length, audit: "SELECT,INSERT", provisioned: true };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    // Do not propagate driver errors: their detail/statement can contain credential material.
    const code = typeof error?.code === "string" && /^[A-Z0-9]{5}$/.test(error.code) ? ` (${error.code})` : "";
    throw new Error(`Runtime role provisioning failed${code}`);
  } finally { await client.end(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const result = await provisionRuntimeRole({ connectionString: process.env.DATABASE_URL, password: process.env.APP_DATABASE_PASSWORD });
    process.stdout.write(`Runtime database role provisioned: ${result.tables} business tables; audit append/read only.\n`);
  } catch {
    process.stderr.write("Runtime role provisioning failed. Check owner access and APP_DATABASE_PASSWORD; credentials are not logged.\n");
    process.exitCode = 1;
  }
}
