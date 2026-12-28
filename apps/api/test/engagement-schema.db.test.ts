import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";
import type { PoolClient } from "pg";
import { createCatalogFixture, createUserStore, poolForTests, withRollback } from "./helpers/db-fixtures.js";
import { capturePayment, createPendingCheckout } from "./helpers/commerce-fixtures.js";

const pool = poolForTests();
const enabled = { skip: pool ? false : "Set DATABASE_TEST_URL to an isolated migrated test database" };
after(async () => { await pool?.end(); });

async function checkDeferred(client: PoolClient) {
  await client.query("SET CONSTRAINTS ALL IMMEDIATE");
  await client.query("SET CONSTRAINTS ALL DEFERRED");
}

async function expectConstraint(
  client: PoolClient, operation: () => Promise<unknown>, code: string, constraint?: string,
) {
  await client.query("SAVEPOINT invalid_engagement_write");
  try {
    await assert.rejects(operation, (error: unknown) =>
      error instanceof Error && "code" in error && error.code === code
      && (!constraint || ("constraint" in error && error.constraint === constraint)),
    );
  } finally {
    await client.query("ROLLBACK TO SAVEPOINT invalid_engagement_write");
    await client.query("RELEASE SAVEPOINT invalid_engagement_write");
  }
}

async function createMessageFixture(client: PoolClient) {
  const seller = await createUserStore(client);
  const buyer = await createUserStore(client);
  const conversationId = randomUUID();
  const messageId = randomUUID();
  await client.query(
    `INSERT INTO "Conversation" ("id", "buyerId", "storeId", "updatedAt")
     VALUES ($1, $2, $3, now())`,
    [conversationId, buyer.userId, seller.storeId],
  );
  await client.query(
    `INSERT INTO "Message" ("id", "conversationId", "senderType", "senderUserId", "type", "text")
     VALUES ($1, $2, 'BUYER', $3, 'USER_CONTENT', 'Original purchase question')`,
    [messageId, conversationId, buyer.userId],
  );
  await checkDeferred(client);
  return { conversationId, messageId, buyerId: buyer.userId, storeId: seller.storeId };
}

async function createComparableProduct(client: PoolClient, storeId: string, categoryId: string) {
  const productId = randomUUID();
  await client.query(
    `INSERT INTO "Product"
       ("id", "storeId", "categoryId", "name", "slug", "description", "priceMinor", "stockQuantity", "updatedAt")
     VALUES ($1, $2, $3, 'Comparable fixture', $4, 'Fixture', 10000, 1, now())`,
    [productId, storeId, categoryId, `db-test-${productId}`],
  );
  await client.query(
    `INSERT INTO "SkuRegistry" ("id", "storeId", "sku", "productId") VALUES ($1, $2, $3, $4)`,
    [randomUUID(), storeId, `TEST-${productId.toUpperCase()}`, productId],
  );
  return productId;
}

async function insertAnalytics(
  client: PoolClient, storeId: string, productId: string | null,
  eventType: string, source: string, metadata: Record<string, unknown> = {},
) {
  const id = randomUUID();
  await client.query(
    `INSERT INTO "AnalyticsEvent"
       ("id", "storeId", "productId", "sessionId", "eventType", "source", "deduplicationKey", "metadata")
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)`,
    [id, storeId, productId, randomUUID(), eventType, source, `db-test:${id}`, JSON.stringify(metadata)],
  );
  return id;
}

test("engagement DB: a message can be inserted but cannot be edited or deleted", enabled, async () => {
  await withRollback(pool!, async (client) => {
    const f = await createMessageFixture(client);
    await expectConstraint(client, () => client.query(
      `UPDATE "Message" SET "text" = 'Changed history' WHERE "id" = $1`, [f.messageId],
    ), "23514");
    await expectConstraint(client, () => client.query(
      `DELETE FROM "Message" WHERE "id" = $1`, [f.messageId],
    ), "23514");
    const result = await client.query(`SELECT "text" FROM "Message" WHERE "id" = $1`, [f.messageId]);
    assert.equal(result.rows[0].text, "Original purchase question");
  });
});

test("engagement DB: read cursor cannot point to another conversation", enabled, async () => {
  await withRollback(pool!, async (client) => {
    const f = await createMessageFixture(client);
    const other = await createMessageFixture(client);
    const readStateId = randomUUID();
    await client.query(
      `INSERT INTO "ConversationReadState"
         ("id", "conversationId", "readerType", "lastReadMessageId", "lastReadAt", "updatedAt")
       VALUES ($1, $2, 'BUYER', $3, (SELECT "createdAt" FROM "Message" WHERE "id"=$3), now())`,
      [readStateId, f.conversationId, f.messageId],
    );
    await checkDeferred(client);
    await expectConstraint(client, () => client.query(
      `UPDATE "ConversationReadState" SET "lastReadMessageId" = $1 WHERE "id" = $2`,
      [other.messageId, readStateId],
    ), "23514");
  });
});

