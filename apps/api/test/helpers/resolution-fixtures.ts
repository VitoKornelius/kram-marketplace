import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Express } from "express";
import { Client } from "pg";
import request, { type Response } from "supertest";
import type { BuyerCheckoutDTO, BuyerStoreOrderDTO, CheckoutCreatedReceipt, CheckoutDeliveryInput,
  DisputeDetailDTO, DisputeReceipt, FulfillmentReceipt, SellerStoreOrderDTO } from "@marketplace/shared";
import type { PrismaClient } from "../../src/generated/prisma/client.js";
import { deactivateFixtureCategories } from "./fixture-cleanup.js";

export type ResolutionActor = { id: string; bearer: string; sessionId: string };
export const resolutionDelivery: CheckoutDeliveryInput = {
  recipientFirstName: "Олена", recipientLastName: "Покупчиня", recipientPhone: "+380501234567",
  recipientEmail: "resolution@example.invalid", city: "Київ", deliveryMethod: "BRANCH",
  requestedCarrier: "Перевізник", branchNumber: "12", addressLine: null, postalCode: null,
  deliveryNote: "Приватний знімок доставки",
};
export const exact = (value: unknown) => JSON.stringify(value, (_key, item) => typeof item === "bigint" ? item.toString() : item);
export function errorCode(response: Response, expected: string) {
  assert.equal(response.body.error.code, expected); assert.ok(response.body.error.requestId);
}

