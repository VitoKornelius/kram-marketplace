import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile, writeFile, link, unlink } from "node:fs/promises";
import { join } from "node:path";
import pg from "pg";
import { hashPassword } from "../dist/auth/crypto.js";

const catalog = JSON.parse(await readFile(new URL("../catalog/catalog.json", import.meta.url), "utf8"));
const dir = process.env.UPLOAD_DIR;
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const now = new Date();
const updated = row => ({ ...row, updatedAt: now });
const images = catalog.ProductImage;
const media = catalog.StorefrontMedia;

// Only static table names from the importer are used. All values are bound parameters.
async function insert(client, table, rows) {
  if (!rows.length) return;
  const keys = Object.keys(rows[0]);
  if (keys.some(key => !/^[A-Za-z][A-Za-z0-9]*$/.test(key))) throw Error("Invalid field");
  const cols = keys.map(k => '"' + k + '"').join(",");
  const params = [];
  const tuples = rows.map(row => "(" + keys.map(k => "$" + params.push(row[k])).join(",") + ")");
  await client.query('INSERT INTO "' + table + '" (' + cols + ') VALUES ' + tuples.join(","), params);
}

// Publish complete files atomically. An interrupted first run may leave identical files.
async function asset(row, id, verifyOnly) {
  if (!/^[a-f0-9]{64}$/.test(row.sha256) || !/^[a-f0-9-]{36}$/.test(id)) throw Error("Invalid media reference");
  const storageKey = id + ".webp";
  const path = join(dir, storageKey);
  if (!verifyOnly) {
    const bytes = await readFile(new URL("../catalog/media/" + row.sha256 + ".webp", import.meta.url));
    if (digest(bytes) !== row.sha256) throw Error("Invalid bundled photo");
    const tmp = join(dir, randomUUID() + ".tmp");
    await writeFile(tmp, bytes, { flag: "wx", mode: 0o600 });
    try { await link(tmp, path); }
    catch (e) { if (e.code !== "EEXIST") throw e; }
    finally { await unlink(tmp); }
  }
  const saved = await readFile(path);
  if (digest(saved) !== row.sha256) throw Error("Local photo differs; refusing to overwrite");
  return { id, storageKey, mimeType: "image/webp", width: row.width, height: row.height,
    sizeBytes: saved.length, sha256: row.sha256 };
}

async function populate(client, demoPassword) {
  const owners = new Map();
  for (const store of catalog.Store) {
    const id = randomUUID();
    owners.set(store.id, id);
    const passwordHash = await hashPassword(demoPassword ?? randomBytes(32).toString("hex"));
    await insert(client, "User", [updated({ id, email: store.slug + "@demo.kram.test", passwordHash,
      firstName: "Продавець", lastName: store.name, displayName: store.name, emailVerifiedAt: now })]);
  }
  await insert(client, "Category", catalog.Category.map(updated));
  await insert(client, "CategoryAttribute", catalog.CategoryAttribute.map(updated));
  await insert(client, "CategoryAttributeOption", catalog.CategoryAttributeOption.map(updated));
  await insert(client, "Store", catalog.Store.map(({ activePublishedDesignId, ...s }) =>
    updated({ ...s, ownerId: owners.get(s.id), status: "ACTIVE" })));
  const products = catalog.Product;
  const productOwners = new Map(products.map(p => [p.id, owners.get(p.storeId)]));
  await insert(client, "Product", products.map(({ sku, ...p }) =>
    updated({ ...p, createdAt: p.publishedAt, publicationStatus: "ACTIVE" })));
  await insert(client, "SkuRegistry", products.map(p =>
    ({ id: randomUUID(), storeId: p.storeId, productId: p.id, sku: p.sku })));
  await insert(client, "ProductAttributeValue", catalog.ProductAttributeValue.map(updated));
  await insert(client, "ProductAttributeOptionSelection", catalog.ProductAttributeOptionSelection);
  await insert(client, "InventoryMovement", products.filter(p => p.stockQuantity > 0).map(p => ({
    id: randomUUID(), storeId: p.storeId, productId: p.id, reason: "INITIAL_STOCK",
    quantityBefore: 0, quantityDelta: p.stockQuantity, quantityAfter: p.stockQuantity,
    operationKey: "catalog:" + p.id, actorUserId: owners.get(p.storeId)
  })));
  const uploads = [];
  for (const i of images) uploads.push({ ...await asset(i, i.uploadedFileId, false),
    productId: i.productId, ownerUserId: productOwners.get(i.productId) });
  await insert(client, "UploadedFile", uploads);
  await insert(client, "ProductImage", images.map(({ id, productId, uploadedFileId, altText, position, isPrimary }) =>
    ({ id, productId, uploadedFileId, altText, position, isPrimary,
      storageKey: uploadedFileId + ".webp", url: "/api/v1/media/" + uploadedFileId })));
  for (const m of media) await insert(client, "StorefrontMedia", [{
    ...await asset(m, m.id, false), storeId: m.storeId, ownerUserId: owners.get(m.storeId)
  }]);
  await insert(client, "Collection", catalog.Collection.map(updated));
  await insert(client, "CollectionProduct", catalog.CollectionProduct);
  // Sections and media may only be attached to drafts. Publish in the same transaction.
  await insert(client, "StoreDesignVersion", catalog.StoreDesignVersion.map(d =>
    ({ ...d, versionNumber: 1, createdByUserId: owners.get(d.storeId) })));
  await insert(client, "StoreSection", catalog.StoreSection.map(updated));
  await insert(client, "StoreDesignMedia", catalog.StoreDesignMedia.map(m => ({ ...m, isPublic: true })));
  for (const s of catalog.Store) {
    await client.query(`UPDATE "StoreDesignVersion" SET status='PUBLISHED',"publishedAt"=now()
      WHERE id=$1 AND "storeId"=$2`, [s.activePublishedDesignId, s.id]);
    await client.query('UPDATE "Store" SET "activePublishedDesignId"=$1 WHERE id=$2', [s.activePublishedDesignId, s.id]);
  }
}

