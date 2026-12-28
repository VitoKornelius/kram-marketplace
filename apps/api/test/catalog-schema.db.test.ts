import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";
import type { PoolClient } from "pg";
import { createCatalogFixture, createUserStore, poolForTests, withRollback } from "./helpers/db-fixtures.js";

const pool = poolForTests();
const enabled = { skip: pool ? false : "Set DATABASE_TEST_URL to an isolated migrated test database" };
after(async () => { await pool?.end(); });

async function checkDeferred(client: PoolClient) {
  await client.query("SET CONSTRAINTS ALL IMMEDIATE");
  await client.query("SET CONSTRAINTS ALL DEFERRED");
}

async function expectConstraint(client: PoolClient, operation: () => Promise<unknown>, code: string) {
  await client.query("SAVEPOINT invalid_catalog_write");
  try {
    await assert.rejects(operation, (error: unknown) =>
      error instanceof Error && "code" in error && error.code === code,
    );
  } finally {
    await client.query("ROLLBACK TO SAVEPOINT invalid_catalog_write");
    await client.query("RELEASE SAVEPOINT invalid_catalog_write");
  }
}

async function createVariantProduct(client: PoolClient, storeId: string, categoryId: string) {
  const productId = randomUUID();
  await client.query(
    `INSERT INTO "Product" ("id", "storeId", "categoryId", "name", "slug", "description",
       "hasVariants", "priceMinor", "stockQuantity", "updatedAt")
     VALUES ($1, $2, $3, 'Variant fixture', $4, 'Fixture', true, 10000, NULL, now())`,
    [productId, storeId, categoryId, `db-test-${productId}`],
  );
  return productId;
}

async function createVariant(
  client: PoolClient, productId: string, storeId: string,
  selectedOption?: { optionId: string; optionValueId: string },
) {
  const variantId = randomUUID();
  const option = selectedOption ?? await createOption(client, productId);
  await client.query(
    `INSERT INTO "ProductVariant" ("id", "productId", "storeId", "combinationKey", "stockQuantity", "updatedAt")
     VALUES ($1, $2, $3, $4, 3, now())`,
    [variantId, productId, storeId, option.optionValueId],
  );
  await client.query(
    `INSERT INTO "SkuRegistry" ("id", "storeId", "sku", "variantId") VALUES ($1, $2, $3, $4)`,
    [randomUUID(), storeId, `TEST-${variantId.toUpperCase()}`, variantId],
  );
  await client.query(
    `INSERT INTO "ProductVariantOptionValue" ("variantId", "productOptionId", "optionValueId") VALUES ($1, $2, $3)`,
    [variantId, option.optionId, option.optionValueId],
  );
  return variantId;
}

async function createCanonicalAttribute(client: PoolClient, categoryId: string) {
  const attributeId = randomUUID();
  const attributeOptionId = randomUUID();
  await client.query(
    `INSERT INTO "CategoryAttribute" ("id", "categoryId", "name", "slug", "type", "filterable", "variantable", "updatedAt")
     VALUES ($1, $2, 'Color', $3, 'SELECT', true, true, now())`,
    [attributeId, categoryId, `attribute-${attributeId}`],
  );
  await client.query(
    `INSERT INTO "CategoryAttributeOption" ("id", "attributeId", "label", "value", "updatedAt")
     VALUES ($1, $2, 'Blue', 'blue', now())`,
    [attributeOptionId, attributeId],
  );
  return { attributeId, attributeOptionId };
}

async function createOption(
  client: PoolClient, productId: string, attributeId: string | null = null,
  attributeOptionId: string | null = null,
) {
  const optionId = randomUUID();
  const optionValueId = randomUUID();
  await client.query(
    `INSERT INTO "ProductOption" ("id", "productId", "name", "position", "categoryAttributeId", "updatedAt")
     VALUES ($1, $2, $3, 0, $4, now())`,
    [optionId, productId, `Color ${optionId}`, attributeId],
  );
  await client.query(
    `INSERT INTO "ProductOptionValue" ("id", "productOptionId", "label", "value", "position", "categoryAttributeOptionId", "updatedAt")
     VALUES ($1, $2, 'Blue', 'blue', 0, $3, now())`,
    [optionValueId, optionId, attributeOptionId],
  );
  return { optionId, optionValueId };
}

