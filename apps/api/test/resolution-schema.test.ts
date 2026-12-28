import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, describe, test } from "node:test";
import type { PoolClient } from "pg";
import { capturePayment, createPendingCheckout, type CheckoutFixture, type OrderFixture } from "./helpers/commerce-fixtures.js";
import { createCatalogFixture, poolForTests, withRollback } from "./helpers/db-fixtures.js";

// Explicit dedicated-test-database opt-in; never fall back to DATABASE_URL.
const target = process.env.DATABASE_TEST_URL;
if (target) assert.match(new URL(target).pathname, /(?:^|[_/-])test(?:ing)?(?:$|[_-])/i);
const pool = poolForTests();
after(async () => { await pool?.end(); });

async function rejected(client: PoolClient, action: () => Promise<unknown>, code = "23514") {
  await client.query("SAVEPOINT rejected_resolution_write");
  try {
    await assert.rejects(async () => {
      await action();
      await client.query("SET CONSTRAINTS ALL IMMEDIATE");
    }, (error: unknown) => {
      const failure = error as { code?: string; message?: string };
      assert.equal(failure.code, code, failure.message);
      return true;
    });
  } finally {
    await client.query("ROLLBACK TO SAVEPOINT rejected_resolution_write");
    await client.query("RELEASE SAVEPOINT rejected_resolution_write");
  }
}

async function openDisputeFixture(client: PoolClient, checkout: CheckoutFixture, order: OrderFixture) {
  const disputeId = randomUUID();
  await client.query(`INSERT INTO "Shipment"
    ("id","storeOrderId","carrier","trackingNumber","status","shippedAt","updatedAt")
    VALUES ($1,$2,'DEMO_CARRIER',$3,'SHIPPED',now(),now())`, [randomUUID(), order.orderId, randomUUID()]);
  await client.query(`UPDATE "StoreOrder" SET "status"='DISPUTED',"shippedAt"=now(),"disputedAt"=now() WHERE "id"=$1`, [order.orderId]);
  await client.query(`UPDATE "PaymentAllocation" SET "status"='DISPUTED' WHERE "id"=$1`, [order.allocationId]);
  await client.query(`INSERT INTO "Dispute"
    ("id","storeOrderId","buyerId","storeId","openedByUserId","reason","description","updatedAt")
    VALUES ($1,$2,$3,$4,$3,'DAMAGED','Parcel arrived damaged',now())`,
  [disputeId, order.orderId, checkout.buyerId, order.storeId]);
  await client.query(`INSERT INTO "OrderStatusHistory"
    ("id","storeOrderId","fromStatus","toStatus","actorType","actorUserId")
    VALUES ($1,$2,'PAID','SHIPPED','STORE',$3),($4,$2,'SHIPPED','DISPUTED','BUYER',$5)`,
  [randomUUID(), order.orderId, order.userId, randomUUID(), checkout.buyerId]);
  await client.query(`INSERT INTO "PaymentAllocationStatusHistory"
    ("id","paymentAllocationId","fromStatus","toStatus","actorType","actorUserId")
    VALUES ($1,$2,'HELD','DISPUTED','BUYER',$3)`, [randomUUID(), order.allocationId, checkout.buyerId]);
  return { disputeId, buyerId: checkout.buyerId, sellerId: order.userId, productId: order.productId };
}

async function fixture(client: PoolClient, orderCount = 1) {
  const checkout = await createPendingCheckout(client, orderCount);
  await capturePayment(client, checkout);
  const disputes = [];
  for (const order of checkout.orders) disputes.push(await openDisputeFixture(client, checkout, order));
  await client.query("SET CONSTRAINTS ALL IMMEDIATE");
  // Subsequent catalog fixtures need to create their Product and SKU atomically.
  await client.query("SET CONSTRAINTS ALL DEFERRED");
  return { checkout, disputes, dispute: disputes[0]! };
}