/** Real checkout/capture/fulfillment requests; direct writes only create isolated catalogue/auth fixtures. */
export function resolutionFixtures(db: PrismaClient, app: Express, signAccess: (id: string, sessionId: string) => Promise<string>, databaseUrl: string) {
  const prefix = `resolution-${randomUUID().slice(0, 8)}`, actors: string[] = [], categories: string[] = [];
  let serial: Client | undefined, settingReady = false;
  let originalSetting: { id: string; value: unknown; version: number; updatedByAdminId: string } | null = null;
  async function actor(role: "USER" | "ADMIN" = "USER"): Promise<ResolutionActor> {
    const user = await db.user.create({ data: { email: `${prefix}-${randomUUID()}@example.invalid`, firstName: "Resolution",
      lastName: "Fixture", passwordHash: "unused-resolution-fixture-hash", role } });
    actors.push(user.id);
    const session = await db.authSession.create({ data: { userId: user.id, refreshTokenHash: randomUUID() + randomUUID(),
      expiresAt: new Date(Date.now() + 3600000) } });
    return { id: user.id, sessionId: session.id, bearer: `Bearer ${await signAccess(user.id, session.id)}` };
  }
  function post(path: string, as: ResolutionActor, body: object, key = randomUUID()) {
    return request(app).post(`/api/v1${path}`).set("Authorization", as.bearer).set("Origin", process.env.APP_ORIGIN!)
      .set("Idempotency-Key", key).send(body);
  }
  function get(path: string, as: ResolutionActor) { return request(app).get(`/api/v1${path}`).set("Authorization", as.bearer); }
  async function shop(owner = undefined as ResolutionActor | undefined) {
    owner ??= await actor(); const slug = `${prefix}-${randomUUID()}`;
    const category = await db.category.create({ data: { name: "Resolution fixture", slug, path: slug, status: "ACTIVE" } });
    categories.push(category.id);
    const store = await db.store.create({ data: { ownerId: owner.id, name: "Крамниця спорів", slug,
      shortDescription: "Isolated resolution fixture", status: "ACTIVE" } });
    return { owner, store, category };
  }
  async function product(store: Awaited<ReturnType<typeof shop>>, variant = false, priceMinor = 10000n) {
    const slug = `${prefix}-${randomUUID()}`;
    return db.$transaction(async tx => {
      const row = await tx.product.create({ data: { storeId: store.store.id, categoryId: store.category.id, name: "Історичний товар",
        slug, description: "<p>Resolution fixture</p>", priceMinor, stockQuantity: variant ? null : 20,
        hasVariants: variant, publicationStatus: "ACTIVE", publishedAt: new Date() } });
      let variantId: string | null = null;
      if (variant) {
        const option = await tx.productOption.create({ data: { productId: row.id, name: "Колір", position: 0 } });
        const value = await tx.productOptionValue.create({ data: { productOptionId: option.id, label: "Синій", value: "blue", position: 0 } });
        const child = await tx.productVariant.create({ data: { productId: row.id, storeId: store.store.id,
          combinationKey: value.id, stockQuantity: 20 } });
        await tx.productVariantOptionValue.create({ data: { variantId: child.id, productOptionId: option.id, optionValueId: value.id } });
        await tx.skuRegistry.create({ data: { storeId: store.store.id, variantId: child.id, sku: `RV-${randomUUID().toUpperCase()}` } });
        variantId = child.id;
      } else await tx.skuRegistry.create({ data: { storeId: store.store.id, productId: row.id, sku: `RS-${randomUUID().toUpperCase()}` } });
      return { ...row, variantId };
    });
  }
  type Product = Awaited<ReturnType<typeof product>>;
  async function checkout(buyer: ResolutionActor, lines: { product: Product; quantity?: number }[], pay = true) {
    for (const line of lines) await post("/cart/items", buyer, { productId: line.product.id,
      variantId: line.product.variantId, quantity: line.quantity ?? 1 }).expect(201);
    const cart = (await get("/cart", buyer).expect(200)).body.data;
    const quote = (await post("/checkout/preview", buyer, { expectedCartVersion: cart.version, delivery: resolutionDelivery }).expect(200)).body.data;
    const created = (await post("/checkouts", buyer, { quoteId: quote.quoteId, quoteToken: quote.quoteToken }).expect(201)).body.data as CheckoutCreatedReceipt;
    if (pay) await post(`/payments/${created.paymentId}/confirm-demo`, buyer, { outcome: "SUCCESS" }).expect(200);
    const read = (await get(`/checkouts/${created.checkoutId}`, buyer).expect(200)).body.data as BuyerCheckoutDTO;
    return { created, read };
  }
  async function advance(owner: ResolutionActor, id: string, version: number, to: "PAID" | "CONFIRMED" | "PROCESSING" | "SHIPPED") {
    if (to === "PAID") return version;
    let receipt = (await post(`/seller/orders/${id}/confirm`, owner, { expectedVersion: version }).expect(200)).body.data as FulfillmentReceipt;
    if (to === "CONFIRMED") return receipt.version;
    receipt = (await post(`/seller/orders/${id}/start-processing`, owner, { expectedVersion: receipt.version }).expect(200)).body.data as FulfillmentReceipt;
    if (to === "PROCESSING") return receipt.version;
    receipt = (await post(`/seller/orders/${id}/ship`, owner, { expectedVersion: receipt.version,
      carrier: "Resolution carrier", trackingNumber: `R-${randomUUID()}` }).expect(200)).body.data as FulfillmentReceipt;
    return receipt.version;
  }
  async function buyerOrder(buyer: ResolutionActor, id: string): Promise<BuyerStoreOrderDTO> {
    return (await get(`/orders/${id}`, buyer).expect(200)).body.data;
  }
  async function sellerOrder(owner: ResolutionActor, id: string): Promise<SellerStoreOrderDTO> {
    return (await get(`/seller/orders/${id}`, owner).expect(200)).body.data;
  }
  async function open(buyer: ResolutionActor, owner: ResolutionActor, order: { id: string; version: number }) {
    const version = await advance(owner, order.id, order.version, "SHIPPED");
    return (await post(`/orders/${order.id}/disputes`, buyer, { expectedVersion: version,
      reason: "NOT_RECEIVED", description: "Товар не отримано, прошу перевірити відправлення." }).expect(201)).body.data as DisputeReceipt;
  }
  async function dispute(as: ResolutionActor, id: string, scope: "BUYER" | "SELLER" | "ADMIN" = "BUYER"): Promise<DisputeDetailDTO> {
    const prefix = scope === "BUYER" ? "" : scope === "SELLER" ? "/seller" : "/admin";
    return (await get(`${prefix}/disputes/${id}`, as).expect(200)).body.data;
  }
  async function stock(products: Product[]) {
    return exact(await db.product.findMany({ where: { id: { in: products.map(value => value.id) } }, orderBy: { id: "asc" },
      include: { variants: { orderBy: { id: "asc" } } } }));
  }
  /** Full business graph, deliberately excluding idempotency records that may cache a rejection. */
  async function businessState(checkoutId: string) {
    const checkout = await db.checkoutOrder.findUniqueOrThrow({ where: { id: checkoutId }, include: {
      deliverySnapshot: true, payments: { orderBy: { id: "asc" } }, storeOrders: { orderBy: { id: "asc" }, include: {
        items: { orderBy: { id: "asc" } }, shipment: true, cancellation: true, returnRequest: true,
        statusHistory: { orderBy: { id: "asc" } }, paymentAllocation: { include: { statusHistory: { orderBy: { id: "asc" } } } },
        dispute: { include: { evidence: { orderBy: { id: "asc" } }, uploadedFiles: { orderBy: { id: "asc" } } } },
      } } } });
    const entityIds = [checkout.id, ...checkout.storeOrders.flatMap(order => [order.id, ...(order.dispute ? [order.dispute.id] : [])])];
    return exact({ checkout,
      movements: await db.inventoryMovement.findMany({ where: { orderItem: { storeOrder: { checkoutOrderId: checkoutId } } }, orderBy: { id: "asc" } }),
      notifications: await db.notification.findMany({ where: { entityId: { in: entityIds } }, orderBy: { id: "asc" } }),
      audits: await db.adminAuditLog.findMany({ where: { entityId: { in: entityIds } }, orderBy: { id: "asc" } }),
      products: await db.product.findMany({ where: { id: { in: checkout.storeOrders.flatMap(order => order.items.map(item => item.productId)) } },
        orderBy: { id: "asc" }, include: { variants: { orderBy: { id: "asc" } } } }),
      cart: await db.cart.findUnique({ where: { userId: checkout.buyerId }, include: { items: { orderBy: { id: "asc" } } } }),
    });
  }
  async function setup() {
    serial = new Client({ connectionString: databaseUrl }); await serial.connect(); await serial.query("SELECT pg_advisory_lock(42010, 1)");
    originalSetting = await db.platformSetting.findUnique({ where: { key: "commissionRateBps" } }); const admin = await actor("ADMIN");
    await db.platformSetting.upsert({ where: { key: "commissionRateBps" }, create: { key: "commissionRateBps", value: 500, updatedByAdminId: admin.id },
      update: { value: 500, version: { increment: 1 }, updatedByAdminId: admin.id } }); settingReady = true;
  }
  async function retire() {
    try {
      if (settingReady) {
        if (originalSetting) await serial!.query('UPDATE "PlatformSetting" SET "value" = $1::jsonb, "version" = $2, "updatedByAdminId" = $3, "updatedAt" = clock_timestamp() WHERE "id" = $4',
          [JSON.stringify(originalSetting.value), originalSetting.version, originalSetting.updatedByAdminId, originalSetting.id]);
        else await db.platformSetting.delete({ where: { key: "commissionRateBps" } });
      }
      await deactivateFixtureCategories(db, categories);
      await db.authSession.updateMany({ where: { userId: { in: actors } }, data: { revokedAt: new Date() } });
      await db.user.updateMany({ where: { id: { in: actors } }, data: { status: "BLOCKED", blockedAt: new Date(), blockedReason: "Completed isolated resolution fixture" } });
    } finally { if (serial) { await serial.query("SELECT pg_advisory_unlock(42010, 1)"); await serial.end(); } }
  }
  return { actor, post, get, shop, product, checkout, advance, buyerOrder, sellerOrder, open, dispute, stock, businessState, setup, retire };
}