async function publishDesign(client: PoolClient, userId: string, storeId: string) {
  const designId = randomUUID();
  const sectionId = randomUUID();
  await client.query(
    `INSERT INTO "StoreDesignVersion" ("id", "storeId", "versionNumber", "createdByUserId") VALUES ($1, $2, 1, $3)`,
    [designId, storeId, userId],
  );
  await client.query(
    `INSERT INTO "StoreSection" ("id", "designVersionId", "type", "position", "config", "updatedAt")
     VALUES ($1, $2, 'TEXT_BLOCK', 0, '{"text":"Published text"}', now())`,
    [sectionId, designId],
  );
  await client.query(`UPDATE "StoreDesignVersion" SET "status" = 'PUBLISHED', "publishedAt" = now() WHERE "id" = $1`, [designId]);
  await client.query(`UPDATE "Store" SET "activePublishedDesignId" = $1 WHERE "id" = $2`, [designId, storeId]);
  await checkDeferred(client);
  return { designId, sectionId };
}

test("catalog DB: simple product and its centralized SKU satisfy deferred checks", enabled, async () => {
  await withRollback(pool!, async (client) => {
    const f = await createCatalogFixture(client);
    await checkDeferred(client);
    const result = await client.query(`SELECT "stockQuantity", "priceMinor" FROM "Product" WHERE "id" = $1`, [f.productId]);
    assert.equal(result.rows[0].stockQuantity, 10);
    assert.equal(result.rows[0].priceMinor, "10000");
  });
});

test("catalog DB: negative product and variant stock are rejected", enabled, async () => {
  await withRollback(pool!, async (client) => {
    const f = await createCatalogFixture(client);
    const productId = await createVariantProduct(client, f.storeId, f.categoryId);
    const variantId = await createVariant(client, productId, f.storeId);
    await checkDeferred(client);
    await expectConstraint(client, () => client.query(`UPDATE "Product" SET "stockQuantity" = -1 WHERE "id" = $1`, [f.productId]), "23514");
    await expectConstraint(client, () => client.query(`UPDATE "ProductVariant" SET "stockQuantity" = -1 WHERE "id" = $1`, [variantId]), "23514");
  });
});

test("catalog DB: simple and variant SKUs share one Store namespace", enabled, async () => {
  await withRollback(pool!, async (client) => {
    const f = await createCatalogFixture(client);
    const productId = await createVariantProduct(client, f.storeId, f.categoryId);
    const variantId = await createVariant(client, productId, f.storeId);
    await checkDeferred(client);
    await expectConstraint(client, () => client.query(`UPDATE "SkuRegistry" SET "sku" = $1 WHERE "variantId" = $2`, [f.sku, variantId]), "23505");
  });
});

test("catalog DB: a missing simple-product SKU cannot survive transaction checks", enabled, async () => {
  await withRollback(pool!, async (client) => {
    const f = await createCatalogFixture(client);
    await checkDeferred(client);
    await expectConstraint(client, async () => {
      await client.query(`DELETE FROM "SkuRegistry" WHERE "id" = $1`, [f.skuId]);
      await checkDeferred(client);
    }, "23514");
  });
});

test("catalog DB: canonical options on one real variant are valid", enabled, async () => {
  await withRollback(pool!, async (client) => {
    const f = await createCatalogFixture(client);
    const productId = await createVariantProduct(client, f.storeId, f.categoryId);
    const a = await createCanonicalAttribute(client, f.categoryId);
    const o = await createOption(client, productId, a.attributeId, a.attributeOptionId);
    await createVariant(client, productId, f.storeId, o);
    await checkDeferred(client);
  });
});

