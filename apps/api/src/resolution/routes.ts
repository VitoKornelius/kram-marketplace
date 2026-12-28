import { Router, type Request, type RequestHandler, type Response } from "express";
import type { ResolutionContext } from "@marketplace/shared";
import { config } from "../config.js";
import { ApiError } from "../errors.js";
import { requireAdmin, requireAuth, requireIdentity } from "../auth/middleware.js";
import type { IdentityContext, OperationContext } from "../checkout/locks.js";
import { addEvidence, cancelCheckout, cancelOrder, openDispute, resolveDispute, takeDispute } from "./service.js";
import { getAdminOrder, getAdminOrders, getDispute, getDisputes } from "./reads.js";
import { adminCancelInput, adminOrdersInput, buyerCancelInput, cancelCheckoutInput, disputeListInput, evidenceInput, keyInput,
  noBody, noQuery, openDisputeInput, resolveInput, sellerCancelInput, takeInput, uuidInput } from "./validation.js";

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
function send(res: Response, result: Awaited<ReturnType<typeof cancelOrder>>) {
  for (const [key, value] of Object.entries(result.headers ?? {})) res.setHeader(key, value);
  res.status(result.status).json(result.body);
}
/** Full paths mounted at /api/v1 after the existing shipped-attention route. Upload routes are separate. */
export function resolutionRouter() {
  const router = Router();
  router.post("/checkouts/:checkoutId/cancel", [privateResponse, ...requireAuth, origin], async (req: Request, res: Response) =>
    send(res, await cancelCheckout(context(req, res), uuidInput.parse(req.params.checkoutId), cancelCheckoutInput.parse(req.body))));
  for (const scope of ["BUYER", "SELLER", "ADMIN"] as const satisfies readonly ResolutionContext[]) {
    const prefix = scope === "BUYER" ? "" : scope === "SELLER" ? "/seller" : "/admin";
    const reads = [privateResponse, ...(scope === "ADMIN" ? requireAdmin : [requireIdentity])], writes = [...reads, origin];
    const cancelInput = scope === "BUYER" ? buyerCancelInput : scope === "SELLER" ? sellerCancelInput : adminCancelInput;
    router.post(`${prefix}/orders/:orderId/cancel`, writes, async (req: Request, res: Response) =>
      send(res, await cancelOrder(context(req, res), uuidInput.parse(req.params.orderId), scope, cancelInput.parse(req.body))));
    router.get(`${prefix}/disputes`, reads, async (req: Request, res: Response) => {
      readBody(req); res.json({ data: await getDisputes(actor(res), scope, disputeListInput.parse(req.query)) });
    });
    router.get(`${prefix}/disputes/:disputeId`, reads, async (req: Request, res: Response) => {
      readBody(req); noQuery.parse(req.query); res.json({ data: await getDispute(actor(res), uuidInput.parse(req.params.disputeId), scope) });
    });
    if (scope !== "ADMIN") router.post(`${prefix}/disputes/:disputeId/evidence`, writes, async (req: Request, res: Response) =>
      send(res, await addEvidence(context(req, res), uuidInput.parse(req.params.disputeId), scope, evidenceInput.parse(req.body))));
  }
  router.post("/orders/:orderId/disputes", [privateResponse, requireIdentity, origin], async (req: Request, res: Response) =>
    send(res, await openDispute(context(req, res), uuidInput.parse(req.params.orderId), openDisputeInput.parse(req.body))));
  router.post("/admin/disputes/:disputeId/take", [privateResponse, ...requireAdmin, origin], async (req: Request, res: Response) =>
    send(res, await takeDispute(context(req, res), uuidInput.parse(req.params.disputeId), takeInput.parse(req.body))));
  router.post("/admin/disputes/:disputeId/resolve", [privateResponse, ...requireAdmin, origin], async (req: Request, res: Response) =>
    send(res, await resolveDispute(context(req, res), uuidInput.parse(req.params.disputeId), resolveInput.parse(req.body))));
  router.get("/admin/orders", [privateResponse, ...requireAdmin], async (req: Request, res: Response) => {
    readBody(req); const input = adminOrdersInput.parse(req.query); res.json({ data: await getAdminOrders(actor(res), input.publicNumber) });
  });
  router.get("/admin/orders/:orderId", [privateResponse, ...requireAdmin], async (req: Request, res: Response) => {
    readBody(req); noQuery.parse(req.query); res.json({ data: await getAdminOrder(actor(res), uuidInput.parse(req.params.orderId)) });
  });
  return router;
}
