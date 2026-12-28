import { Router, type Request, type RequestHandler, type Response } from "express";
import { requireAdmin } from "../auth/middleware.js";
import { ApiError } from "../errors.js";
import type { IdentityContext } from "../checkout/locks.js";
import { getAdminDashboard, getAdminFinance, getAdminOrderIndex, getAdminPayment, getAdminPayments } from "./reads.js";
import { noBody, noQuery, orderIndexInput, paymentsInput, uuidInput } from "./validation.js";

const actor = (res: Response): IdentityContext => ({ actorId: res.locals.identity!.user.id, sessionId: res.locals.identity!.sessionId });
const privateResponse: RequestHandler = (_req, res, next) => { res.setHeader("Cache-Control", "no-store"); next(); };
function readBody(req: Request) {
  if (req.get("Transfer-Encoding") !== undefined || Number(req.get("Content-Length") ?? 0) > 0)
    throw new ApiError(400, "VALIDATION_ERROR", "Цей запит не приймає тіло.");
  noBody.parse(req.body);
}
/** Full paths mounted at /api/v1. Existing /admin/orders exact lookup is independent. */
export function adminOperationsRouter() {
  const router = Router(), reads = [privateResponse, ...requireAdmin];
  router.get("/admin/finance", reads, async (req: Request, res: Response) => {
    readBody(req); noQuery.parse(req.query); res.json({ data: await getAdminFinance(actor(res)) });
  });
  router.get("/admin/finance/payments", reads, async (req: Request, res: Response) => {
    readBody(req); res.json({ data: await getAdminPayments(actor(res), paymentsInput.parse(req.query)) });
  });
  router.get("/admin/finance/payments/:paymentId", reads, async (req: Request, res: Response) => {
    readBody(req); noQuery.parse(req.query); res.json({ data: await getAdminPayment(actor(res), uuidInput.parse(req.params.paymentId)) });
  });
  router.get("/admin/dashboard", reads, async (req: Request, res: Response) => {
    readBody(req); noQuery.parse(req.query); res.json({ data: await getAdminDashboard(actor(res)) });
  });
  router.get("/admin/order-index", reads, async (req: Request, res: Response) => {
    readBody(req); res.json({ data: await getAdminOrderIndex(actor(res), orderIndexInput.parse(req.query)) });
  });
  return router;
}
