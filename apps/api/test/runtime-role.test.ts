import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import pg from "pg";
import { provisionRuntimeRole } from "../scripts/provision-runtime-role.mjs";

const connectionString = process.env.DATABASE_TEST_URL;
const database = connectionString ? decodeURIComponent(new URL(connectionString).pathname.slice(1)) : "";
if (connectionString) assert.match(database, /^marketplace_[a-z0-9_]*test_[a-z0-9_]+$/, "Runtime-role verification requires an explicitly isolated test database");

test("runtime login can append/read audit and normal DML but cannot mutate audit, truncate, own DDL or assume owner", { skip: !connectionString, timeout: 30_000 }, async () => {
  const roleName = `marketplace_runtime_test_${randomBytes(8).toString("hex")}`;
  const password = randomBytes(32).toString("hex");
  const owner = new pg.Client({ connectionString });
  const runtimeUrl = new URL(connectionString!);
  const ownerName = decodeURIComponent(runtimeUrl.username);
  runtimeUrl.username = roleName; runtimeUrl.password = password;
  const runtime = new pg.Client({ connectionString: runtimeUrl.toString() });
  const identifier = (value: string) => `"${value.replaceAll('"', '""')}"`;
  let provisioned = false, runtimeConnected = false;
  await owner.connect();
  try {
    for (let iteration = 0; iteration < 2; iteration++) {
      const result = await provisionRuntimeRole({ connectionString, password, roleName, expectedDatabase: database });
      provisioned = true;
      assert.equal(result.provisioned, true);
      assert.equal(result.audit, "SELECT,INSERT");
      assert.ok(result.tables >= 61);
    }
    await runtime.connect(); runtimeConnected = true;
    assert.equal((await runtime.query("SHOW TimeZone")).rows[0].TimeZone, "UTC");
    const privileges = (await runtime.query(`SELECT current_user AS "user", r.rolsuper,r.rolcreatedb,r.rolcreaterole,r.rolreplication,r.rolbypassrls,
      has_schema_privilege(current_user,'public','CREATE') AS "schemaCreate",
      has_database_privilege(current_user,current_database(),'CREATE') AS "databaseCreate",
      has_database_privilege(current_user,current_database(),'TEMP') AS "temporary",
      has_table_privilege(current_user,'"AdminAuditLog"','SELECT') AS "auditRead",
      has_table_privilege(current_user,'"AdminAuditLog"','INSERT') AS "auditAppend",
      has_table_privilege(current_user,'"AdminAuditLog"','UPDATE') AS "auditUpdate",
      has_table_privilege(current_user,'"AdminAuditLog"','DELETE') AS "auditDelete",
      has_table_privilege(current_user,'"AdminAuditLog"','TRUNCATE') AS "auditTruncate"
      FROM pg_roles r WHERE rolname=current_user`)).rows[0];
    assert.deepEqual(privileges, { user: roleName, rolsuper: false, rolcreatedb: false, rolcreaterole: false,
      rolreplication: false, rolbypassrls: false, schemaCreate: false, databaseCreate: false, temporary: false,
      auditRead: true, auditAppend: true, auditUpdate: false, auditDelete: false, auditTruncate: false });
    await runtime.query("BEGIN");
    const userId = randomUUID(), auditId = randomUUID();
    await runtime.query(`INSERT INTO "User"("id","email","passwordHash","firstName","lastName","role","updatedAt")
      VALUES($1,$2,'not-a-login-fixture','Role','Check','ADMIN',now())`, [userId, `runtime-role-${userId}@example.invalid`]);
    await runtime.query('UPDATE "User" SET "displayName"=$2 WHERE "id"=$1', [userId, "Normal DML allowed"]);
    await runtime.query(`INSERT INTO "AdminAuditLog"("id","adminId","action","entityType","entityId","reason","metadata","requestId")
      VALUES($1,$2,'RUNTIME_ROLE_CHECK','USER',$2,'Isolated permission verification','{}',$3)`, [auditId, userId, randomUUID()]);
    assert.equal((await runtime.query('SELECT "action" FROM "AdminAuditLog" WHERE "id"=$1', [auditId])).rows[0].action, "RUNTIME_ROLE_CHECK");
    for (const statement of [
      `UPDATE "AdminAuditLog" SET "reason"='forbidden' WHERE "id"='${auditId}'`,
      `DELETE FROM "AdminAuditLog" WHERE "id"='${auditId}'`,
      'TRUNCATE "AdminAuditLog"',
      'ALTER TABLE "AdminAuditLog" DISABLE TRIGGER "AdminAuditLog_immutable"',
      'ALTER TABLE "AdminAuditLog" ADD COLUMN forbidden_runtime_column text',
      'DROP TABLE "AdminAuditLog"',
      'CREATE TABLE public.forbidden_runtime_table(id integer)',
      'CREATE TEMP TABLE forbidden_runtime_temp(id integer)',
      'SET LOCAL session_replication_role=replica',
      `SET LOCAL ROLE ${identifier(ownerName)}`,
      'SELECT * FROM "_prisma_migrations"',
    ]) {
      await runtime.query("SAVEPOINT permission_check");
      await assert.rejects(runtime.query(statement), (error: unknown) => (error as { code?: string }).code === "42501");
      await runtime.query("ROLLBACK TO SAVEPOINT permission_check");
      await runtime.query("RELEASE SAVEPOINT permission_check");
    }
    assert.equal((await runtime.query('SELECT "reason" FROM "AdminAuditLog" WHERE "id"=$1', [auditId])).rows[0].reason, "Isolated permission verification");
    await runtime.query("ROLLBACK");
    assert.equal((await owner.query('SELECT 1 FROM "User" WHERE "id"=$1', [userId])).rowCount, 0);
  } finally {
    if (runtimeConnected) { await runtime.query("ROLLBACK").catch(() => {}); await runtime.end(); }
    if (provisioned) {
      const role = identifier(roleName);
      await owner.query(`REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA public FROM ${role}`);
      await owner.query(`REVOKE ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public FROM ${role}`);
      await owner.query(`REVOKE ALL PRIVILEGES ON ALL FUNCTIONS IN SCHEMA public FROM ${role}`);
      await owner.query(`REVOKE ALL PRIVILEGES ON SCHEMA public FROM ${role}`);
      await owner.query(`REVOKE ALL PRIVILEGES ON DATABASE ${identifier(database)} FROM ${role}`);
      await owner.query(`DROP ROLE ${role}`);
    }
    await owner.end();
  }
});
