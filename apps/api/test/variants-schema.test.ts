import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";
import type { PoolClient } from "pg";
import { createCatalogFixture, poolForTests, withRollback } from "./helpers/db-fixtures.js";

// Independent SQL fixtures deliberately do not import the HTTP/service helpers.
const pool = poolForTests();
const enabled = { skip: pool ? false : "Set DATABASE_TEST_URL to an isolated migrated test database" };
after(async () => { await pool?.end(); });

async function checkDeferred(client: PoolClient) {
  await client.query("SET CONSTRAINTS ALL IMMEDIATE");
  await client.query("SET CONSTRAINTS ALL DEFERRED");
}

async function rejected(
  client: PoolClient, action: () => Promise<unknown>, code = "23514", constraint?: string,
) {
  await client.query("SAVEPOINT rejected_variant_write");
  try {
    await assert.rejects(action, (error: unknown) => {
      assert.ok(error instanceof Error && "code" in error);
      assert.equal(error.code, code);
      if (constraint) {
        assert.ok("constraint" in error);
        assert.equal(error.constraint, constraint);
      }
      return true;
    });
  } finally {
    await client.query("ROLLBACK TO SAVEPOINT rejected_variant_write");
    await client.query("RELEASE SAVEPOINT rejected_variant_write");
  }
}

async function productFixture(client: PoolClient) {
  const f = await createCatalogFixture(client);
  const productId = randomUUID();
  await client.query(`INSERT INTO "Product"
    ("id","storeId","categoryId","name","slug","description","hasVariants","priceMinor","stockQuantity","updatedAt")
    VALUES ($1,$2,$3,'Independent variant fixture',$4,'SQL fixture',true,10000,NULL,now())`,
  [productId, f.storeId, f.categoryId, `variant-test-${productId}`]);
  return { ...f, simpleProductId: f.productId, productId };
}
type Fixture = Awaited<ReturnType<typeof productFixture>>;
type Choice = { optionId: string; optionValueId: string };

async function axis(
  client: PoolClient, productId: string,
  canonical?: { attributeId: string; optionIds: string[] },
) {
  const optionId = randomUUID();
  // Fixed letter prefixes make uppercase and lexical-order cases deterministic.
  const valueIds = [`a${randomUUID().slice(1)}`, `b${randomUUID().slice(1)}`];
  await client.query(`INSERT INTO "ProductOption"
    ("id","productId","name","position","categoryAttributeId","updatedAt") VALUES ($1,$2,$3,0,$4,now())`,
  [optionId, productId, `Axis ${optionId}`, canonical?.attributeId ?? null]);
  for (const [index, id] of valueIds.entries()) {
    await client.query(`INSERT INTO "ProductOptionValue"
      ("id","productOptionId","label","value","position","categoryAttributeOptionId","updatedAt")
      VALUES ($1,$2,$3,$4,$5,$6,now())`,
    [id, optionId, `Label ${index}`, `value-${index}`, index, canonical?.optionIds[index] ?? null]);
  }
  return { optionId, valueIds, first: { optionId, optionValueId: valueIds[0]! } };
}

async function variantRow(client: PoolClient, f: Fixture, choices: Choice[], key?: string) {
  const variantId = randomUUID();
  const combinationKey = key ?? choices.map(choice => choice.optionValueId).sort().join("|");
  await client.query(`INSERT INTO "ProductVariant"
    ("id","productId","storeId","combinationKey","stockQuantity","updatedAt") VALUES ($1,$2,$3,$4,0,now())`,
  [variantId, f.productId, f.storeId, combinationKey]);
  await client.query(`INSERT INTO "SkuRegistry" ("id","storeId","sku","variantId") VALUES ($1,$2,$3,$4)`,
    [randomUUID(), f.storeId, `VARIANT-${variantId.toUpperCase()}`, variantId]);
  return variantId;
}

async function select(client: PoolClient, variantId: string, choice: Choice) {
  await client.query(`INSERT INTO "ProductVariantOptionValue" ("variantId","productOptionId","optionValueId") VALUES ($1,$2,$3)`,
    [variantId, choice.optionId, choice.optionValueId]);
}

async function completeVariant(client: PoolClient, f: Fixture, choices: Choice[]) {
  const variantId = await variantRow(client, f, choices);
  for (const choice of choices) await select(client, variantId, choice);
  return variantId;
}

