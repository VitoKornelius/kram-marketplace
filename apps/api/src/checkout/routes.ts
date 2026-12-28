import { Router, type Request, type Response, type RequestHandler } from "express";
import { rateLimit } from "express-rate-limit";
import { config } from "../config.js";
import { ApiError } from "../errors.js";
import { requireIdentity, requireActiveUser } from "../auth/middleware.js";
import { attemptInput, confirmInput, createInput, keyInput, noBody, noQuery, ordersInput, previewInput, uuidInput } from "./validation.js";
import { confirmDemoPayment, createCheckout, previewCheckout, retryPayment, type IdentityContext, type OperationContext } from "./service.js";
import { getCheckout, getOrder, getOrders, getPayment } from "./reads.js";

const actor = (res: Response): IdentityContext => ({ actorId: res.locals.identity!.user.id, sessionId: res.locals.identity!.sessionId });
function context(req: Request, res: Response): OperationContext {
  noQuery.parse(req.query);
  const key = req.get("Idempotency-Key");
  if (key === undefined) throw new ApiError(400, "IDEMPOTENCY_KEY_REQUIRED", "Передайте ключ повтору запиту.");
  return { ...actor(res), key: keyInput.parse(key), requestId: res.locals.requestId };
}
const origin: RequestHandler = (req, _res, next) => {
  if (req.get("Origin") !== config.APP_ORIGIN) throw new ApiError(403, "ORIGIN_NOT_ALLOWED", "Виконайте дію зі сторінки маркетплейсу.");
  next();
};
function readBody(req: Request) {
  if (req.get("Transfer-Encoding") !== undefined || Number(req.get("Content-Length") ?? 0) > 0)
    throw new ApiError(400, "VALIDATION_ERROR", "Цей запит не приймає тіло.");
  noBody.parse(req.body);
}
function send(res: Response, result: Awaited<ReturnType<typeof createCheckout>>) {
  for (const [key, value] of Object.entries(result.headers ?? {})) res.setHeader(key, value);
  res.status(result.status).json(result.body);
}
/** Mount at /api/v1. Middleware is restricted to these routes, leaving other API resources untouched. */
export function checkoutRouter() {
  const router = Router();
  const privateResponse: RequestHandler = (_req, res, next) => { res.setHeader("Cache-Control", "no-store"); next(); };
  const reads = [privateResponse, requireIdentity];
  const writes = [...reads, requireActiveUser, origin];
  const previews = rateLimit({ windowMs: 60000, limit: 20, standardHeaders: "draft-8", legacyHeaders: false,
    keyGenerator: (_req, res) => `user:${res.locals.identity!.user.id}`,
    handler: (_req, res) => res.status(429).json({ error: { code: "RATE_LIMITED", message: "Забагато попередніх переглядів. Спробуйте трохи пізніше.", requestId: res.locals.requestId } }) });
  router.post("/checkout/preview", writes, previews, async (req: Request, res: Response) => {
    noQuery.parse(req.query); res.json({ data: await previewCheckout(actor(res), previewInput.parse(req.body)) });
  });
  router.post("/checkouts", writes, async (req: Request, res: Response) => send(res, await createCheckout(context(req, res), createInput.parse(req.body))));
  router.get("/checkouts/:checkoutId", reads, async (req: Request, res: Response) => {
    readBody(req); noQuery.parse(req.query); res.json({ data: await getCheckout(actor(res), uuidInput.parse(req.params.checkoutId)) });
  });
  router.post("/checkouts/:checkoutId/payments", writes, async (req: Request, res: Response) => {
    const operation = context(req, res); attemptInput.parse(req.body);
    send(res, await retryPayment(operation, uuidInput.parse(req.params.checkoutId)));
  });
  router.post("/payments/:paymentId/confirm-demo", writes, async (req: Request, res: Response) =>
    send(res, await confirmDemoPayment(context(req, res), uuidInput.parse(req.params.paymentId), confirmInput.parse(req.body))));
  router.get("/payments/:paymentId", reads, async (req: Request, res: Response) => {
    readBody(req); noQuery.parse(req.query); res.json({ data: await getPayment(actor(res), uuidInput.parse(req.params.paymentId)) });
  });
  router.get("/orders", reads, async (req: Request, res: Response) => {
    readBody(req); res.json({ data: await getOrders(actor(res), ordersInput.parse(req.query)) });
  });
  router.get("/orders/:storeOrderId", reads, async (req: Request, res: Response) => {
    readBody(req); noQuery.parse(req.query); res.json({ data: await getOrder(actor(res), uuidInput.parse(req.params.storeOrderId)) });
  });
  return router;
}

