import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, describe, test } from "node:test";
import type { PoolClient } from "pg";
import { capturePayment, createPendingCheckout, type CheckoutFixture, type OrderFixture } from "./helpers/commerce-fixtures.js";
import { poolForTests, withRollback } from "./helpers/db-fixtures.js";

// Explicit dedicated-test-database opt-in; never fall back to DATABASE_URL.
const target = process.env.DATABASE_TEST_URL;
if (target) assert.match(new URL(target).pathname, /(?:^|[_/-])test(?:ing)?(?:$|[_-])/i);
const pool = poolForTests();
after(async () => { await pool?.end(); });

async function rejected(client: PoolClient, action: () => Promise<unknown>, constraint?: string, code = "23514") {
  await client.query("SAVEPOINT rejected_review_write");
  try {
    await assert.rejects(async () => {
      await action();
      await client.query("SET CONSTRAINTS ALL IMMEDIATE");
    }, (error: unknown) => {
      const failure = error as { code?: string; constraint?: string; message?: string };
      assert.equal(failure.code, code, failure.message);
      if (constraint) assert.equal(failure.constraint, constraint, failure.message);
      return true;
    });
  } finally {
    await client.query("ROLLBACK TO SAVEPOINT rejected_review_write");
    await client.query("RELEASE SAVEPOINT rejected_review_write");
  }
}

async function settled(client: PoolClient, checkout: CheckoutFixture, status: "COMPLETED" | "REFUNDED") {
  // Database fixtures construct coherent financial facts directly. The HTTP
  // transition graph, audit and notifications are covered by service tests.
  for (const order of checkout.orders) {
    await client.query(`UPDATE "StoreOrder" SET "status"=$2::"StoreOrderStatus",
      "completedAt"=CASE WHEN $2='COMPLETED' THEN now() ELSE "completedAt" END,
      "refundedAt"=CASE WHEN $2='REFUNDED' THEN now() ELSE "refundedAt" END WHERE "id"=$1`, [order.orderId, status]);
    await client.query(`UPDATE "PaymentAllocation" SET "status"=$2::"PaymentAllocationStatus",
      "releasedAt"=CASE WHEN $2='RELEASED' THEN now() ELSE "releasedAt" END,
      "refundedAt"=CASE WHEN $2='REFUNDED' THEN now() ELSE "refundedAt" END WHERE "id"=$1`,
    [order.allocationId, status === "COMPLETED" ? "RELEASED" : "REFUNDED"]);
  }
  await client.query(`UPDATE "Payment" SET "status"=$2::"PaymentStatus" WHERE "id"=$1`,
    [checkout.paymentId, status === "COMPLETED" ? "PAID" : "REFUNDED"]);
  await client.query("SET CONSTRAINTS ALL IMMEDIATE");
  await client.query("SET CONSTRAINTS ALL DEFERRED");
}

async function fixture(client: PoolClient, count = 1) {
  const checkout = await createPendingCheckout(client, count);
  await capturePayment(client, checkout);
  await settled(client, checkout, "COMPLETED");
  return { checkout, order: checkout.orders[0]! };
}

type ProductInput = { userId: string; productId: string; itemId: string };
async function productReview(client: PoolClient, checkout: CheckoutFixture, order: OrderFixture, input: Partial<ProductInput> = {}) {
  const id = randomUUID();
  await client.query(`INSERT INTO "ProductReview" ("id","userId","productId","verifiedOrderItemId","rating","comment","updatedAt")
    VALUES ($1,$2,$3,$4,4,'Original product feedback',now())`,
  [id, input.userId ?? checkout.buyerId, input.productId ?? order.productId, input.itemId ?? order.itemId]);
  return id;
}

type StoreInput = { userId: string; storeId: string; orderId: string };
async function storeReview(client: PoolClient, checkout: CheckoutFixture, order: OrderFixture, input: Partial<StoreInput> = {}) {
  const id = randomUUID();
  await client.query(`INSERT INTO "StoreReview"
    ("id","userId","storeId","storeOrderId","overallRating","communicationRating","processingSpeedRating","serviceRating","comment","updatedAt")
    VALUES ($1,$2,$3,$4,5,4,3,2,'Original store feedback',now())`,
  [id, input.userId ?? checkout.buyerId, input.storeId ?? order.storeId, input.orderId ?? order.orderId]);
  return id;
}

type ReplyInput = { storeId?: string; authorId?: string; productReviewId?: string | null; storeReviewId?: string | null };
async function reply(client: PoolClient, order: OrderFixture, input: ReplyInput) {
  const id = randomUUID();
  await client.query(`INSERT INTO "ReviewReply"
    ("id","storeId","repliedByUserId","productReviewId","storeReviewId","content","updatedAt")
    VALUES ($1,$2,$3,$4,$5,'Official reply',now())`,
  [id, input.storeId ?? order.storeId, input.authorId ?? order.userId, input.productReviewId ?? null, input.storeReviewId ?? null]);
  return id;
}

