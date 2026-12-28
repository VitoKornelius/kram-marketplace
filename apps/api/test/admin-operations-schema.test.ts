import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { Client } from "pg";
const database = process.env.DATABASE_TEST_URL;
if (database) assert.match(new URL(database).pathname, /(?:^|[_/-])test(?:ing)?(?:$|[_-])/i);

test("admin schema guards protect report identity, versions, transitions, resolution mapping and terminal outcomes", { skip: !database }, async () => {
  const client = new Client({ connectionString: database }); await client.connect();
  try {
    await client.query("BEGIN");
    const owner = randomUUID(), admin = randomUUID(), reporter = randomUUID(), store = randomUUID(), report = randomUUID();
    for (const [id, role] of [[owner, "USER"], [admin, "ADMIN"], [reporter, "USER"]]) await client.query(
      'INSERT INTO "User" ("id","email","passwordHash","firstName","lastName","role","updatedAt") VALUES ($1,$2,$3,$4,$5,$6,now())',
      [id, `${id}@example.invalid`, "unused-schema-hash", "Schema", "Fixture", role]);
    await client.query('INSERT INTO "Store" ("id","ownerId","name","slug","shortDescription","updatedAt") VALUES ($1,$2,$3,$4,$5,now())', [store, owner, "Schema", store, "Schema fixture"]);
    const insert = 'INSERT INTO "ModerationReport" ("id","publicNumber","reporterUserId","targetType","storeId","reason","description","updatedAt") VALUES ($1,$2,$3,\'STORE\',$4,\'OTHER\',\'Original submitted content\',now())';
    await client.query(insert, [report, `R-${report}`, reporter, store]);
    async function rejected(sql: string, values: unknown[] = []) {
      await client.query("SAVEPOINT assertion");
      try { await assert.rejects(client.query(sql, values), (error: unknown) => {
        assert.ok(["23514", "23505"].includes((error as { code: string }).code)); return true;
      }); } finally { await client.query("ROLLBACK TO SAVEPOINT assertion"); await client.query("RELEASE SAVEPOINT assertion"); }
    }
    await rejected('UPDATE "User" SET "moderationVersion" = -1 WHERE "id" = $1', [reporter]);
    await rejected(insert, [randomUUID(), `R-${randomUUID()}`, reporter, store]);
    for (const [field, value] of [["description", "replacement"], ["reason", "SPAM"], ["publicNumber", "R-rewritten"]])
      await rejected(`UPDATE "ModerationReport" SET "${field}" = $2 WHERE "id" = $1`, [report, value]);
    await rejected('UPDATE "ModerationReport" SET "reporterUserId" = $2 WHERE "id" = $1', [report, owner]);
    await rejected('UPDATE "ModerationReport" SET "status" = \'UNDER_REVIEW\', "assignedAdminId" = $2 WHERE "id" = $1', [report, admin]);
    await client.query('UPDATE "ModerationReport" SET "status" = \'UNDER_REVIEW\', "assignedAdminId" = $2, "version" = 1 WHERE "id" = $1', [report, admin]);
    await rejected('UPDATE "ModerationReport" SET "status" = \'OPEN\', "assignedAdminId" = NULL, "version" = 2 WHERE "id" = $1', [report]);
    await rejected('UPDATE "ModerationReport" SET "status" = \'RESOLVED\', "version" = 2, "resolutionAction" = \'NO_ACTION\', "resolutionReason" = \'Reason\', "resolvedAt" = now() WHERE "id" = $1', [report]);
    await rejected('UPDATE "ModerationReport" SET "status" = \'RESOLVED\', "version" = 2, "resolutionAction" = \'PRODUCT_BLOCKED\', "resolutionReason" = \'Reason\', "resolvedAt" = now() WHERE "id" = $1', [report]);
    await rejected('UPDATE "ModerationReport" SET "status" = \'REJECTED\', "version" = 2, "resolutionAction" = \'NO_ACTION\', "resolutionReason" = \'   \', "resolvedAt" = now() WHERE "id" = $1', [report]);
    await client.query('UPDATE "ModerationReport" SET "status" = \'REJECTED\', "version" = 2, "resolutionAction" = \'NO_ACTION\', "resolutionReason" = \'Reason\', "resolvedAt" = now() WHERE "id" = $1', [report]);
    await rejected('UPDATE "ModerationReport" SET "resolutionReason" = \'Rewritten\' WHERE "id" = $1', [report]);
    await rejected('DELETE FROM "ModerationReport" WHERE "id" = $1', [report]);
    const second = randomUUID(); await client.query(insert, [second, `R-${second}`, reporter, store]);
    await client.query('UPDATE "ModerationReport" SET "status" = \'RESOLVED\', "assignedAdminId" = $2, "version" = 1, "resolutionAction" = \'STORE_BLOCKED\', "resolutionReason" = \'Reason\', "resolvedAt" = now() WHERE "id" = $1', [second, admin]);
    const row = (await client.query('SELECT "status","version","description" FROM "ModerationReport" WHERE "id" = $1', [second])).rows[0];
    assert.deepEqual(row, { status: "RESOLVED", version: 1, description: "Original submitted content" });
  } finally { await client.query("ROLLBACK"); await client.end(); }
});