async function movement(client: PoolClient, f: Fixture, variantId: string, adjustment = false) {
  const movementId = randomUUID();
  if (adjustment) await client.query('UPDATE "ProductVariant" SET "stockQuantity"=1 WHERE "id"=$1', [variantId]);
  await client.query(`INSERT INTO "InventoryMovement"
    ("id","storeId","variantId","reason","quantityBefore","quantityDelta","quantityAfter","operationKey","actorUserId")
    VALUES ($1,$2,$3,$4,0,$5,$5,$6,$7)`,
  [movementId, f.storeId, variantId, adjustment ? "SELLER_ADJUSTMENT" : "INITIAL_STOCK", adjustment ? 1 : 0,
    `variant-sql:${randomUUID()}`, f.userId]);
  return movementId;
}

async function canonicalAttribute(client: PoolClient, categoryId: string) {
  const attributeId = randomUUID(), optionIds = [randomUUID(), randomUUID()];
  await client.query(`INSERT INTO "CategoryAttribute"
    ("id","categoryId","name","slug","type","variantable","updatedAt") VALUES ($1,$2,'Canonical axis',$3,'SELECT',true,now())`,
  [attributeId, categoryId, `canonical-${attributeId}`]);
  for (const [index, id] of optionIds.entries()) {
    await client.query(`INSERT INTO "CategoryAttributeOption" ("id","attributeId","label","value","updatedAt")
      VALUES ($1,$2,$3,$4,now())`, [id, attributeId, `Canonical ${index}`, `canonical-${index}`]);
  }
  return { attributeId, optionIds };
}

test("variant SQL: draft preparation may have no axes or no variants", enabled, async () => {
  await withRollback(pool!, async client => {
    const f = await productFixture(client);
    await checkDeferred(client);
    await axis(client, f.productId);
    await checkDeferred(client);
  });
});

test("variant SQL: deferred assembly accepts a complete two-axis selection and zero initial journal atomically", enabled, async () => {
  await withRollback(pool!, async client => {
    const f = await productFixture(client), a = await axis(client, f.productId), b = await axis(client, f.productId);
    const choices = [b.first, a.first];
    const variantId = await variantRow(client, f, choices);
    // No eager completeness check prevents creating this initially empty row.
    await select(client, variantId, choices[0]!);
    await rejected(client, () => client.query('SET CONSTRAINTS "ProductVariant_configuration_commit_guard" IMMEDIATE'),
      "23514", "ProductVariant_complete_selection");
    await select(client, variantId, choices[1]!);
    await movement(client, f, variantId);
    await checkDeferred(client);
    const { rows } = await client.query(`SELECT v."combinationKey", v."stockQuantity", count(m."id")::integer AS movements
      FROM "ProductVariant" v JOIN "InventoryMovement" m ON m."variantId"=v."id"
      WHERE v."id"=$1 GROUP BY v."id"`, [variantId]);
    assert.equal(rows[0].combinationKey, choices.map(choice => choice.optionValueId).sort().join("|"));
    assert.equal(rows[0].stockQuantity, 0);
    assert.equal(rows[0].movements, 1);
  });
});

for (const count of [0, 4]) {
  test(`variant SQL: ${count} parent axes cannot back an existing variant`, enabled, async () => {
    await withRollback(pool!, async client => {
      const f = await productFixture(client);
      const choices: Choice[] = [];
      for (let i = 0; i < count; i++) choices.push((await axis(client, f.productId)).first);
      await checkDeferred(client);
      await rejected(client, async () => {
        await completeVariant(client, f, choices);
        await checkDeferred(client);
      }, "23514", "ProductVariant_complete_selection");
    });
  });
}

test("variant SQL: an inactive variant still requires every parent axis", enabled, async () => {
  await withRollback(pool!, async client => {
    const f = await productFixture(client), a = await axis(client, f.productId);
    await axis(client, f.productId);
    await rejected(client, async () => {
      const variantId = await completeVariant(client, f, [a.first]);
      await client.query('UPDATE "ProductVariant" SET "isActive"=false WHERE "id"=$1', [variantId]);
      await checkDeferred(client);
    }, "23514", "ProductVariant_complete_selection");
  });
});

