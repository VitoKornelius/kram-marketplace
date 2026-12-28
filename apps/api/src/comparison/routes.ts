import { Router, type Request, type Response, type RequestHandler } from "express";
import { config } from "../config.js";
import { ApiError } from "../errors.js";
import { requireAuth } from "../auth/middleware.js";
import { addInput, replaceInput, noBody, noComparisonQuery, parseComparisonSummaryQuery, uuidInput } from "./validation.js";
import { comparisonIndex, comparisonSummary, comparisonDetail, addComparison, replaceComparison, removeComparison } from "./service.js";

export const comparisonNoStore: RequestHandler = (_req, res, next) => { res.setHeader("Cache-Control", "no-store"); next(); };
function context(res: Response) { return { actorId: res.locals.identity!.user.id, sessionId: res.locals.identity!.sessionId }; }
function bodyless(req: Request): void {
  if (req.get("Transfer-Encoding") !== undefined || Number(req.get("Content-Length") ?? 0) > 0)
    throw new ApiError(400, "VALIDATION_ERROR", "Цей запит не приймає тіло.");
  noBody.parse(req.body);
}
export function comparisonRouter() {
  const router = Router();
  router.use(comparisonNoStore, requireAuth);
  router.use((req, _res, next) => {
    if (!["GET", "HEAD"].includes(req.method) && req.get("Origin") !== config.APP_ORIGIN)
      throw new ApiError(403, "ORIGIN_NOT_ALLOWED", "Виконайте дію зі сторінки маркетплейсу.");
    if (!["POST", "PATCH"].includes(req.method)) bodyless(req);
    next();
  });
  router.get("/", async (req, res) => {
    noComparisonQuery(req.originalUrl);
    res.json({ data: await comparisonIndex(context(res)) });
  });
  router.get("/summary", async (req, res) => {
    res.json({ data: await comparisonSummary(context(res), parseComparisonSummaryQuery(req.originalUrl)) });
  });
  router.get("/:categoryId", async (req, res) => {
    noComparisonQuery(req.originalUrl);
    res.json({ data: await comparisonDetail(context(res), uuidInput.parse(req.params.categoryId)) });
  });
  router.post("/:categoryId/items", async (req, res) => {
    noComparisonQuery(req.originalUrl);
    const input = addInput.parse(req.body);
    res.json({ data: await addComparison(context(res), uuidInput.parse(req.params.categoryId), input.productId, input.selectedVariantId) });
  });
  router.patch("/:categoryId/items/:productId", async (req, res) => {
    noComparisonQuery(req.originalUrl);
    const input = replaceInput.parse(req.body);
    res.json({ data: await replaceComparison(context(res), uuidInput.parse(req.params.categoryId), uuidInput.parse(req.params.productId), input.selectedVariantId, input.expectedSelectedVariantId) });
  });
  router.delete("/:categoryId/items/:productId", async (req, res) => {
    noComparisonQuery(req.originalUrl);
    res.json({ data: await removeComparison(context(res), uuidInput.parse(req.params.categoryId), uuidInput.parse(req.params.productId)) });
  });
  router.delete("/:categoryId", async (req, res) => {
    noComparisonQuery(req.originalUrl);
    res.json({ data: await removeComparison(context(res), uuidInput.parse(req.params.categoryId), null) });
  });
  return router;
}
