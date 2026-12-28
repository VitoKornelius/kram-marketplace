import { Router, type Request, type RequestHandler, type Response } from "express";
import { config } from "../config.js";
import { ApiError } from "../errors.js";
import { requireAdmin, requireIdentity } from "../auth/middleware.js";
import type { IdentityContext, OperationContext } from "../checkout/locks.js";
import { cancelReturn, decideReturn, denyReturnReceipt, receiveReturn, requestReturn, shipReturn } from "./service.js";
import { getReturn, getReturns } from "./reads.js";
import { adminReceiveInput, cancelInput, decideInput, denyInput, keyInput, listInput, noBody, noQuery, receiveInput,
  requestInput, shipInput, uuidInput } from "./validation.js";

const actor = (res: Response): IdentityContext => ({ actorId: res.locals.identity!.user.id, sessionId: res.locals.identity!.sessionId });
const privateResponse: RequestHandler = (_req, res, next) => { res.setHeader("Cache-Control", "no-store"); next(); };
const origin: RequestHandler = (req, _res, next) => {
  if (req.get("Origin") !== config.APP_ORIGIN) throw new ApiError(403, "ORIGIN_NOT_ALLOWED", "Виконайте дію зі сторінки маркетплейсу.");
  next();
};
function context(req: Request, res: Response): OperationContext {
  noQuery.parse(req.query); const key = req.get("Idempotency-Key");
  if (key === undefined) throw new ApiError(400, "IDEMPOTENCY_KEY_REQUIRED", "Передайте ключ повтору запиту.");
  return { ...actor(res), key: keyInput.parse(key), requestId: res.locals.requestId };
}
function readBody(req: Request) {
  if (req.get("Transfer-Encoding") !== undefined || Number(req.get("Content-Length") ?? 0) > 0)
    throw new ApiError(400, "VALIDATION_ERROR", "Цей запит не приймає тіло.");
  noBody.parse(req.body);
}
function send(res: Response, result: Awaited<ReturnType<typeof requestReturn>>) {
  for (const [key, value] of Object.entries(result.headers ?? {})) res.setHeader(key, value);
  res.status(result.status).json(result.body);
}
export function returnsRouter() {
  const router = Router(), buyer = [privateResponse, requireIdentity, origin], seller = [privateResponse, requireIdentity, origin], admin = [privateResponse, ...requireAdmin, origin];
  router.post("/orders/:orderId/returns", buyer, async (req: Request, res: Response) =>
    send(res, await requestReturn(context(req, res), uuidInput.parse(req.params.orderId), requestInput.parse(req.body))));
  for (const action of ["approve", "reject"] as const) router.post(`/seller/returns/:returnId/${action}`, seller, async (req: Request, res: Response) =>
    send(res, await decideReturn(context(req, res), uuidInput.parse(req.params.returnId), action === "approve" ? "APPROVE" : "REJECT", decideInput.parse(req.body))));
  router.post("/returns/:returnId/cancel", buyer, async (req: Request, res: Response) =>
    send(res, await cancelReturn(context(req, res), uuidInput.parse(req.params.returnId), cancelInput.parse(req.body))));
  router.post("/returns/:returnId/ship", buyer, async (req: Request, res: Response) =>
    send(res, await shipReturn(context(req, res), uuidInput.parse(req.params.returnId), shipInput.parse(req.body))));
  router.post("/seller/returns/:returnId/receive-and-refund", seller, async (req: Request, res: Response) =>
    send(res, await receiveReturn(context(req, res), uuidInput.parse(req.params.returnId), "SELLER", receiveInput.parse(req.body))));
  router.post("/admin/returns/:returnId/receive-and-refund", admin, async (req: Request, res: Response) =>
    send(res, await receiveReturn(context(req, res), uuidInput.parse(req.params.returnId), "ADMIN", adminReceiveInput.parse(req.body))));
  router.post("/admin/returns/:returnId/deny-receipt-and-release", admin, async (req: Request, res: Response) =>
    send(res, await denyReturnReceipt(context(req, res), uuidInput.parse(req.params.returnId), denyInput.parse(req.body))));
  for (const scope of ["BUYER", "SELLER", "ADMIN"] as const) {
    const prefix = scope === "BUYER" ? "" : scope === "SELLER" ? "/seller" : "/admin", reads = [privateResponse, ...(scope === "ADMIN" ? requireAdmin : [requireIdentity])];
    router.get(`${prefix}/returns`, reads, async (req: Request, res: Response) => {
      readBody(req); res.json({ data: await getReturns(actor(res), scope, listInput.parse(req.query)) });
    });
    router.get(`${prefix}/returns/:returnId`, reads, async (req: Request, res: Response) => {
      readBody(req); noQuery.parse(req.query); res.json({ data: await getReturn(actor(res), uuidInput.parse(req.params.returnId), scope) });
    });
  }
  return router;
}