type UploadInput = {
  ownerUserId: string;
  productId?: string | null;
  disputeId?: string | null;
  purpose?: string;
  storageKey?: string;
  mimeType?: string;
  sizeBytes?: number;
  width?: number;
  height?: number;
  sha256?: string;
};
async function upload(client: PoolClient, input: UploadInput) {
  const id = randomUUID(), storageKey = input.storageKey ?? `${randomUUID()}.webp`;
  await client.query(`INSERT INTO "UploadedFile"
    ("id","ownerUserId","productId","disputeId","purpose","storageKey","mimeType","sizeBytes","width","height","sha256")
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
  [id, input.ownerUserId, input.productId ?? null, input.disputeId ?? null, input.purpose ?? "PRODUCT", storageKey,
    input.mimeType ?? "image/webp", input.sizeBytes ?? 120, input.width ?? 40, input.height ?? 30, input.sha256 ?? "a".repeat(64)]);
  return { id, storageKey };
}

type EvidenceInput = {
  disputeId: string;
  uploadedByUserId: string;
  uploadedFileId?: string | null;
  storageKey?: string | null;
  description?: string | null;
  imageUrl?: string | null;
  messageId?: string | null;
};
async function evidence(client: PoolClient, input: EvidenceInput) {
  const id = randomUUID();
  await client.query(`INSERT INTO "DisputeEvidence"
    ("id","disputeId","uploadedByUserId","uploadedFileId","storageKey","description","imageUrl","messageId")
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`, [id, input.disputeId, input.uploadedByUserId, input.uploadedFileId ?? null,
    input.storageKey ?? null, input.description ?? null, input.imageUrl ?? null, input.messageId ?? null]);
  return id;
}

describe("resolution schema: verified private evidence below HTTP", { skip: !pool }, () => {
  test("existing PRODUCT registration and canonical ProductImage attachment remain valid", async () => withRollback(pool!, async client => {
    const product = await createCatalogFixture(client);
    const file = await upload(client, { ownerUserId: product.userId, productId: product.productId });
    await client.query(`INSERT INTO "ProductImage"
      ("id","productId","uploadedFileId","url","storageKey","position") VALUES ($1,$2,$3,$4,$5,0)`,
    [randomUUID(), product.productId, file.id, `/api/v1/media/${file.id}`, file.storageKey]);
    const { rows } = await client.query(`SELECT "purpose","productId","disputeId" FROM "UploadedFile" WHERE "id"=$1`, [file.id]);
    assert.deepEqual(rows[0], { purpose: "PRODUCT", productId: product.productId, disputeId: null });
    await client.query("SET CONSTRAINTS ALL IMMEDIATE");
  }));

  test("buyer and store owner can register private images and attach image or text evidence", async () => withRollback(pool!, async client => {
    const { dispute } = await fixture(client);
    // Paid-obligation identity is independent of current account/store visibility.
    await client.query(`UPDATE "User" SET "status"='BLOCKED' WHERE "id"=ANY($1::uuid[])`, [[dispute.buyerId, dispute.sellerId]]);
    const ids = [];
    for (const actorId of [dispute.buyerId, dispute.sellerId]) {
      const file = await upload(client, { ownerUserId: actorId, disputeId: dispute.disputeId, purpose: "DISPUTE_EVIDENCE" });
      ids.push(await evidence(client, { disputeId: dispute.disputeId, uploadedByUserId: actorId,
        uploadedFileId: file.id, storageKey: file.storageKey }));
      ids.push(await evidence(client, { disputeId: dispute.disputeId, uploadedByUserId: actorId, description: "The packaging was damaged." }));
    }
    const { rows } = await client.query(`SELECT count(*)::int AS total,
      count("uploadedFileId")::int AS images,count("imageUrl")::int AS "externalUrls",count("messageId")::int AS messages
      FROM "DisputeEvidence" WHERE "id"=ANY($1::uuid[])`, [ids]);
    assert.deepEqual(rows[0], { total: 4, images: 2, externalUrls: 0, messages: 0 });
    await client.query("SET CONSTRAINTS ALL IMMEDIATE");
  }));

  test("upload scope is exclusive and only its product owner or dispute participants may register", async () => withRollback(pool!, async client => {
    const { dispute } = await fixture(client);
    const foreign = await createCatalogFixture(client);
    await client.query(`UPDATE "User" SET "role"='ADMIN' WHERE "id"=$1`, [foreign.userId]);
    await client.query("SET CONSTRAINTS ALL IMMEDIATE");
    const invalid: UploadInput[] = [
      { ownerUserId: dispute.sellerId, productId: dispute.productId, disputeId: dispute.disputeId },
      { ownerUserId: dispute.sellerId, productId: dispute.productId, disputeId: dispute.disputeId, purpose: "DISPUTE_EVIDENCE" },
      { ownerUserId: dispute.sellerId, purpose: "PRODUCT" },
      { ownerUserId: dispute.buyerId, purpose: "DISPUTE_EVIDENCE" },
      { ownerUserId: dispute.sellerId, productId: dispute.productId, purpose: "OTHER" },
      { ownerUserId: foreign.userId, productId: dispute.productId },
      { ownerUserId: dispute.buyerId, productId: dispute.productId },
      { ownerUserId: foreign.userId, disputeId: dispute.disputeId, purpose: "DISPUTE_EVIDENCE" },
      { ownerUserId: dispute.buyerId, disputeId: randomUUID(), purpose: "DISPUTE_EVIDENCE" },
    ];
    for (const input of invalid) await rejected(client, () => upload(client, input));
    await rejected(client, () => evidence(client, { disputeId: dispute.disputeId, uploadedByUserId: foreign.userId, description: "Foreign admin cannot submit as a participant." }));
    const { rows } = await client.query(`SELECT count(*)::int AS count FROM "UploadedFile" WHERE "disputeId"=$1`, [dispute.disputeId]);
    assert.equal(rows[0].count, 0);
  }));

  test("a dispute cannot be retargeted, deleted or have its original complaint rewritten", async () => withRollback(pool!, async client => {
    const { checkout, dispute, disputes } = await fixture(client, 2);
    const file = await upload(client, { ownerUserId: dispute.buyerId, disputeId: dispute.disputeId, purpose: "DISPUTE_EVIDENCE" });
    await evidence(client, { disputeId: dispute.disputeId, uploadedByUserId: dispute.buyerId,
      uploadedFileId: file.id, storageKey: file.storageKey });
    const changes: [string, unknown][] = [
      ['"id"', randomUUID()], ['"publicNumber"', "1"], ['"storeOrderId"', checkout.orders[1]!.orderId],
      ['"storeId"', checkout.orders[1]!.storeId], ['"buyerId"', dispute.sellerId],
      ['"openedByUserId"', dispute.sellerId], ['"openedAt"', new Date(0)], ['"createdAt"', new Date(0)],
      ['"reason"', "WRONG_ITEM"], ['"description"', "Rewritten original complaint"],
    ];
    // Guarantee that the public-number mutation differs even on a fresh database.
    const original = await client.query(`SELECT "publicNumber" FROM "Dispute" WHERE "id"=$1`, [dispute.disputeId]);
    changes[1] = ['"publicNumber"', (BigInt(original.rows[0].publicNumber) + 1n).toString()];
    for (const [column, value] of changes) {
      await rejected(client, () => client.query(`UPDATE "Dispute" SET ${column}=$2 WHERE "id"=$1`, [dispute.disputeId, value]));
    }
    await rejected(client, () => client.query(`DELETE FROM "Dispute" WHERE "id"=$1`, [dispute.disputeId]));
    // The historical-complaint guard also applies before any uploads/evidence exist.
    await rejected(client, () => client.query(`DELETE FROM "Dispute" WHERE "id"=$1`, [disputes[1]!.disputeId]));
    const { rows } = await client.query(`SELECT d."buyerId",d."storeId",d."reason",d."description",u."disputeId"
      FROM "Dispute" d JOIN "UploadedFile" u ON u."disputeId"=d."id" WHERE u."id"=$1`, [file.id]);
    assert.deepEqual(rows[0], { buyerId: dispute.buyerId, storeId: checkout.orders[0]!.storeId,
      reason: "DAMAGED", description: "Parcel arrived damaged", disputeId: dispute.disputeId });
  }));

  test("dispute assignment and a valid resolution remain writable without rewriting the complaint", async () => withRollback(pool!, async client => {
    const { dispute } = await fixture(client);
    const admin = await createCatalogFixture(client);
    await client.query(`UPDATE "User" SET "role"='ADMIN' WHERE "id"=$1`, [admin.userId]);
    await client.query(`UPDATE "Dispute" SET "assignedAdminId"=$2,"status"='UNDER_REVIEW',
      "version"="version"+1,"updatedAt"=now() WHERE "id"=$1`, [dispute.disputeId, admin.userId]);
    const assigned = await client.query(`SELECT "assignedAdminId","status","version" FROM "Dispute" WHERE "id"=$1`, [dispute.disputeId]);
    assert.deepEqual(assigned.rows[0], { assignedAdminId: admin.userId, status: "UNDER_REVIEW", version: 1 });
    await client.query(`UPDATE "Dispute" SET "status"='RESOLVED',"decision"='STORE',"returnRequired"=false,
      "decisionReason"='Reviewed submitted evidence',"resolvedAt"=now(),"version"="version"+1,"updatedAt"=now()
      WHERE "id"=$1`, [dispute.disputeId]);
    const resolved = await client.query(`SELECT "status","decision","returnRequired","decisionReason", "version",
      "resolvedAt" IS NOT NULL AS resolved,"reason","description" FROM "Dispute" WHERE "id"=$1`, [dispute.disputeId]);
    assert.deepEqual(resolved.rows[0], { status: "RESOLVED", decision: "STORE", returnRequired: false,
      decisionReason: "Reviewed submitted evidence", version: 2, resolved: true,
      reason: "DAMAGED", description: "Parcel arrived damaged" });
    await client.query("SET CONSTRAINTS ALL IMMEDIATE");
  }));

  test("both upload scopes retain safe key, normalized WebP, dimensions, size and digest checks", async () => withRollback(pool!, async client => {
    const { dispute } = await fixture(client);
    const scopes: UploadInput[] = [
      { ownerUserId: dispute.sellerId, productId: dispute.productId },
      { ownerUserId: dispute.buyerId, disputeId: dispute.disputeId, purpose: "DISPUTE_EVIDENCE" },
    ];
    const invalidMetadata: Partial<UploadInput>[] = [
      { storageKey: "../private.webp" }, { storageKey: "https://external.invalid/image.webp" },
      { mimeType: "image/png" }, { sizeBytes: 0 }, { sizeBytes: 5242881 },
      { width: 0 }, { width: 3201 }, { height: 0 }, { height: 3201 }, { sha256: "z".repeat(64) },
    ];
    for (const scope of scopes) for (const metadata of invalidMetadata) {
      await rejected(client, () => upload(client, { ...scope, ...metadata }));
    }
  }));

  test("new evidence requires the same uploader, dispute, exact safe key and a live evidence upload", async () => withRollback(pool!, async client => {
    const { dispute, disputes } = await fixture(client, 2);
    const buyerFile = await upload(client, { ownerUserId: dispute.buyerId, disputeId: dispute.disputeId, purpose: "DISPUTE_EVIDENCE" });
    const productFile = await upload(client, { ownerUserId: dispute.sellerId, productId: dispute.productId });
    const base = { disputeId: dispute.disputeId, uploadedByUserId: dispute.buyerId, uploadedFileId: buyerFile.id, storageKey: buyerFile.storageKey };
    const invalid: EvidenceInput[] = [
      { ...base, disputeId: disputes[1]!.disputeId }, // Same buyer, different dispute.
      { ...base, uploadedByUserId: dispute.sellerId }, // Legitimate party, wrong upload owner.
      { ...base, uploadedByUserId: dispute.sellerId, uploadedFileId: productFile.id, storageKey: productFile.storageKey },
      { ...base, uploadedFileId: randomUUID() },
      { ...base, storageKey: `${randomUUID()}.webp` }, { ...base, storageKey: null },
      { ...base, imageUrl: `/api/v1/media/${buyerFile.id}` },
      { ...base, uploadedFileId: null },
      { disputeId: dispute.disputeId, uploadedByUserId: dispute.buyerId, imageUrl: "https://unverified.invalid/evidence.webp" },
      { disputeId: dispute.disputeId, uploadedByUserId: dispute.buyerId, description: "No authorized chat linkage", messageId: randomUUID() },
      { disputeId: dispute.disputeId, uploadedByUserId: dispute.buyerId, description: "   " },
    ];
    for (const input of invalid) await rejected(client, () => evidence(client, input));
    await evidence(client, base);
    await rejected(client, () => evidence(client, base), "23505");
    const { rows } = await client.query(`SELECT count(*)::int AS count FROM "DisputeEvidence" WHERE "disputeId"=$1`, [dispute.disputeId]);
    assert.equal(rows[0].count, 1);
  }));

  test("a seller-owned evidence image cannot become a public ProductImage", async () => withRollback(pool!, async client => {
    const { dispute } = await fixture(client);
    const file = await upload(client, { ownerUserId: dispute.sellerId, disputeId: dispute.disputeId, purpose: "DISPUTE_EVIDENCE" });
    await rejected(client, () => client.query(`INSERT INTO "ProductImage"
      ("id","productId","uploadedFileId","url","storageKey","position") VALUES ($1,$2,$3,$4,$5,0)`,
    [randomUUID(), dispute.productId, file.id, `/api/v1/media/${file.id}`, file.storageKey]));
    const valid = await upload(client, { ownerUserId: dispute.sellerId, productId: dispute.productId });
    const imageId = randomUUID();
    await client.query(`INSERT INTO "ProductImage"
      ("id","productId","uploadedFileId","url","storageKey","position") VALUES ($1,$2,$3,$4,$5,0)`,
    [imageId, dispute.productId, valid.id, `/api/v1/media/${valid.id}`, valid.storageKey]);
    await rejected(client, () => client.query(`UPDATE "ProductImage" SET "uploadedFileId"=$2,"url"=$3,"storageKey"=$4 WHERE "id"=$1`,
      [imageId, file.id, `/api/v1/media/${file.id}`, file.storageKey]));
  }));

  test("evidence content, uploader, scope and upload link are append-only", async () => withRollback(pool!, async client => {
    const { dispute, disputes } = await fixture(client, 2);
    const file = await upload(client, { ownerUserId: dispute.buyerId, disputeId: dispute.disputeId, purpose: "DISPUTE_EVIDENCE" });
    const otherFile = await upload(client, { ownerUserId: dispute.buyerId, disputeId: dispute.disputeId, purpose: "DISPUTE_EVIDENCE" });
    const id = await evidence(client, { disputeId: dispute.disputeId, uploadedByUserId: dispute.buyerId,
      uploadedFileId: file.id, storageKey: file.storageKey, description: "Original evidence" });
    const changes: [string, unknown][] = [
      ['"description"', "Rewritten evidence"], ['"uploadedByUserId"', dispute.sellerId],
      ['"disputeId"', disputes[1]!.disputeId], ['"uploadedFileId"', otherFile.id],
      ['"uploadedFileId"', null], ['"storageKey"', otherFile.storageKey],
      ['"imageUrl"', "https://unverified.invalid/replacement.webp"], ['"createdAt"', new Date(0)],
    ];
    for (const [column, value] of changes) {
      await rejected(client, () => client.query(`UPDATE "DisputeEvidence" SET ${column}=$2 WHERE "id"=$1`, [id, value]));
    }
    await rejected(client, () => client.query(`DELETE FROM "DisputeEvidence" WHERE "id"=$1`, [id]));
    const { rows } = await client.query(`SELECT "description","uploadedFileId","storageKey" FROM "DisputeEvidence" WHERE "id"=$1`, [id]);
    assert.deepEqual(rows[0], { description: "Original evidence", uploadedFileId: file.id, storageKey: file.storageKey });
  }));

  test("upload metadata and deletion remain immutable; tombstones block new attachment and retain history", async () => withRollback(pool!, async client => {
    const { dispute, disputes } = await fixture(client, 2);
    const staged = await upload(client, { ownerUserId: dispute.buyerId, disputeId: dispute.disputeId, purpose: "DISPUTE_EVIDENCE" });
    const attached = await upload(client, { ownerUserId: dispute.sellerId, disputeId: dispute.disputeId, purpose: "DISPUTE_EVIDENCE" });
    const evidenceId = await evidence(client, { disputeId: dispute.disputeId, uploadedByUserId: dispute.sellerId,
      uploadedFileId: attached.id, storageKey: attached.storageKey });
    const changes: [string, unknown][] = [
      ['"ownerUserId"', dispute.sellerId], ['"disputeId"', disputes[1]!.disputeId],
      ['"productId"', dispute.productId], ['"purpose"', "PRODUCT"], ['"storageKey"', `${randomUUID()}.webp`],
      ['"sizeBytes"', 121], ['"width"', 41], ['"sha256"', "b".repeat(64)], ['"createdAt"', new Date(0)],
    ];
    for (const [column, value] of changes) {
      await rejected(client, () => client.query(`UPDATE "UploadedFile" SET ${column}=$2 WHERE "id"=$1`, [staged.id, value]));
    }
    for (const file of [staged, attached]) {
      await client.query(`UPDATE "UploadedFile" SET "deletedAt"=now() WHERE "id"=$1`, [file.id]);
      await rejected(client, () => client.query(`UPDATE "UploadedFile" SET "deletedAt"=NULL WHERE "id"=$1`, [file.id]));
      await rejected(client, () => client.query(`UPDATE "UploadedFile" SET "deletedAt"="deletedAt"+interval '1 second' WHERE "id"=$1`, [file.id]));
      await rejected(client, () => client.query(`DELETE FROM "UploadedFile" WHERE "id"=$1`, [file.id]));
    }
    await rejected(client, () => evidence(client, { disputeId: dispute.disputeId, uploadedByUserId: dispute.buyerId,
      uploadedFileId: staged.id, storageKey: staged.storageKey }));
    const { rows } = await client.query(`SELECT e."uploadedFileId",u."deletedAt" IS NOT NULL AS tombstoned
      FROM "DisputeEvidence" e JOIN "UploadedFile" u ON u."id"=e."uploadedFileId" WHERE e."id"=$1`, [evidenceId]);
    assert.deepEqual(rows[0], { uploadedFileId: attached.id, tombstoned: true });
  }));

  test("pre-registry evidence stays readable and immutable without permitting new unverified images", async () => withRollback(pool!, async client => {
    const { dispute } = await fixture(client);
    // Model rows written before Block 12: only the new INSERT guard is disabled,
    // transactionally, while all predecessor CHECKs and FKs remain active. This is
    // a compatibility fixture, not a substitute for incremental migration replay.
    await client.query(`ALTER TABLE "DisputeEvidence" DISABLE TRIGGER "DisputeEvidence_verified_upload"`);
    const legacyId = await evidence(client, { disputeId: dispute.disputeId, uploadedByUserId: dispute.buyerId,
      imageUrl: "https://legacy.invalid/evidence.jpg", storageKey: "old/unverified/key.jpg" });
    await client.query(`ALTER TABLE "DisputeEvidence" ENABLE TRIGGER "DisputeEvidence_verified_upload"`);
    const { rows } = await client.query(`SELECT "uploadedFileId","imageUrl","storageKey" FROM "DisputeEvidence" WHERE "id"=$1`, [legacyId]);
    assert.deepEqual(rows[0], { uploadedFileId: null, imageUrl: "https://legacy.invalid/evidence.jpg", storageKey: "old/unverified/key.jpg" });
    await rejected(client, () => client.query(`UPDATE "DisputeEvidence" SET "description"='Changed legacy evidence' WHERE "id"=$1`, [legacyId]));
    await rejected(client, () => client.query(`DELETE FROM "DisputeEvidence" WHERE "id"=$1`, [legacyId]));
    await rejected(client, () => evidence(client, { disputeId: dispute.disputeId, uploadedByUserId: dispute.buyerId,
      imageUrl: "https://legacy.invalid/evidence.jpg", storageKey: "old/unverified/key.jpg" }));
    await client.query("SET CONSTRAINTS ALL IMMEDIATE");
  }));
});