test("variant SQL: key is exactly sorted lowercase value UUIDs, never axis order, labels or duplicates", enabled, async () => {
  await withRollback(pool!, async client => {
    const f = await productFixture(client), a = await axis(client, f.productId), b = await axis(client, f.productId);
    const ids = [a.first.optionValueId, b.first.optionValueId].sort();
    const variantId = await completeVariant(client, f, [a.first, b.first]);
    await checkDeferred(client);
    for (const invalidKey of [[...ids].reverse().join("|"), ids.join("|").toUpperCase(), "Label 0|Label 0", `${ids[0]}|${ids[0]}`, ids.join(",")]) {
      await rejected(client, async () => {
        await client.query('UPDATE "ProductVariant" SET "combinationKey"=$1 WHERE "id"=$2', [invalidKey, variantId]);
        await checkDeferred(client);
      }, "23514", "ProductVariant_combination_key");
    }
  });
});

test("variant SQL: three axes are valid and deleting an axis with its selection cannot erase recorded identity", enabled, async () => {
  await withRollback(pool!, async client => {
    const f = await productFixture(client);
    const choices: Choice[] = [];
    for (let i = 0; i < 3; i++) choices.push((await axis(client, f.productId)).first);
    const variantId = await completeVariant(client, f, choices);
    await movement(client, f, variantId);
    await checkDeferred(client);
    await rejected(client, async () => {
      await client.query('DELETE FROM "ProductVariantOptionValue" WHERE "variantId"=$1 AND "productOptionId"=$2', [variantId, choices[0]!.optionId]);
      await client.query('DELETE FROM "ProductOption" WHERE "id"=$1', [choices[0]!.optionId]);
    }, "23514", "ProductVariant_recorded_identity");
  });
});

test("variant SQL: equal selection count cannot substitute a foreign product axis", enabled, async () => {
  await withRollback(pool!, async client => {
    const f = await productFixture(client), foreign = await productFixture(client);
    await axis(client, f.productId);
    const foreignAxis = await axis(client, foreign.productId);
    await rejected(client, async () => {
      await completeVariant(client, f, [foreignAxis.first]);
      // Isolate the new check; the original catalog ownership guard remains installed.
      await client.query('SET CONSTRAINTS "ProductVariant_configuration_commit_guard" IMMEDIATE');
    }, "23514", "ProductVariant_complete_selection");
  });
});

test("variant SQL: one-value-per-axis primary key and value-to-axis composite FK remain enforced", enabled, async () => {
  await withRollback(pool!, async client => {
    const f = await productFixture(client), a = await axis(client, f.productId), b = await axis(client, f.productId);
    const variantId = await completeVariant(client, f, [a.first, b.first]);
    await checkDeferred(client);
    await rejected(client, () => select(client, variantId, { optionId: a.optionId, optionValueId: a.valueIds[1]! }), "23505");
    await rejected(client, () => client.query(`UPDATE "ProductVariantOptionValue" SET "optionValueId"=$1
      WHERE "variantId"=$2 AND "productOptionId"=$3`, [b.first.optionValueId, variantId, a.optionId]), "23503");
  });
});

test("variant SQL: inactive combinations remain unique and adding an unselected axis is rejected", enabled, async () => {
  await withRollback(pool!, async client => {
    const f = await productFixture(client), a = await axis(client, f.productId);
    const variantId = await completeVariant(client, f, [a.first]);
    await client.query('UPDATE "ProductVariant" SET "isActive"=false WHERE "id"=$1', [variantId]);
    await checkDeferred(client);
    await rejected(client, () => completeVariant(client, f, [a.first]), "23505");
    await rejected(client, async () => {
      await axis(client, f.productId);
      await checkDeferred(client);
    }, "23514", "ProductVariant_complete_selection");
    await rejected(client, async () => {
      await client.query('DELETE FROM "ProductVariantOptionValue" WHERE "variantId"=$1', [variantId]);
      await checkDeferred(client);
    }, "23514", "ProductVariant_complete_selection");
  });
});