test("engagement DB: comparison accepts four products and rejects a fifth slot", enabled, async () => {
  await withRollback(pool!, async (client) => {
    const f = await createCatalogFixture(client);
    const listId = randomUUID();
    const productIds = [f.productId];
    for (let i = 0; i < 4; i++) {
      productIds.push(await createComparableProduct(client, f.storeId, f.categoryId));
    }
    await client.query(
      `INSERT INTO "ComparisonList" ("id", "userId", "categoryId", "updatedAt") VALUES ($1, $2, $3, now())`,
      [listId, f.userId, f.categoryId],
    );
    const addItem = (productId: string, position: number) => client.query(
      `INSERT INTO "ComparisonItem" ("id", "comparisonListId", "productId", "position", "updatedAt")
       VALUES ($1, $2, $3, $4, now())`,
      [randomUUID(), listId, productId, position],
    );
    for (let position = 0; position < 4; position++) {
      await addItem(productIds[position]!, position);
    }
    await checkDeferred(client);
    await expectConstraint(client, () => addItem(productIds[4]!, 4), "23514", "ComparisonItem_position_check");
    await expectConstraint(client, () => addItem(productIds[4]!, 3), "23505");
    const result = await client.query(`SELECT count(*)::int AS count FROM "ComparisonItem" WHERE "comparisonListId" = $1`, [listId]);
    assert.equal(result.rows[0].count, 4);
  });
});

test("engagement DB: notification permits readAt only and preserves its payload", enabled, async () => {
  await withRollback(pool!, async (client) => {
    const f = await createUserStore(client);
    const id = randomUUID();
    await client.query(
      `INSERT INTO "Notification"
         ("id", "recipientUserId", "type", "context", "title", "body", "entityType", "entityId", "actionUrl", "deduplicationKey")
       VALUES ($1, $2, 'STORE_APPROVED', 'SELLER', 'Store approved', 'Historical body', 'STORE', $3, '/seller', $4)`,
      [id, f.userId, f.storeId, `db-test:${id}`],
    );
    await checkDeferred(client);
    const read = await client.query(`UPDATE "Notification" SET "readAt" = now() WHERE "id" = $1 RETURNING "readAt"`, [id]);
    assert.ok(read.rows[0].readAt instanceof Date);
    await expectConstraint(client, () => client.query(
      `UPDATE "Notification" SET "body" = 'Rewritten history' WHERE "id" = $1`, [id],
    ), "23514");
    await expectConstraint(client, () => client.query(`DELETE FROM "Notification" WHERE "id" = $1`, [id]), "23514");
    const result = await client.query(`SELECT "body", "readAt" FROM "Notification" WHERE "id" = $1`, [id]);
    assert.equal(result.rows[0].body, "Historical body");
    assert.ok(result.rows[0].readAt instanceof Date);
  });
});

test("engagement DB: cart and checkout events reject public-view source markers", enabled, async () => {
  await withRollback(pool!, async (client) => {
    const f = await createCatalogFixture(client);
    await insertAnalytics(client, f.storeId, null, "STORE_VIEW", "PUBLIC_VIEW");
    await insertAnalytics(client, f.storeId, f.productId, "PRODUCT_VIEW", "PUBLIC_VIEW");
    await insertAnalytics(client, f.storeId, f.productId, "ADD_TO_CART", "BACKEND_CART");
    await insertAnalytics(client, f.storeId, null, "CHECKOUT_STARTED", "BACKEND_CHECKOUT");
    await checkDeferred(client);
    await expectConstraint(client, () => insertAnalytics(
      client, f.storeId, f.productId, "ADD_TO_CART", "PUBLIC_VIEW",
    ), "23514", "AnalyticsEvent_shape_check");
    await expectConstraint(client, () => insertAnalytics(
      client, f.storeId, null, "CHECKOUT_STARTED", "PUBLIC_VIEW",
    ), "23514", "AnalyticsEvent_shape_check");
    const result = await client.query(`SELECT count(*)::int AS count FROM "AnalyticsEvent" WHERE "storeId" = $1`, [f.storeId]);
    assert.equal(result.rows[0].count, 4);
  });
});