test("catalog DB: a variant cannot select another Product's option", enabled, async () => {
  await withRollback(pool!, async (client) => {
    const f = await createCatalogFixture(client);
    const productA = await createVariantProduct(client, f.storeId, f.categoryId);
    const productB = await createVariantProduct(client, f.storeId, f.categoryId);
    const variantId = await createVariant(client, productA, f.storeId);
    const o = await createOption(client, productB);
    await checkDeferred(client);
    await expectConstraint(client, async () => {
      await client.query(`INSERT INTO "ProductVariantOptionValue" ("variantId", "productOptionId", "optionValueId") VALUES ($1, $2, $3)`, [variantId, o.optionId, o.optionValueId]);
      await checkDeferred(client);
    }, "23514");
  });
});

test("catalog DB: canonical attribute from another category is rejected", enabled, async () => {
  await withRollback(pool!, async (client) => {
    const f = await createCatalogFixture(client);
    const other = await createCatalogFixture(client);
    const productId = await createVariantProduct(client, f.storeId, f.categoryId);
    const a = await createCanonicalAttribute(client, other.categoryId);
    await checkDeferred(client);
    await expectConstraint(client, async () => {
      await createOption(client, productId, a.attributeId, a.attributeOptionId);
      await checkDeferred(client);
    }, "23514");
  });
});

test("catalog DB: canonical option must belong to the linked attribute", enabled, async () => {
  await withRollback(pool!, async (client) => {
    const f = await createCatalogFixture(client);
    const productId = await createVariantProduct(client, f.storeId, f.categoryId);
    const a = await createCanonicalAttribute(client, f.categoryId);
    const b = await createCanonicalAttribute(client, f.categoryId);
    await checkDeferred(client);
    await expectConstraint(client, async () => {
      await createOption(client, productId, a.attributeId, b.attributeOptionId);
      await checkDeferred(client);
    }, "23514");
  });
});

test("catalog DB: a Store cannot point to another Store's design", enabled, async () => {
  await withRollback(pool!, async (client) => {
    const a = await createUserStore(client);
    const b = await createUserStore(client);
    const designId = randomUUID();
    await client.query(`INSERT INTO "StoreDesignVersion" ("id", "storeId", "versionNumber", "createdByUserId") VALUES ($1, $2, 1, $3)`, [designId, b.storeId, b.userId]);
    await checkDeferred(client);
    await expectConstraint(client, async () => {
      await client.query(`UPDATE "Store" SET "activePublishedDesignId" = $1 WHERE "id" = $2`, [designId, a.storeId]);
      // Check ownership independently of the separate PUBLISHED-state guard.
      await client.query(`SET CONSTRAINTS "Store_active_design_store_fkey" IMMEDIATE`);
    }, "23503");
  });
});

test("catalog DB: a Collection cannot contain another Store's Product", enabled, async () => {
  await withRollback(pool!, async (client) => {
    const a = await createCatalogFixture(client);
    const b = await createCatalogFixture(client);
    const collectionId = randomUUID();
    await client.query(
      `INSERT INTO "Collection" ("id", "storeId", "name", "slug", "updatedAt") VALUES ($1, $2, 'Fixture collection', $3, now())`,
      [collectionId, a.storeId, `db-test-${collectionId}`],
    );
    await client.query(`INSERT INTO "CollectionProduct" ("collectionId", "productId", "position") VALUES ($1, $2, 0)`, [collectionId, a.productId]);
    await checkDeferred(client);
    await expectConstraint(client, () => client.query(
      `INSERT INTO "CollectionProduct" ("collectionId", "productId", "position") VALUES ($1, $2, 1)`,
      [collectionId, b.productId],
    ), "23514");
  });
});

test("catalog DB: published design content and sections are immutable", enabled, async () => {
  await withRollback(pool!, async (client) => {
    const f = await createUserStore(client);
    const design = await publishDesign(client, f.userId, f.storeId);
    await expectConstraint(client, () => client.query(`UPDATE "StoreDesignVersion" SET "globalConfig" = '{"changed":true}' WHERE "id" = $1`, [design.designId]), "23514");
    await expectConstraint(client, () => client.query(`UPDATE "StoreSection" SET "config" = '{"text":"Changed"}' WHERE "id" = $1`, [design.sectionId]), "23514");
    await expectConstraint(client, async () => {
      await client.query(`UPDATE "Store" SET "activePublishedDesignId" = NULL WHERE "id" = $1`, [f.storeId]);
      await checkDeferred(client);
    }, "23514");
  });
});