test("variant SQL: any initial movement freezes key, selected rows and variant identity immediately", enabled, async () => {
  await withRollback(pool!, async client => {
    const f = await productFixture(client), a = await axis(client, f.productId);
    const variantId = await completeVariant(client, f, [a.first]);
    await movement(client, f, variantId);
    await checkDeferred(client);
    const frozen = "ProductVariant_recorded_identity";
    await rejected(client, () => client.query('UPDATE "ProductVariant" SET "combinationKey"=$1 WHERE "id"=$2',
      [a.valueIds[1], variantId]), "23514", frozen);
    await rejected(client, () => client.query('UPDATE "ProductVariant" SET "id"=$1 WHERE "id"=$2', [randomUUID(), variantId]), "23514", frozen);
    await rejected(client, () => client.query('DELETE FROM "ProductVariant" WHERE "id"=$1', [variantId]), "23514", frozen);
    await rejected(client, () => client.query('UPDATE "ProductVariantOptionValue" SET "optionValueId"=$1 WHERE "variantId"=$2',
      [a.valueIds[1], variantId]), "23514", frozen);
    await rejected(client, () => client.query('DELETE FROM "ProductVariantOptionValue" WHERE "variantId"=$1', [variantId]), "23514", frozen);
    await rejected(client, async () => {
      const extra = await axis(client, f.productId);
      await select(client, variantId, extra.first);
    }, "23514", frozen);
    await rejected(client, () => client.query('UPDATE "ProductOptionValue" SET "value"=$1 WHERE "id"=$2',
      ["a-different-technical-value", a.first.optionValueId]), "23514", frozen);
  });
});

test("variant SQL: a non-initial movement also freezes selection before any initial journal exists", enabled, async () => {
  await withRollback(pool!, async client => {
    const f = await productFixture(client), a = await axis(client, f.productId);
    const variantId = await completeVariant(client, f, [a.first]);
    await movement(client, f, variantId, true);
    await rejected(client, () => client.query('DELETE FROM "ProductVariantOptionValue" WHERE "variantId"=$1', [variantId]),
      "23514", "ProductVariant_recorded_identity");
    await checkDeferred(client);
  });
});

test("variant SQL: historical canonical identities survive deactivation and commercial reactivation", enabled, async () => {
  await withRollback(pool!, async client => {
    const f = await productFixture(client), canonical = await canonicalAttribute(client, f.categoryId);
    const a = await axis(client, f.productId, canonical);
    const variantId = await completeVariant(client, f, [a.first]);
    await movement(client, f, variantId);
    await checkDeferred(client);
    await rejected(client, () => client.query('UPDATE "ProductOption" SET "categoryAttributeId"=NULL WHERE "id"=$1', [a.optionId]),
      "23514", "ProductVariant_recorded_identity");
    await rejected(client, () => client.query('UPDATE "ProductOptionValue" SET "categoryAttributeOptionId"=NULL WHERE "id"=$1', [a.first.optionValueId]),
      "23514", "ProductVariant_recorded_identity");
    await client.query('UPDATE "CategoryAttribute" SET "status"=\'INACTIVE\' WHERE "id"=$1', [canonical.attributeId]);
    await client.query('UPDATE "CategoryAttributeOption" SET "isActive"=false WHERE "id"=$1', [canonical.optionIds[0]]);
    await client.query('UPDATE "ProductVariant" SET "isActive"=false WHERE "id"=$1', [variantId]);
    await client.query('UPDATE "ProductVariant" SET "isActive"=true WHERE "id"=$1', [variantId]);
    await client.query('UPDATE "ProductOption" SET "name"=\'Retained seller label\',"position"=2 WHERE "id"=$1', [a.optionId]);
    await client.query('UPDATE "ProductOptionValue" SET "label"=\'Historical blue\',"position"=2 WHERE "id"=$1', [a.first.optionValueId]);
    await checkDeferred(client);
    const { rows } = await client.query(`SELECT v."isActive", ov."label", ov."categoryAttributeOptionId"
      FROM "ProductVariant" v JOIN "ProductVariantOptionValue" s ON s."variantId"=v."id"
      JOIN "ProductOptionValue" ov ON ov."id"=s."optionValueId" WHERE v."id"=$1`, [variantId]);
    assert.equal(rows[0].isActive, true);
    assert.equal(rows[0].label, "Historical blue");
    assert.equal(rows[0].categoryAttributeOptionId, canonical.optionIds[0]);
  });
});

