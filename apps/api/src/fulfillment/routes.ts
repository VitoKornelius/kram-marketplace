import { Router, type Request, type RequestHandler, type Response } from "express";
import { config } from "../config.js";
import { ApiError } from "../errors.js";
import { requireAdmin, requireIdentity } from "../auth/middleware.js";
import type { IdentityContext, OperationContext } from "../checkout/locks.js";
import { attentionInput, keyInput, noBody, noQuery, receiptInput, sellerOrdersInput, shipInput, uuidInput, versionInput } from "./validation.js";
import { confirmOrder, confirmReceipt, shipOrder, startProcessing } from "./service.js";
import { getSellerOrder, getSellerOrders, getShippedAttention } from "./reads.js";

const actor = (res: Response): IdentityContext => ({ actorId: res.locals.identity!.user.id, sessionId: res.locals.identity!.sessionId });
const privateResponse: RequestHandler = (_req, res, next) => { res.setHeader("Cache-Control", "no-store"); next(); };
const origin: RequestHandler = (req, _res, next) => {
  if (req.get("Origin") !== config.APP_ORIGIN) throw new ApiError(403, "ORIGIN_NOT_ALLOWED", "Виконайте дію зі сторінки маркетплейсу.");
  next();
};
function context(req: Request, res: Response): OperationContext {
  noQuery.parse(req.query);
  const key = req.get("Idempotency-Key");
  if (key === undefined) throw new ApiError(400, "IDEMPOTENCY_KEY_REQUIRED", "Передайте ключ повтору запиту.");
  return { ...actor(res), key: keyInput.parse(key), requestId: res.locals.requestId };
}
function readBody(req: Request) {
  if (req.get("Transfer-Encoding") !== undefined || Number(req.get("Content-Length") ?? 0) > 0)
    throw new ApiError(400, "VALIDATION_ERROR", "Цей запит не приймає тіло.");
  noBody.parse(req.body);
}
function send(res: Response, result: Awaited<ReturnType<typeof confirmOrder>>) {
  for (const [key, value] of Object.entries(result.headers ?? {})) res.setHeader(key, value);
  res.status(result.status).json(result.body);
}
/** Full paths, mounted at /api/v1; blocked paid obligations use this narrow identity-only allowlist. */
export function fulfillmentRouter() {
  const router = Router(), reads = [privateResponse, requireIdentity], writes = [...reads, origin];
  router.get("/seller/orders", reads, async (req: Request, res: Response) => {
    readBody(req); res.json({ data: await getSellerOrders(actor(res), sellerOrdersInput.parse(req.query)) });
  });
  router.get("/seller/orders/:storeOrderId", reads, async (req: Request, res: Response) => {
    readBody(req); noQuery.parse(req.query); res.json({ data: await getSellerOrder(actor(res), uuidInput.parse(req.params.storeOrderId)) });
  });
  router.post("/seller/orders/:storeOrderId/confirm", writes, async (req: Request, res: Response) =>
    send(res, await confirmOrder(context(req, res), uuidInput.parse(req.params.storeOrderId), versionInput.parse(req.body))));
  router.post("/seller/orders/:storeOrderId/start-processing", writes, async (req: Request, res: Response) =>
    send(res, await startProcessing(context(req, res), uuidInput.parse(req.params.storeOrderId), versionInput.parse(req.body))));
  router.post("/seller/orders/:storeOrderId/ship", writes, async (req: Request, res: Response) =>
    send(res, await shipOrder(context(req, res), uuidInput.parse(req.params.storeOrderId), shipInput.parse(req.body))));
  router.post("/orders/:storeOrderId/confirm-receipt", writes, async (req: Request, res: Response) =>
    send(res, await confirmReceipt(context(req, res), uuidInput.parse(req.params.storeOrderId), receiptInput.parse(req.body))));
  router.get("/admin/orders/shipped-attention", [privateResponse, ...requireAdmin], async (req: Request, res: Response) => {
    readBody(req); res.json({ data: await getShippedAttention(actor(res), attentionInput.parse(req.query)) });
  });
  return router;
}
