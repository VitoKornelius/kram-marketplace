import { Router, type RequestHandler } from "express";
import { rateLimit } from "express-rate-limit";
import { requireIdentity } from "../auth/middleware.js";
import { actor, readBody } from "../admin-users/context.js";
import { ApiError } from "../errors.js";
import { getSellerOverview, getSellerProducts, getSellerFinance, getSellerTransactions } from "./service.js";
import * as input from "./validation.js";

export const sellerAnalyticsNoStore: RequestHandler = (_req, res, next) => { res.setHeader("Cache-Control", "no-store"); next(); };
/** Full paths; mount at /api/v1 and install no-store before the application's JSON parser. */
export function sellerAnalyticsRouter() {
  const router = Router();
  const readLimit = rateLimit({ windowMs: 60000, limit: 120, standardHeaders: "draft-8", legacyHeaders: false,
    keyGenerator: (_req, res) => res.locals.identity!.user.id,
    handler: (_req, _res, next) => next(new ApiError(429, "RATE_LIMITED", "Забагато запитів. Спробуйте трохи згодом.")) });
  router.use(["/seller/analytics", "/seller/finance"], sellerAnalyticsNoStore, requireIdentity, readLimit);
  router.get("/seller/analytics/overview", async (req, res) => {
    readBody(req); res.json({ data: await getSellerOverview(actor(res), input.periodInput.parse(input.query(req.originalUrl))) });
  });
  router.get("/seller/analytics/products", async (req, res) => {
    readBody(req); res.json({ data: await getSellerProducts(actor(res), input.productsInput.parse(input.query(req.originalUrl))) });
  });
  router.get("/seller/finance", async (req, res) => {
    readBody(req); res.json({ data: await getSellerFinance(actor(res), input.periodInput.parse(input.query(req.originalUrl))) });
  });
  router.get("/seller/finance/transactions", async (req, res) => {
    readBody(req); res.json({ data: await getSellerTransactions(actor(res), input.transactionsInput.parse(input.query(req.originalUrl))) });
  });
  return router;
}