test("engagement DB: analytics metadata rejects IP keys, nested paths and wrong types", enabled, async () => {
  await withRollback(pool!, async (client) => {
    const f = await createCatalogFixture(client);
    await insertAnalytics(client, f.storeId, f.productId, "PRODUCT_VIEW", "PUBLIC_VIEW", { pagePath: "/products/fixture" });
    await insertAnalytics(client, f.storeId, f.productId, "ADD_TO_CART", "BACKEND_CART", {
      operationId: randomUUID(), cartItemId: randomUUID(), quantity: 2,
    });
    await checkDeferred(client);
    await expectConstraint(client, () => insertAnalytics(
      client, f.storeId, f.productId, "PRODUCT_VIEW", "PUBLIC_VIEW", { ip: "192.0.2.1" },
    ), "23514", "AnalyticsEvent_metadata_check");
    await expectConstraint(client, () => insertAnalytics(
      client, f.storeId, f.productId, "PRODUCT_VIEW", "PUBLIC_VIEW", { pagePath: { ip: "192.0.2.1" } },
    ), "23514", "AnalyticsEvent_metadata_check");
    await expectConstraint(client, () => insertAnalytics(
      client, f.storeId, f.productId, "ADD_TO_CART", "BACKEND_CART", { quantity: "two" },
    ), "23514", "AnalyticsEvent_metadata_check");
  });
});

test("engagement DB: analytics and administrative audit history are append-only", enabled, async () => {
  await withRollback(pool!, async (client) => {
    const f = await createCatalogFixture(client);
    const eventId = await insertAnalytics(client, f.storeId, f.productId, "PRODUCT_VIEW", "PUBLIC_VIEW");
    const auditId = randomUUID();
    await client.query(`UPDATE "User" SET "role" = 'ADMIN' WHERE "id" = $1`, [f.userId]);
    await client.query(
      `INSERT INTO "AdminAuditLog" ("id", "adminId", "action", "entityType", "entityId", "reason", "requestId")
       VALUES ($1, $2, 'APPROVE_STORE', 'STORE', $3, 'Database fixture approval', $4)`,
      [auditId, f.userId, f.storeId, randomUUID()],
    );
    await checkDeferred(client);
    await expectConstraint(client, () => client.query(
      `UPDATE "AnalyticsEvent" SET "occurredAt" = now() WHERE "id" = $1`, [eventId],
    ), "23514");
    await expectConstraint(client, () => client.query(`DELETE FROM "AnalyticsEvent" WHERE "id" = $1`, [eventId]), "23514");
    await expectConstraint(client, () => client.query(
      `UPDATE "AdminAuditLog" SET "reason" = 'Rewritten audit' WHERE "id" = $1`, [auditId],
    ), "23514");
    await expectConstraint(client, () => client.query(`DELETE FROM "AdminAuditLog" WHERE "id" = $1`, [auditId]), "23514");
  });
});

test("engagement DB: verified product and store reviews enforce rating bounds", enabled, async () => {
  await withRollback(pool!, async (client) => {
    const fixture = await createPendingCheckout(client, 1);
    await capturePayment(client, fixture);
    const order = fixture.orders[0]!;
    // This prepares a valid database fixture; status transitions remain a service responsibility.
    await client.query(
      `UPDATE "StoreOrder" SET "status" = 'COMPLETED', "completedAt" = now(), "updatedAt" = now() WHERE "id" = $1`,
      [order.orderId],
    );
    await client.query(
      `UPDATE "PaymentAllocation" SET "status" = 'RELEASED', "releasedAt" = now(), "updatedAt" = now() WHERE "id" = $1`,
      [order.allocationId],
    );
    const productReviewId = randomUUID();
    const storeReviewId = randomUUID();
    await client.query(
      `INSERT INTO "ProductReview" ("id", "userId", "productId", "verifiedOrderItemId", "rating", "comment", "updatedAt")
       VALUES ($1, $2, $3, $4, 1, 'Verified product review', now())`,
      [productReviewId, fixture.buyerId, order.productId, order.itemId],
    );
    await client.query(
      `INSERT INTO "StoreReview"
         ("id", "userId", "storeId", "storeOrderId", "overallRating", "communicationRating", "processingSpeedRating", "serviceRating", "comment", "updatedAt")
       VALUES ($1, $2, $3, $4, 5, 5, 5, 5, 'Verified store review', now())`,
      [storeReviewId, fixture.buyerId, order.storeId, order.orderId],
    );
    await checkDeferred(client);
    for (const rating of [0, 6]) {
      await expectConstraint(client, () => client.query(
        `UPDATE "ProductReview" SET "rating" = $1 WHERE "id" = $2`, [rating, productReviewId],
      ), "23514", "ProductReview_rating_check");
    }
    await expectConstraint(client, () => client.query(
      `UPDATE "StoreReview" SET "serviceRating" = 0 WHERE "id" = $1`, [storeReviewId],
    ), "23514", "StoreReview_ratings_check");
    await expectConstraint(client, () => client.query(
      `UPDATE "StoreReview" SET "overallRating" = 6 WHERE "id" = $1`, [storeReviewId],
    ), "23514", "StoreReview_ratings_check");
  });
});
