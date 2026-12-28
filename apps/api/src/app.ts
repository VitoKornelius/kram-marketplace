import { notificationsNoStore, notificationsRouter } from "./notifications/routes.js";
import { sellerAnalyticsNoStore, sellerAnalyticsRouter } from "./seller-analytics/routes.js";
import { analyticsViewsNoStore, analyticsViewsRouter } from "./analytics-events/routes.js";
import { chatNoStore, chatRouter } from "./chat/routes.js";
import { chatMediaRouter } from "./chat-media/routes.js";
import express, { type Request, type Response } from "express";
import { randomUUID } from "node:crypto";
import helmet from "helmet";
import cookieParser from "cookie-parser";
import pino from "pino";
import { pinoHttp } from "pino-http";
import { config } from "./config.js";
import { db } from "./db.js";
import { authRouter } from "./auth/routes.js";
import { requireAdmin, userDTO } from "./auth/middleware.js";
import { errorHandler } from "./errors.js";
import { sellerStoreRouter, adminStoresRouter } from "./stores/routes.js";
import { categoriesRouter, adminCategoriesRouter } from "./categories/routes.js";
import { productsRouter, sellerProductsRouter, sellerInventoryRouter, adminProductsRouter } from "./products/routes.js";
import { mediaRouter } from "./media/routes.js";
import { storefrontMediaRouter } from "./storefront-media/routes.js";
import { sellerCollectionsRouter, sellerDesignsRouter, storefrontRouter } from "./storefront/routes.js";
import { cartRouter } from "./cart/routes.js";
import { favoritesNoStore, favoritesRouter } from "./favorites/routes.js";
import { comparisonNoStore, comparisonRouter } from "./comparison/routes.js";
import { checkoutRouter } from "./checkout/routes.js";
import { fulfillmentRouter } from "./fulfillment/routes.js";
import { resolutionRouter } from "./resolution/routes.js";
import { resolutionMediaRouter } from "./resolution-media/routes.js";
import { returnsRouter } from "./returns/routes.js";
import { reviewsRouter } from "./reviews/routes.js";
import { adminUsersRouter } from "./admin-users/routes.js";
import { platformSettingsRouter } from "./platform-settings/routes.js";
import { adminAuditRouter } from "./admin-audit/routes.js";
import { adminOperationsRouter } from "./admin-operations/routes.js";
import { reportsRouter } from "./reports/routes.js";
import { discoveryRouter } from "./discovery/routes.js";
import { storeSettingsRouter } from "./store-settings/routes.js";
export const logger = pino({ level: config.LOG_LEVEL });
export function createApp(options: Parameters<typeof authRouter>[0] = {}) {
const app = express();
app.disable("x-powered-by");
// Local API port is loopback-only; Nginx overwrites X-Forwarded-For.
app.set("trust proxy", 1);
app.use(helmet({ referrerPolicy: { policy: "no-referrer" } }));
app.use((req, res, next) => {
  const requestId = randomUUID();
  res.locals.requestId = requestId;
  res.setHeader("X-Request-Id", requestId);
  next();
});
app.use(pinoHttp({ logger, genReqId: (_req, res) => String(res.getHeader("X-Request-Id")),
  // Allowlist fields: URLs, headers, errors and bodies can contain credentials.
  serializers: { req: req => ({ id: req.id, method: req.method }), res: res => ({ statusCode: res.statusCode }), err: () => ({ type: "RequestError" }) },
  autoLogging: { ignore: req => req.url === "/api/v1/health" || req.url === "/api/v1/ready" } }));
app.use("/api/v1/favorites", favoritesNoStore);
app.use("/api/v1/comparisons", comparisonNoStore);
app.use(["/api/v1/conversations", "/api/v1/admin/conversations"], chatNoStore);
app.use(["/api/v1/notifications", "/api/v1/admin/notifications", "/api/v1/notification-preferences"], notificationsNoStore);
app.use(["/api/v1/seller/analytics", "/api/v1/seller/finance"], sellerAnalyticsNoStore);
app.use("/api/v1/analytics", analyticsViewsNoStore, express.json({ limit: "2kb" }));
app.use(express.json({ limit: "1mb" }));
app.use(cookieParser());
app.get("/api/v1/health", (_req, res) => res.json({ data: { status: "ok", service: "marketplace-api" } }));
app.get("/api/v1/ready", async (_req, res) => {
  try {
    await db.$queryRaw`SELECT 1`;
    res.json({ data: { status: "ready", database: "connected" } });
  } catch {
    res.status(503).json({ error: { code: "DATABASE_UNAVAILABLE", message: "База даних тимчасово недоступна.", requestId: res.locals.requestId } });
  }
});
app.use("/api/v1/auth", authRouter(options));
app.use("/api/v1/cart", cartRouter());
app.use("/api/v1/favorites", favoritesRouter());
app.use("/api/v1/comparisons", comparisonRouter());
app.use("/api/v1", checkoutRouter());
app.use("/api/v1", fulfillmentRouter());
app.use("/api/v1", resolutionRouter());
app.use("/api/v1", resolutionMediaRouter());
app.use("/api/v1", returnsRouter());
app.use("/api/v1", reviewsRouter());
app.use("/api/v1", adminUsersRouter());
app.use("/api/v1", platformSettingsRouter());
app.use("/api/v1", adminAuditRouter());
app.use("/api/v1", adminOperationsRouter());
app.use("/api/v1", reportsRouter());
app.use("/api/v1", discoveryRouter());
app.use("/api/v1", storeSettingsRouter());
app.use("/api/v1", chatRouter());
app.use("/api/v1", notificationsRouter());
app.use("/api/v1", sellerAnalyticsRouter());
app.use("/api/v1", analyticsViewsRouter());
app.use("/api/v1", chatMediaRouter());
app.use("/api/v1/seller/store", sellerStoreRouter());
app.use("/api/v1/admin/stores", adminStoresRouter());
app.use("/api/v1/categories", categoriesRouter());
app.use("/api/v1/admin/categories", adminCategoriesRouter());
app.use("/api/v1", mediaRouter());
app.use("/api/v1", storefrontMediaRouter());
app.use("/api/v1/seller/collections", sellerCollectionsRouter());
app.use("/api/v1/seller/store/designs", sellerDesignsRouter());
app.use("/api/v1/stores", storefrontRouter());
app.use("/api/v1/products", productsRouter());
app.use("/api/v1/seller/products", sellerProductsRouter());
app.use("/api/v1/seller/inventory", sellerInventoryRouter());
app.use("/api/v1/admin/products", adminProductsRouter());
app.get("/api/v1/admin/session", requireAdmin, (_req: Request, res: Response) => {
  res.setHeader("Cache-Control", "no-store");
  res.json({ data: { user: userDTO(res.locals.identity!.user) } });
});
app.use((_req, res) => res.status(404).json({ error: { code: "RESOURCE_NOT_FOUND", message: "Ресурс не знайдено.", requestId: res.locals.requestId } }));
app.use(errorHandler);
return app;
}
export const app = createApp();