test("variant SQL: prices, SKU, stock, activity and labels stay editable while prior price and ledger guards survive", enabled, async () => {
  await withRollback(pool!, async client => {
    const f = await productFixture(client), a = await axis(client, f.productId);
    const variantId = await completeVariant(client, f, [a.first]);
    const movementId = await movement(client, f, variantId);
    await client.query(`UPDATE "ProductVariant" SET "priceOverrideMinor"=12000,"salePriceOverrideMinor"=0,
      "isActive"=false,"updatedAt"=now() WHERE "id"=$1`, [variantId]);
    await client.query('UPDATE "SkuRegistry" SET "sku"=$1 WHERE "variantId"=$2', [`EDITED-${randomUUID().toUpperCase()}`, variantId]);
    await movement(client, f, variantId, true);
    await client.query('UPDATE "ProductVariantOptionValue" SET "optionValueId"="optionValueId" WHERE "variantId"=$1', [variantId]);
    await client.query('UPDATE "ProductOptionValue" SET "label"=\'New display label\' WHERE "id"=$1', [a.first.optionValueId]);
    await checkDeferred(client);
    await rejected(client, async () => {
      await client.query('UPDATE "ProductVariant" SET "salePriceOverrideMinor"=12000 WHERE "id"=$1', [variantId]);
      await checkDeferred(client);
    });
    await rejected(client, () => client.query('UPDATE "ProductVariant" SET "stockQuantity"=-1 WHERE "id"=$1', [variantId]));
    await rejected(client, () => client.query('UPDATE "InventoryMovement" SET "operationKey"=$1 WHERE "id"=$2', [randomUUID(), movementId]));
    await rejected(client, () => client.query('DELETE FROM "InventoryMovement" WHERE "id"=$1', [movementId]));
    await rejected(client, () => movement(client, f, variantId), "23505");
    await rejected(client, () => client.query('UPDATE "SkuRegistry" SET "sku"=$1 WHERE "variantId"=$2', [f.sku, variantId]), "23505");
    await rejected(client, async () => {
      await client.query('DELETE FROM "SkuRegistry" WHERE "variantId"=$1', [variantId]);
      await checkDeferred(client);
    });
  });
});

test("variant SQL: inherited sale validity is rechecked on a parent price edit even for an inactive variant", enabled, async () => {
  await withRollback(pool!, async client => {
    const f = await productFixture(client), a = await axis(client, f.productId);
    const variantId = await completeVariant(client, f, [a.first]);
    await movement(client, f, variantId);
    await client.query('UPDATE "ProductVariant" SET "salePriceOverrideMinor"=9000,"isActive"=false WHERE "id"=$1', [variantId]);
    await checkDeferred(client);
    await rejected(client, async () => {
      await client.query('UPDATE "Product" SET "priceMinor"=9000 WHERE "id"=$1', [f.productId]);
      await checkDeferred(client);
    });
    const { rows } = await client.query('SELECT "priceMinor" FROM "Product" WHERE "id"=$1', [f.productId]);
    assert.equal(rows[0].priceMinor, "10000");
  });
});

test("variant SQL: mode round trip preserves closed zero simple stock history without retargeting", enabled, async () => {
  await withRollback(pool!, async client => {
    const f = await createCatalogFixture(client);
    await client.query('UPDATE "Product" SET "stockQuantity"=0 WHERE "id"=$1', [f.productId]);
    const movementId = randomUUID();
    await client.query(`INSERT INTO "InventoryMovement"
      ("id","storeId","productId","reason","quantityBefore","quantityDelta","quantityAfter","operationKey","actorUserId")
      VALUES ($1,$2,$3,'INITIAL_STOCK',0,0,0,$4,$5)`, [movementId, f.storeId, f.productId, randomUUID(), f.userId]);
    await client.query('DELETE FROM "SkuRegistry" WHERE "productId"=$1', [f.productId]);
    await client.query('UPDATE "Product" SET "hasVariants"=true,"stockQuantity"=NULL WHERE "id"=$1', [f.productId]);
    await checkDeferred(client);
    await client.query('UPDATE "Product" SET "hasVariants"=false,"stockQuantity"=0 WHERE "id"=$1', [f.productId]);
    await client.query('INSERT INTO "SkuRegistry" ("id","storeId","productId","sku") VALUES ($1,$2,$3,$4)',
      [randomUUID(), f.storeId, f.productId, `REOPENED-${randomUUID().toUpperCase()}`]);
    await checkDeferred(client);
    const { rows } = await client.query('SELECT "id","productId","variantId","quantityDelta" FROM "InventoryMovement" WHERE "productId"=$1', [f.productId]);
    assert.deepEqual(rows, [{ id: movementId, productId: f.productId, variantId: null, quantityDelta: 0 }]);
  });
});
