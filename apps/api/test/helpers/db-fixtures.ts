import { randomUUID } from "node:crypto";
import { Pool, type PoolClient } from "pg";

// Deliberate opt-in: never use DATABASE_URL or an implicit local database.
export function poolForTests(): Pool | null {
  const connectionString = process.env.DATABASE_TEST_URL;
  return connectionString
    ? new Pool({ connectionString, max: 2, connectionTimeoutMillis: 10_000 })
    : null;
}

export async function withRollback<T>(
  pool: Pool,
  operation: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    return await operation(client);
  } finally {
    try {
      await client.query("ROLLBACK");
    } finally {
      client.release();
    }
  }
}

export async function createUserStore(client: PoolClient) {
  const userId = randomUUID();
  const storeId = randomUUID();
  await client.query(
    `INSERT INTO "User" ("id", "email", "passwordHash", "firstName", "lastName", "updatedAt")
     VALUES ($1, $2, 'test-only-not-an-auth-credential', 'DB', 'Fixture', now())`,
    [userId, `db-test-${userId}@example.invalid`],
  );
  await client.query(
    `INSERT INTO "Store" ("id", "ownerId", "name", "slug", "shortDescription", "updatedAt")
     VALUES ($1, $2, 'DB fixture store', $3, 'Isolated database test fixture', now())`,
    [storeId, userId, `db-test-${storeId}`],
  );
  return { userId, storeId };
}

export async function createCatalogFixture(client: PoolClient) {
  const { userId, storeId } = await createUserStore(client);
  const categoryId = randomUUID();
  const productId = randomUUID();
  const skuId = randomUUID();
  const sku = `TEST-${productId.toUpperCase()}`;
  await client.query(
    `INSERT INTO "Category" ("id", "name", "slug", "path", "updatedAt")
     VALUES ($1, 'DB fixture category', $2, $2, now())`,
    [categoryId, `db-test-${categoryId}`],
  );
  await client.query(
    `INSERT INTO "Product"
       ("id", "storeId", "categoryId", "name", "slug", "description", "priceMinor", "stockQuantity", "updatedAt")
     VALUES ($1, $2, $3, 'DB fixture product', $4, 'Fixture', 10000, 10, now())`,
    [productId, storeId, categoryId, `db-test-${productId}`],
  );
  await client.query(
    `INSERT INTO "SkuRegistry" ("id", "storeId", "sku", "productId") VALUES ($1, $2, $3, $4)`,
    [skuId, storeId, sku, productId],
  );
  return { userId, storeId, categoryId, productId, skuId, sku };
}
