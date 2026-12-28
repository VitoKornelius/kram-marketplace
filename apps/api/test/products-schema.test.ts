import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, describe, test } from "node:test";
import type { PoolClient } from "pg";
import { createCatalogFixture, poolForTests, withRollback } from "./helpers/db-fixtures.js";

const target = process.env.DATABASE_TEST_URL;
if (target) assert.match(new URL(target).pathname, /(?:^|[_/-])test(?:ing)?(?:$|[_-])/i);
const pool = poolForTests();
after(async () => { await pool?.end(); });
type Fixture = Awaited<ReturnType<typeof createCatalogFixture>>;

async function rejected(client: PoolClient, action: () => Promise<unknown>, code = "23514") {
  await client.query("SAVEPOINT rejected_write");
  await assert.rejects(action, { code });
  await client.query("ROLLBACK TO SAVEPOINT rejected_write");
  await client.query("RELEASE SAVEPOINT rejected_write");
}
async function upload(client: PoolClient, fixture: Fixture) {
  const id = randomUUID(), storageKey = `${randomUUID()}.webp`;
  await client.query(`INSERT INTO "UploadedFile"
    ("id","ownerUserId","productId","storageKey","mimeType","sizeBytes","width","height","sha256")
    VALUES ($1,$2,$3,$4,'image/webp',120,40,30,$5)`,
    [id, fixture.userId, fixture.productId, storageKey, "a".repeat(64)]);
  return { id, storageKey, url: `/api/v1/media/${id}` };
}