describe("reviews schema: verified provenance and permanent review slots below HTTP", { skip: !pool }, () => {
  test("all review rows default to version zero and retain nonnegative/rating bounds", async () => withRollback(pool!, async client => {
    const { checkout, order } = await fixture(client);
    const productId = await productReview(client, checkout, order);
    const storeId = await storeReview(client, checkout, order);
    const replyId = await reply(client, order, { productReviewId: productId });
    for (const [table, id] of [["ProductReview", productId], ["StoreReview", storeId], ["ReviewReply", replyId]] as const) {
      const { rows } = await client.query(`SELECT "version" FROM "${table}" WHERE "id"=$1`, [id]);
      assert.equal(rows[0].version, 0);
      await rejected(client, () => client.query(`UPDATE "${table}" SET "version"=-1 WHERE "id"=$1`, [id]), `${table}_version_check`);
    }
    for (const rating of [0, 6]) {
      await rejected(client, () => client.query(`UPDATE "ProductReview" SET "rating"=$2 WHERE "id"=$1`, [productId, rating]), "ProductReview_rating_check");
      for (const field of ["overallRating", "communicationRating", "processingSpeedRating", "serviceRating"]) {
        await rejected(client, () => client.query(`UPDATE "StoreReview" SET "${field}"=$2 WHERE "id"=$1`, [storeId, rating]), "StoreReview_ratings_check");
      }
    }
    await client.query("SET CONSTRAINTS ALL IMMEDIATE");
  }));

  test("creation joins the actual item/product, buyer and order/store", async () => withRollback(pool!, async client => {
    const { checkout, order } = await fixture(client, 2), other = checkout.orders[1]!;
    for (const input of [{ userId: order.userId }, { productId: other.productId }, { itemId: other.itemId }, { itemId: randomUUID() }]) {
      await rejected(client, () => productReview(client, checkout, order, input), "ProductReview_verified_eligibility");
    }
    for (const input of [{ userId: order.userId }, { storeId: other.storeId }, { orderId: other.orderId }, { orderId: randomUUID() }]) {
      await rejected(client, () => storeReview(client, checkout, order, input), "StoreReview_verified_eligibility");
    }
    await productReview(client, checkout, order);
    await storeReview(client, checkout, order);
    await client.query("SET CONSTRAINTS ALL IMMEDIATE");
  }));

  test("only COMPLETED buys product eligibility; refunded allocation alone never qualifies a CANCELLED order", async () => withRollback(pool!, async client => {
    const checkout = await createPendingCheckout(client, 1), order = checkout.orders[0]!;
    await rejected(client, () => productReview(client, checkout, order), "ProductReview_verified_eligibility");
    await capturePayment(client, checkout);
    for (const status of ["PAID", "SHIPPED", "CANCELLED"] as const) {
      await client.query(`UPDATE "StoreOrder" SET "status"=$2::"StoreOrderStatus" WHERE "id"=$1`, [order.orderId, status]);
      await rejected(client, () => productReview(client, checkout, order), "ProductReview_verified_eligibility");
      await rejected(client, () => storeReview(client, checkout, order), "StoreReview_verified_eligibility");
    }
    await client.query(`UPDATE "PaymentAllocation" SET "status"='REFUNDED',"refundedAt"=now() WHERE "id"=$1`, [order.allocationId]);
    await client.query(`UPDATE "Payment" SET "status"='REFUNDED' WHERE "id"=$1`, [checkout.paymentId]);
    await client.query("SET CONSTRAINTS ALL IMMEDIATE");
    await rejected(client, () => productReview(client, checkout, order), "ProductReview_verified_eligibility");
    await rejected(client, () => storeReview(client, checkout, order), "StoreReview_verified_eligibility");
    await settled(client, checkout, "REFUNDED");
    await rejected(client, () => productReview(client, checkout, order), "ProductReview_verified_eligibility");
    await storeReview(client, checkout, order);
    await client.query("SET CONSTRAINTS ALL IMMEDIATE");
  }));

  test("historical reviews still accept legitimate edits/moderation after refund and account/target blocking", async () => withRollback(pool!, async client => {
    const { checkout, order } = await fixture(client);
    const productId = await productReview(client, checkout, order), storeId = await storeReview(client, checkout, order);
    await settled(client, checkout, "REFUNDED");
    await client.query(`UPDATE "User" SET "status"='BLOCKED' WHERE "id"=$1`, [checkout.buyerId]);
    await client.query(`UPDATE "Store" SET "status"='BLOCKED' WHERE "id"=$1`, [order.storeId]);
    await client.query(`UPDATE "Product" SET "publicationStatus"='ARCHIVED' WHERE "id"=$1`, [order.productId]);
    // SQL preserves history; current actor authorization remains a service check.
    for (const [table, id] of [["ProductReview", productId], ["StoreReview", storeId]] as const) {
      await client.query(`UPDATE "${table}" SET "status"='HIDDEN',"version"="version"+1 WHERE "id"=$1`, [id]);
      await client.query(`UPDATE "${table}" SET "comment"='Author clarification',"editedAt"=now(),"version"="version"+1 WHERE "id"=$1`, [id]);
      const { rows } = await client.query(`SELECT "status","moderatedAt","version" FROM "${table}" WHERE "id"=$1`, [id]);
      assert.equal(rows[0].status, "HIDDEN");
      assert.equal(rows[0].moderatedAt, null, "legacy rows need no invented moderation timestamp");
      assert.equal(rows[0].version, 2);
    }
    await client.query("SET CONSTRAINTS ALL IMMEDIATE");
  }));

  test("review identities and original verified basis cannot be replaced", async () => withRollback(pool!, async client => {
    const { checkout, order } = await fixture(client, 2), other = checkout.orders[1]!;
    const productId = await productReview(client, checkout, order), storeId = await storeReview(client, checkout, order);
    for (const [table, id, values] of [
      ["ProductReview", productId, { id: randomUUID(), userId: other.userId, productId: other.productId, verifiedOrderItemId: other.itemId }],
      ["StoreReview", storeId, { id: randomUUID(), userId: other.userId, storeId: other.storeId, storeOrderId: other.orderId }],
    ] as const) {
      for (const [field, value] of Object.entries(values)) {
        await rejected(client, () => client.query(`UPDATE "${table}" SET "${field}"=$2 WHERE "id"=$1`, [id, value]), `${table}_verified_identity`);
      }
      await rejected(client, () => client.query(`UPDATE "${table}" SET "createdAt"="createdAt"+interval '1 second' WHERE "id"=$1`, [id]), `${table}_verified_identity`);
      await rejected(client, () => client.query(`DELETE FROM "${table}" WHERE "id"=$1`, [id]));
    }
    await client.query("SET CONSTRAINTS ALL IMMEDIATE");
  }));

  test("hidden/deleted slots survive, including another verified item for the same product", async () => withRollback(pool!, async client => {
    const checkout = await createPendingCheckout(client, 1), order = checkout.orders[0]!, secondItemId = randomUUID();
    // Split the unpaid order's unchanged total into two items for one Product.
    await client.query(`UPDATE "OrderItem" SET "regularUnitPriceMinor"=5,"unitPriceMinor"=5,"lineTotalMinor"=5 WHERE "id"=$1`, [order.itemId]);
    await client.query(`INSERT INTO "OrderItem"
      ("id","storeOrderId","storeId","productId","productName","productSlug","sku","regularUnitPriceMinor","unitPriceMinor","discountMinor","quantity","lineTotalMinor")
      SELECT $2,"storeOrderId","storeId","productId","productName","productSlug","sku",5,5,0,1,5 FROM "OrderItem" WHERE "id"=$1`, [order.itemId, secondItemId]);
    await capturePayment(client, checkout);
    await settled(client, checkout, "COMPLETED");
    const productId = await productReview(client, checkout, order), storeId = await storeReview(client, checkout, order);
    for (const status of ["HIDDEN", "USER_DELETED"] as const) {
      await client.query(`UPDATE "ProductReview" SET "status"=$2::"ReviewStatus","version"="version"+1 WHERE "id"=$1`, [productId, status]);
      await client.query(`UPDATE "StoreReview" SET "status"=$2::"ReviewStatus","version"="version"+1 WHERE "id"=$1`, [storeId, status]);
      await rejected(client, () => productReview(client, checkout, order, { itemId: secondItemId }), "ProductReview_userId_productId_key", "23505");
      await rejected(client, () => storeReview(client, checkout, order), undefined, "23505");
    }
    for (const [table, id] of [["ProductReview", productId], ["StoreReview", storeId]] as const) {
      await rejected(client, () => client.query(`UPDATE "${table}" SET "status"='PUBLISHED' WHERE "id"=$1`, [id]), `${table}_deleted_terminal`);
      await rejected(client, () => client.query(`UPDATE "${table}" SET "comment"='Overwritten' WHERE "id"=$1`, [id]), `${table}_deleted_terminal`);
    }
    await client.query("SET CONSTRAINTS ALL IMMEDIATE");
  }));

  test("official reply XOR, current parent store/owner and lifetime slot are enforced", async () => withRollback(pool!, async client => {
    const { checkout, order } = await fixture(client, 2), other = checkout.orders[1]!;
    const productId = await productReview(client, checkout, order), storeId = await storeReview(client, checkout, order);
    await rejected(client, () => reply(client, order, {}), "ReviewReply_one_target_check");
    await rejected(client, () => reply(client, order, { productReviewId: productId, storeReviewId: storeId }), "ReviewReply_one_target_check");
    for (const input of [{ productReviewId: productId }, { storeReviewId: storeId }]) {
      await rejected(client, () => reply(client, other, input), "ReviewReply_parent_identity");
      await rejected(client, () => reply(client, order, { ...input, authorId: checkout.buyerId }), "ReviewReply_owner");
      const replyId = await reply(client, order, input);
      await client.query(`UPDATE "ReviewReply" SET "status"='HIDDEN',"version"=1 WHERE "id"=$1`, [replyId]);
      await rejected(client, () => reply(client, order, input), undefined, "23505");
      for (const [field, value] of Object.entries({ id: randomUUID(), storeId: other.storeId, repliedByUserId: other.userId })) {
        await rejected(client, () => client.query(`UPDATE "ReviewReply" SET "${field}"=$2 WHERE "id"=$1`, [replyId, value]), "ReviewReply_parent_identity");
      }
      await rejected(client, () => client.query(`UPDATE "ReviewReply" SET "productReviewId"=$2,"storeReviewId"=$3 WHERE "id"=$1`,
        [replyId, input.productReviewId ? null : productId, input.storeReviewId ? null : storeId]), "ReviewReply_parent_identity");
      await rejected(client, () => client.query(`UPDATE "ReviewReply" SET "createdAt"="createdAt"+interval '1 second' WHERE "id"=$1`, [replyId]), "ReviewReply_parent_identity");
      await rejected(client, () => client.query(`DELETE FROM "ReviewReply" WHERE "id"=$1`, [replyId]));
    }
    await client.query("SET CONSTRAINTS ALL IMMEDIATE");
  }));

  test("reply creation/edit/restore needs published parent; suppression preserves independent reply state", async () => withRollback(pool!, async client => {
    const { checkout, order } = await fixture(client);
    const productId = await productReview(client, checkout, order), storeId = await storeReview(client, checkout, order);
    const replyId = await reply(client, order, { productReviewId: productId });
    await client.query(`UPDATE "ProductReview" SET "status"='HIDDEN',"version"=1 WHERE "id"=$1`, [productId]);
    await client.query(`UPDATE "StoreReview" SET "status"='HIDDEN',"version"=1 WHERE "id"=$1`, [storeId]);
    await rejected(client, () => reply(client, order, { storeReviewId: storeId }), "ReviewReply_parent_published");
    const { rows } = await client.query(`SELECT "status","version" FROM "ReviewReply" WHERE "id"=$1`, [replyId]);
    assert.deepEqual(rows[0], { status: "PUBLISHED", version: 0 });
    await rejected(client, () => client.query(`UPDATE "ReviewReply" SET "content"='Edited reply' WHERE "id"=$1`, [replyId]), "ReviewReply_parent_published");
    await client.query(`UPDATE "ReviewReply" SET "status"='HIDDEN',"version"=1 WHERE "id"=$1`, [replyId]);
    await rejected(client, () => client.query(`UPDATE "ReviewReply" SET "status"='PUBLISHED' WHERE "id"=$1`, [replyId]), "ReviewReply_parent_published");
    await client.query(`UPDATE "ProductReview" SET "status"='PUBLISHED',"version"=2 WHERE "id"=$1`, [productId]);
    await client.query(`UPDATE "User" SET "role"='ADMIN' WHERE "id"=$1`, [order.userId]);
    await client.query(`UPDATE "ReviewReply" SET "content"='Hidden author clarification',"editedAt"=now(),"version"=2 WHERE "id"=$1`, [replyId]);
    const hidden = await client.query(`SELECT "status" FROM "ReviewReply" WHERE "id"=$1`, [replyId]);
    assert.equal(hidden.rows[0].status, "HIDDEN");
    await client.query(`UPDATE "ReviewReply" SET "status"='PUBLISHED',"version"=3 WHERE "id"=$1`, [replyId]);
    await client.query(`UPDATE "ProductReview" SET "status"='USER_DELETED',"version"=3 WHERE "id"=$1`, [productId]);
    await client.query(`UPDATE "ReviewReply" SET "status"='HIDDEN',"version"=4 WHERE "id"=$1`, [replyId]);
    await rejected(client, () => client.query(`UPDATE "ReviewReply" SET "status"='PUBLISHED' WHERE "id"=$1`, [replyId]), "ReviewReply_parent_published");
    await client.query("SET CONSTRAINTS ALL IMMEDIATE");
  }));
});
