import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import type { PrismaClient } from "../../src/generated/prisma/client.js";
import { deactivateFixtureCategories } from "./fixture-cleanup.js";

export type AnalyticsActor = { id: string; sessionId: string; bearer: string };
export function isolatedAnalyticsDatabase() {
  const url = process.env.DATABASE_TEST_URL;
  if (url) {
    const parsed = new URL(url);
    assert.ok(["postgres:", "postgresql:"].includes(parsed.protocol));
    assert.match(decodeURIComponent(parsed.pathname.slice(1)), /(?:^|[_-])test(?:ing)?(?:$|[_-])/i);
  }
  return url;
}

/** No application parser, serializer, analytics writer or aggregation is reused. */
export function analyticsFixtures(db: PrismaClient, sign: (id: string, sessionId: string) => Promise<string>) {
  const users = new Set<string>(), categories = new Set<string>();
  async function actor(id?: string, role: "USER" | "ADMIN" = "USER"): Promise<AnalyticsActor> {
    if (!id) id = (await db.user.create({ data: { email: `behavior-${randomUUID()}@example.invalid`,
      passwordHash: "fixture-only", firstName: "Independent", lastName: "Analytics fixture", role } })).id;
    users.add(id);
    const session = await db.authSession.create({ data: { userId: id, refreshTokenHash: randomUUID() + randomUUID(),
      expiresAt: new Date(Date.now() + 3_600_000) } });
    return { id, sessionId: session.id, bearer: `Bearer ${await sign(id, session.id)}` };
  }
  async function shop() {
    const owner = await actor(), slug = `behavior-${randomUUID()}`;
    const store = await db.store.create({ data: { ownerId: owner.id, name: "Independent analytics store", slug,
      shortDescription: "Independent fixture", status: "ACTIVE" } });
    const parent = await db.category.create({ data: { name: "Analytics parent", slug, path: slug } });
    const category = await db.category.create({ data: { name: "Analytics leaf", slug: "leaf", path: `${slug}/leaf`, parentId: parent.id } });
    categories.add(parent.id); categories.add(category.id);
    return { owner, store, parent, category };
  }
  async function product(f: { store: { id: string }; category: { id: string } }, variantProduct = false) {
    return db.$transaction(async tx => {
      const row = await tx.product.create({ data: { storeId: f.store.id, categoryId: f.category.id,
        name: "Independent analytics product", slug: `behavior-${randomUUID()}`, description: "Independent fixture",
        priceMinor: 100n, stockQuantity: variantProduct ? null : 30, hasVariants: variantProduct,
        publicationStatus: "ACTIVE", publishedAt: new Date("2026-01-01T00:00:00Z") } });
      if (!variantProduct) await tx.skuRegistry.create({ data: { storeId: f.store.id, productId: row.id, sku: `BEHAVIOR-${row.id.toUpperCase()}` } });
      return row;
    });
  }
  async function variants(f: Parameters<typeof product>[0]) {
    const item = await product(f, true);
    const rows = await db.$transaction(async tx => {
      const option = await tx.productOption.create({ data: { productId: item.id, name: "Size", position: 0,
        values: { create: [{ label: "Small", value: "small", position: 0 }, { label: "Large", value: "large", position: 1 }] } },
        include: { values: { orderBy: { position: "asc" } } } });
      const result = [];
      for (const value of option.values) {
        const row = await tx.productVariant.create({ data: { productId: item.id, storeId: f.store.id,
          combinationKey: value.id, stockQuantity: 30, optionValues: { create: { productOptionId: option.id, optionValueId: value.id } } } });
        await tx.skuRegistry.create({ data: { storeId: f.store.id, variantId: row.id, sku: `BEHAVIOR-${row.id.toUpperCase()}` } });
        result.push(row);
      }
      return result;
    });
    return { product: item, variants: rows };
  }
  async function cleanup() {
    await deactivateFixtureCategories(db, [...categories]);
    await db.authSession.updateMany({ where: { userId: { in: [...users] } }, data: { revokedAt: new Date() } });
    await db.user.updateMany({ where: { id: { in: [...users] } }, data: {
      status: "BLOCKED", blockedAt: new Date(), blockedReason: "Completed independent analytics fixture" } });
  }
  return { actor, shop, product, variants, users, categories, cleanup };
}

async function assertConnectedTestDatabase(pool: Pool) {
  const url = isolatedAnalyticsDatabase(); assert.ok(url, "Explicit isolated DATABASE_TEST_URL required");
  const result = await pool.query<{ name: string }>("SELECT current_database() AS name");
  assert.equal(result.rows[0]!.name, decodeURIComponent(new URL(url).pathname.slice(1)));
}

/** Seed known historical inputs with production constraints enabled, exact IDs only. */
export async function seedAnalyticsEvent(pool: Pool, input: {
  storeId: string; productId?: string; variantId?: string; userId?: string; sessionId?: string;
  type: "STORE_VIEW" | "PRODUCT_VIEW" | "ADD_TO_CART" | "CHECKOUT_STARTED";
  at: string; metadata?: object; key?: string;
}) {
  await assertConnectedTestDatabase(pool);
  const id = randomUUID(), sessionId = input.sessionId ?? randomUUID();
  const source = input.type === "ADD_TO_CART" ? "BACKEND_CART" : input.type === "CHECKOUT_STARTED" ? "BACKEND_CHECKOUT" : "PUBLIC_VIEW";
  const key = input.key ?? (source === "PUBLIC_VIEW"
    ? `${input.type}:${sessionId}:${input.productId ?? input.storeId}:${Math.floor(Date.parse(input.at) / 1_800_000)}`
    : `${input.type}:${randomUUID()}`);
  await pool.query(`INSERT INTO "AnalyticsEvent" ("id", "storeId", "productId", "variantId", "userId", "sessionId",
    "eventType", "source", "deduplicationKey", "metadata", "occurredAt", "receivedAt")
    VALUES ($1, $2, $3, $4, $5, $6, $7::"AnalyticsEventType", $8::"AnalyticsEventSource", $9, $10::jsonb, $11, $11)`,
    [id, input.storeId, input.productId ?? null, input.variantId ?? null, input.userId ?? null, sessionId,
      input.type, source, key, JSON.stringify(input.metadata ?? {}), input.at]);
  return id;
}

/** Fail only this fixture's insert. Existing triggers are never disabled/replaced. */
export async function analyticsInsertFault(pool: Pool, storeId: string, userId: string, type: "ADD_TO_CART" | "CHECKOUT_STARTED") {
  await assertConnectedTestDatabase(pool);
  for (const id of [storeId, userId]) assert.match(id, /^[a-f0-9-]{36}$/);
  const name = `analytics_fault_${randomUUID().replaceAll("-", "")}`;
  await pool.query(`CREATE FUNCTION "${name}"() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
    IF NEW."storeId" = '${storeId}'::uuid AND NEW."userId" = '${userId}'::uuid AND NEW."eventType" = '${type}'
      THEN RAISE EXCEPTION 'Independent analytics insert fault' USING ERRCODE = '23514', CONSTRAINT = '${name}'; END IF;
    RETURN NEW; END $$`);
  try { await pool.query(`CREATE TRIGGER "${name}" BEFORE INSERT ON "AnalyticsEvent" FOR EACH ROW EXECUTE FUNCTION "${name}"()`); }
  catch (error) { await pool.query(`DROP FUNCTION "${name}"()`); throw error; }
  return async () => {
    await pool.query(`DROP TRIGGER IF EXISTS "${name}" ON "AnalyticsEvent"`);
    await pool.query(`DROP FUNCTION IF EXISTS "${name}"()`);
  };
}