describe("product migration protects history, uploads and initial stock below HTTP", { skip: !pool }, () => {
  test("new and preexisting Product rows have a positive edit version", async () => withRollback(pool!, async client => {
    const fixture = await createCatalogFixture(client);
    const { rows } = await client.query('SELECT "version" FROM "Product" WHERE "id"=$1', [fixture.productId]);
    assert.equal(rows[0].version, 1);
    await rejected(client, () => client.query('UPDATE "Product" SET "version"=0 WHERE "id"=$1', [fixture.productId]));
    await client.query("SET CONSTRAINTS ALL IMMEDIATE");
  }));

  test("history requires actual owner/current target, preserves accepted reasons and is append-only", async () => withRollback(pool!, async client => {
    const fixture = await createCatalogFixture(client), other = await createCatalogFixture(client);
    const historyId = randomUUID();
    const write = (id: string, actorId: string, type: string, from: string | null, to: string, reason: string | null) =>
      client.query(`INSERT INTO "ProductStatusHistory"
        ("id","productId","actorUserId","actorType","fromStatus","toStatus","reason","requestId")
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`, [id, fixture.productId, actorId, type, from, to, reason, randomUUID()]);
    await write(historyId, fixture.userId, "OWNER", null, "DRAFT", null);
    await rejected(client, () => write(randomUUID(), other.userId, "OWNER", null, "DRAFT", null));
    await rejected(client, () => write(randomUUID(), fixture.userId, "OWNER", "DRAFT", "ACTIVE", null));
    await rejected(client, () => client.query('UPDATE "ProductStatusHistory" SET "reason"=$1 WHERE "id"=$2', ["Rewritten evidence", historyId]));
    await rejected(client, () => client.query('DELETE FROM "ProductStatusHistory" WHERE "id"=$1', [historyId]));
    await client.query('UPDATE "Product" SET "publicationStatus"=\'BLOCKED\',"blockedAt"=now(),"blockedReason"=$1 WHERE "id"=$2', ["Moderation fixture", fixture.productId]);
    await rejected(client, () => write(randomUUID(), other.userId, "ADMIN", "ACTIVE", "BLOCKED", "Moderation fixture"));
    await client.query('UPDATE "User" SET "role"=\'ADMIN\' WHERE "id"=$1', [other.userId]);
    await rejected(client, () => write(randomUUID(), other.userId, "ADMIN", "ACTIVE", "BLOCKED", null));
    await write(randomUUID(), other.userId, "ADMIN", "ACTIVE", "BLOCKED", "Moderation fixture");
    await client.query("SET CONSTRAINTS ALL IMMEDIATE");
  }));

  test("upload registry rejects a foreign owner and immutable verified metadata changes", async () => withRollback(pool!, async client => {
    const fixture = await createCatalogFixture(client), other = await createCatalogFixture(client);
    await rejected(client, () => client.query(`INSERT INTO "UploadedFile"
      ("id","ownerUserId","productId","storageKey","mimeType","sizeBytes","width","height","sha256")
      VALUES ($1,$2,$3,$4,'image/webp',120,40,30,$5)`,
      [randomUUID(), other.userId, fixture.productId, `${randomUUID()}.webp`, "b".repeat(64)]));
    const file = await upload(client, fixture);
    await rejected(client, () => client.query('UPDATE "UploadedFile" SET "storageKey"=$1 WHERE "id"=$2', [`${randomUUID()}.webp`, file.id]));
    await rejected(client, () => client.query('UPDATE "UploadedFile" SET "ownerUserId"=$1 WHERE "id"=$2', [other.userId, file.id]));
    await client.query('UPDATE "UploadedFile" SET "deletedAt"=now() WHERE "id"=$1', [file.id]);
    await rejected(client, () => client.query('UPDATE "UploadedFile" SET "deletedAt"=NULL WHERE "id"=$1', [file.id]));
    await rejected(client, () => client.query('DELETE FROM "UploadedFile" WHERE "id"=$1', [file.id]));
    await client.query("SET CONSTRAINTS ALL IMMEDIATE");
  }));

  test("image attachment requires its owned verified file and canonical delivery URL", async () => withRollback(pool!, async client => {
    const fixture = await createCatalogFixture(client), other = await createCatalogFixture(client);
    const file = await upload(client, fixture);
    const attach = (productId: string, uploadId: string | null, url: string, position = 0) => client.query(`INSERT INTO "ProductImage"
      ("id","productId","uploadedFileId","url","storageKey","position") VALUES ($1,$2,$3,$4,$5,$6)`,
      [randomUUID(), productId, uploadId, url, file.storageKey, position]);
    await rejected(client, () => attach(other.productId, file.id, file.url));
    await rejected(client, () => attach(fixture.productId, null, "https://unverified.invalid/photo.webp"));
    await rejected(client, () => attach(fixture.productId, file.id, "https://unverified.invalid/photo.webp"));
    await attach(fixture.productId, file.id, file.url);
    await rejected(client, () => attach(fixture.productId, file.id, file.url, 1), "23505");
    await rejected(client, () => client.query('UPDATE "ProductImage" SET "productId"=$1 WHERE "uploadedFileId"=$2', [other.productId, file.id]));
    const deleted = await upload(client, fixture);
    await client.query('UPDATE "UploadedFile" SET "deletedAt"=now() WHERE "id"=$1', [deleted.id]);
    await rejected(client, () => client.query(`INSERT INTO "ProductImage"
      ("id","productId","uploadedFileId","url","storageKey","position") VALUES ($1,$2,$3,$4,$5,1)`,
      [randomUUID(), fixture.productId, deleted.id, deleted.url, deleted.storageKey]));
    await client.query("SET CONSTRAINTS ALL IMMEDIATE");
  }));

  test("zero initial stock is recorded once even if another operation key is supplied", async () => withRollback(pool!, async client => {
    const fixture = await createCatalogFixture(client);
    await client.query('UPDATE "Product" SET "stockQuantity"=0 WHERE "id"=$1', [fixture.productId]);
    const opening = () => client.query(`INSERT INTO "InventoryMovement"
      ("id","storeId","productId","reason","quantityBefore","quantityDelta","quantityAfter","operationKey","actorUserId")
      VALUES ($1,$2,$3,'INITIAL_STOCK',0,0,0,$4,$5)`, [randomUUID(), fixture.storeId, fixture.productId, `opening:${randomUUID()}`, fixture.userId]);
    await opening();
    await rejected(client, opening, "23505");
    const { rows } = await client.query('SELECT count(*)::int AS count FROM "InventoryMovement" WHERE "productId"=$1', [fixture.productId]);
    assert.equal(rows[0].count, 1);
    await client.query("SET CONSTRAINTS ALL IMMEDIATE");
  }));
});