async function verify(client) {
  for (const [name, rows] of [["Product", catalog.Product], ["ProductImage", images],
    ["StorefrontMedia", media], ["Store", catalog.Store], ["Collection", catalog.Collection]]) {
    const result = await client.query('SELECT id FROM "' + name + '" WHERE id = ANY($1::uuid[])', [rows.map(r => r.id)]);
    if (result.rowCount !== rows.length) throw Error("Missing catalog entries in " + name);
  }
  for (const i of images) await asset(i, i.uploadedFileId, true);
  for (const m of media) await asset(m, m.id, true);
  console.log("Verified 140 products, 251 product images and 9 storefronts.");
}

async function run(client, demo) {
  const action = process.argv[2];
  if (!["seed", "verify"].includes(action) || dir !== "/app/data/uploads") throw Error("Unexpected catalog target");
  if (catalog.Product.length !== 140 || images.length !== 251 || catalog.Store.length !== 9 ||
      new Set(images.filter(i => i.isPrimary).map(i => i.productId)).size !== 140) throw Error("Incomplete catalog");
  if (action === "verify") return verify(client);
  await client.query("BEGIN");
  try {
    await client.query("SELECT pg_advisory_xact_lock(140, 251)");
    const existing = await client.query(`SELECT 1 FROM "User" UNION ALL SELECT 1 FROM "Category" LIMIT 1`);
    if (existing.rowCount) {
      await client.query("ROLLBACK");
      console.log("Existing installation preserved. No catalog data changed.");
      return;
    }
    if (demo) await demo.requireEmptyBusinessDatabase(client);
    await populate(client, demo ? process.env.DEMO_ACCOUNT_PASSWORD : undefined);
    await verify(client);
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  }
}

let client;
try {
  if (process.env.DEMO_MODE) {
    const demo = await import("./demo/guard.ts");
    const target = demo.validateDemoEnvironment(process.env);
    await demo.validateDemoDirectories();
    if (await demo.readMarker()) {
      // Keep the original scenario verifier for installations created with the older demo.
      await import("./demo/index.ts");
    } else {
      client = await demo.acquireDemoDatabase(target.connectionString);
      await run(client, demo);
    }
  } else {
    const url = new URL(process.env.DATABASE_URL);
    if (url.host !== "db:5432" || url.pathname !== "/marketplace" || url.username !== "marketplace_runtime")
      throw Error("Unexpected local database");
    client = new pg.Client({ connectionString: url.href });
    await client.connect();
    await run(client);
  }
} catch (e) {
  console.error("Catalog initialization failed:", e.code ?? "", e.constraint ?? "",
    e.message.replace(/postgres(?:ql)?:\/\/\S+/gi, "[database]").slice(0, 180));
  process.exitCode = 1;
} finally {
  await client?.end();
}
