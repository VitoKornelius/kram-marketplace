import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import type pg from "pg";
import { DEMO_UPLOAD_DIR, EXPECTED } from "./manifest.js";

type Snapshot = { count: number; sha256: string };
export type DemoVerification = { controls: Record<string, number | string>; tables: Record<string, Snapshot>; media: Record<string, Snapshot> };

/** Independent read-only expectations: never derive expected money or stock from builder output. */
export async function verifyDemo(client: pg.Client, previous?: DemoVerification): Promise<DemoVerification> {
  const controls: Record<string, number | string> = {};
  const count = async (table: string, where = "") => Number((await client.query(`SELECT count(*) AS n FROM "${table}" ${where}`)).rows[0].n);
  const exact = (key: keyof typeof EXPECTED, actual: number | string) => { assert.equal(actual, EXPECTED[key], key); controls[key] = actual; };
  await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  try {
    for (const [key, table] of [["users", "User"], ["stores", "Store"], ["products", "Product"], ["variants", "ProductVariant"],
      ["checkouts", "CheckoutOrder"], ["payments", "Payment"], ["storeOrders", "StoreOrder"], ["allocations", "PaymentAllocation"]] as const)
      exact(key, await count(table));
    exact("simpleProducts", await count("Product", 'WHERE NOT "hasVariants"'));
    exact("variantProducts", await count("Product", 'WHERE "hasVariants"'));
    exact("successfulPayments", await count("Payment", 'WHERE "paidAt" IS NOT NULL'));
    for (const [key, status] of [["heldAllocations", "HELD"], ["disputedAllocations", "DISPUTED"],
      ["releasedAllocations", "RELEASED"], ["refundedAllocations", "REFUNDED"]] as const)
      exact(key, await count("PaymentAllocation", `WHERE status='${status}'`));
    const money = (await client.query(`SELECT sum("grossAmountMinor"::numeric)::text AS gross,
      sum("grossAmountMinor"::numeric) FILTER (WHERE status='REFUNDED')::text AS refunded,
      sum("platformFeeMinor"::numeric) FILTER (WHERE status='RELEASED')::text AS fee,
      sum("sellerAmountMinor"::numeric) FILTER (WHERE status='RELEASED')::text AS seller
      FROM "PaymentAllocation"`)).rows[0];
    exact("grossMinor", money.gross); exact("refundedMinor", money.refunded);
    exact("netMinor", (BigInt(money.gross) - BigInt(money.refunded)).toString());
    exact("earnedFeeMinor", money.fee); exact("releasedSellerMinor", money.seller);
    assert.equal(await count("PaymentAllocation", 'WHERE "commissionRateBps"<>500 OR "grossAmountMinor"<>"platformFeeMinor"+"sellerAmountMinor"'), 0);
    assert.equal((await client.query('SELECT sum("totalAmountMinor"::numeric)::text AS total FROM "Payment" WHERE "paidAt" IS NOT NULL')).rows[0].total, EXPECTED.grossMinor);
    const brokenFinance = (await client.query(`SELECT c.id FROM "CheckoutOrder" c WHERE
      c."totalAmountMinor"<>(SELECT sum(o."itemsSubtotalMinor"::numeric) FROM "StoreOrder" o WHERE o."checkoutOrderId"=c.id)
      OR (c."successfulPaymentId" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "Payment" p WHERE p.id=c."successfulPaymentId"
        AND p."checkoutOrderId"=c.id AND p."paidAt" IS NOT NULL AND p."totalAmountMinor"=c."totalAmountMinor"))
      UNION ALL SELECT o.id FROM "StoreOrder" o WHERE o."itemsSubtotalMinor"<>(SELECT sum(i."lineTotalMinor"::numeric) FROM "OrderItem" i WHERE i."storeOrderId"=o.id)
      OR EXISTS (SELECT 1 FROM "OrderItem" i WHERE i."storeOrderId"=o.id AND (i."storeId"<>o."storeId" OR i.quantity<>1 OR i."lineTotalMinor"<>10000 OR i."unitPriceMinor"*i.quantity<>i."lineTotalMinor"))
      UNION ALL SELECT a.id FROM "PaymentAllocation" a JOIN "Payment" p ON p.id=a."paymentId" JOIN "StoreOrder" o ON o.id=a."storeOrderId"
      JOIN "CheckoutOrder" c ON c.id=o."checkoutOrderId" WHERE a."checkoutOrderId"<>c.id OR p."checkoutOrderId"<>c.id
        OR a."storeId"<>o."storeId" OR c."successfulPaymentId"<>p.id OR p."paidAt" IS NULL OR a."grossAmountMinor"<>o."itemsSubtotalMinor"
        OR a."platformFeeMinor"<>o."platformFeeMinor" OR a."sellerAmountMinor"<>o."sellerAmountMinor"`)).rows;
    assert.equal(brokenFinance.length, 0, "Payment → checkout → store order → item → allocation reconciliation");
    const storeFinance = (await client.query(`SELECT s.slug,sum(a."grossAmountMinor"::numeric)::text AS gross,
      COALESCE(sum(a."grossAmountMinor"::numeric) FILTER (WHERE a.status='REFUNDED'),0)::text AS refunded,
      COALESCE(sum(a."grossAmountMinor"::numeric) FILTER (WHERE a.status='HELD'),0)::text AS held,
      COALESCE(sum(a."grossAmountMinor"::numeric) FILTER (WHERE a.status='DISPUTED'),0)::text AS disputed,
      sum(a."sellerAmountMinor"::numeric) FILTER (WHERE a.status='RELEASED')::text AS available
      FROM "Store" s JOIN "PaymentAllocation" a ON a."storeId"=s.id GROUP BY s.slug ORDER BY s.slug`)).rows;
    assert.deepEqual(storeFinance, [
      {slug:"demo-forma",gross:"30000",refunded:"10000",held:"10000",disputed:"0",available:"9500"},
      {slug:"demo-obriy",gross:"20000",refunded:"0",held:"0",disputed:"10000",available:"9500"},
      {slug:"demo-papir",gross:"20000",refunded:"0",held:"10000",disputed:"0",available:"9500"},
      {slug:"demo-svitlo",gross:"30000",refunded:"10000",held:"10000",disputed:"0",available:"9500"},
    ]);
    const inventory = (await client.query(`SELECT
      sum("quantityDelta") FILTER (WHERE reason='INITIAL_STOCK')::integer AS initial,
      sum("quantityDelta")::integer AS final,
      count(*) FILTER (WHERE reason='PAYMENT_CAPTURE')::integer AS sales,
      count(*) FILTER (WHERE reason IN ('ORDER_CANCELLATION','RETURN_RESTOCK'))::integer AS restocks
      FROM "InventoryMovement"`)).rows[0];
    exact("initialStock", inventory.initial); exact("finalStock", inventory.final);
    exact("saleMovements", inventory.sales); exact("restockMovements", inventory.restocks);
    const stockErrors = (await client.query(`WITH targets AS (
      SELECT id,'PRODUCT' AS kind,"stockQuantity" AS stock FROM "Product" WHERE NOT "hasVariants"
      UNION ALL SELECT id,'VARIANT',"stockQuantity" FROM "ProductVariant"), movements AS (
      SELECT COALESCE("productId","variantId") AS id,CASE WHEN "variantId" IS NULL THEN 'PRODUCT' ELSE 'VARIANT' END AS kind,
      sum("quantityDelta") AS stock FROM "InventoryMovement" GROUP BY 1,2)
      SELECT t.id FROM targets t LEFT JOIN movements m ON t.id=m.id AND t.kind=m.kind
      WHERE t.stock IS DISTINCT FROM COALESCE(m.stock,0) OR t.stock<0`)).rows;
    assert.equal(stockErrors.length, 0, "Every SKU stock matches its complete movement ledger");
    const perStoreStock = (await client.query(`WITH targets AS (
      SELECT "storeId","stockQuantity" AS stock FROM "Product" WHERE NOT "hasVariants"
      UNION ALL SELECT "storeId","stockQuantity" FROM "ProductVariant")
      SELECT s.slug,sum(t.stock)::integer AS stock FROM "Store" s JOIN targets t ON t."storeId"=s.id GROUP BY s.slug ORDER BY s.slug`)).rows;
    assert.deepEqual(perStoreStock, ["demo-forma", "demo-obriy", "demo-papir", "demo-svitlo"].map(slug => ({ slug, stock: 520 })));
    for (const [key, type] of [["storeViews", "STORE_VIEW"], ["productViews", "PRODUCT_VIEW"],
      ["cartAdds", "ADD_TO_CART"], ["checkoutStarts", "CHECKOUT_STARTED"]] as const)
      exact(key, await count("AnalyticsEvent", `WHERE "eventType"='${type}'`));
    assert.equal(await count("CheckoutOrder", "WHERE status='PENDING_PAYMENT'"), 0, "No expiring fixture");
    assert.equal(await count("Store", "WHERE status='ACTIVE'"), 4);
    assert.equal(await count("Product", "WHERE \"publicationStatus\"='DRAFT'"), 4);
    assert.equal(await count("Product", 'WHERE NOT "hasVariants" AND "stockQuantity"=0'), 4);
    assert.equal(await count("Product", 'WHERE NOT "hasVariants" AND "stockQuantity"=2'), 4);
    assert.equal(await count("ProductReview"), 4); assert.equal(await count("StoreReview"), 4);
    assert.equal((await client.query(`SELECT count(*)::integer AS n FROM "Product" p WHERE NOT EXISTS (
      SELECT 1 FROM "ProductImage" i JOIN "UploadedFile" f ON f.id=i."uploadedFileId" JOIN "Store" s ON s.id=p."storeId"
      WHERE i."productId"=p.id AND f."productId"=p.id AND f."ownerUserId"=s."ownerId" AND f."deletedAt" IS NULL AND i."storageKey"=f."storageKey" AND i."isPrimary")`)).rows[0].n, 0,
      "Every product has an attached primary image with matching live upload identity");
    assert.equal((await client.query(`SELECT count(*) AS n FROM "ProductReview" r JOIN "OrderItem" i ON i.id=r."verifiedOrderItemId"
      JOIN "StoreOrder" o ON o.id=i."storeOrderId" WHERE o.status<>'COMPLETED' OR r."userId"<>o."buyerId" OR r."productId"<>i."productId"`)).rows[0].n, "0");
    assert.equal((await client.query(`SELECT count(*) AS n FROM "StoreReview" r JOIN "StoreOrder" o ON o.id=r."storeOrderId"
      WHERE o.status NOT IN ('COMPLETED','REFUNDED') OR r."userId"<>o."buyerId" OR r."storeId"<>o."storeId"`)).rows[0].n, "0");
    assert.ok(await count("Message") > 0); assert.ok(await count("Notification") > 0);
    const sections = (await client.query(`SELECT DISTINCT x.type::text AS type FROM "StoreSection" x JOIN "Store" s ON s."activePublishedDesignId"=x."designVersionId" WHERE x."isVisible" ORDER BY 1`)).rows.map(r => r.type);
    assert.deepEqual(sections, ["COLLECTION_LIST", "FEATURED_PRODUCTS", "HERO", "IMAGE_WITH_TEXT", "NEW_PRODUCTS", "PROMO_BANNER", "STORE_REVIEWS", "TEXT_BLOCK"]);
    const templates = (await client.query(`SELECT d.template::text AS template,count(*)::integer AS count FROM "Store" s JOIN "StoreDesignVersion" d ON d.id=s."activePublishedDesignId" GROUP BY 1 ORDER BY 1`)).rows;
    assert.deepEqual(templates, [{ template: "CLASSIC", count: 2 }, { template: "MODERN", count: 2 }]);
    const tables: Record<string, Snapshot> = {};
    for (const { tablename } of (await client.query("SELECT tablename FROM pg_tables WHERE schemaname='public' AND tablename<>'_prisma_migrations' ORDER BY tablename")).rows) {
      assert.match(tablename, /^[A-Za-z][A-Za-z0-9]*$/);
      const rows = (await client.query(`SELECT to_jsonb(t)::text AS row FROM "${tablename}" t`)).rows.map(r => r.row as string).sort();
      const digest = createHash("sha256"); for (const row of rows) digest.update(row).update("\n");
      tables[tablename] = { count: rows.length, sha256: digest.digest("hex") };
    }
    const media: Record<string, Snapshot> = {};
    const files = (await client.query(`SELECT "storageKey","sizeBytes",sha256 FROM "UploadedFile" WHERE "deletedAt" IS NULL
      UNION ALL SELECT "storageKey","sizeBytes",sha256 FROM "StorefrontMedia" WHERE "deletedAt" IS NULL`)).rows;
    assert.ok(files.length >= 80, "Every demo product needs genuine stored media");
    for (const file of files) {
      assert.match(file.storageKey, /^[a-f0-9-]{36}\.webp$/);
      const path = join(DEMO_UPLOAD_DIR, file.storageKey), stat = await lstat(path);
      assert.ok(stat.isFile() && !stat.isSymbolicLink()); assert.equal(stat.size, file.sizeBytes);
      const digest = createHash("sha256").update(await readFile(path)).digest("hex"); assert.equal(digest, file.sha256);
      media[file.storageKey] = { count: file.sizeBytes, sha256: digest };
    }
    const result = { controls, tables, media };
    if (previous) assert.deepEqual(result, previous, "Demo has changed since seed; rerun does not overwrite it");
    await client.query("COMMIT"); return result;
  } catch (error) { await client.query("ROLLBACK"); throw error; }
}
