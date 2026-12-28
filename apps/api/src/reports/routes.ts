import { Router, type Request, type RequestHandler, type Response } from "express";
import { requireAdmin, requireAuth, requireIdentity } from "../auth/middleware.js";
import { config } from "../config.js";
import { ApiError } from "../errors.js";
import type { IdentityContext, OperationContext } from "../checkout/locks.js";
import { createReport, changeReport, resolveReport } from "./service.js";
import { listOwnReports, listAdminReports, getOwnReport, getAdminReport } from "./reads.js";
import * as input from "./validation.js";

const actor = (res: Response): IdentityContext => ({ actorId: res.locals.identity!.user.id, sessionId: res.locals.identity!.sessionId });
const noStore: RequestHandler = (_req, res, next) => { res.setHeader("Cache-Control", "no-store"); next(); };
const origin: RequestHandler = (req, _res, next) => {
  if (req.get("Origin") !== config.APP_ORIGIN) throw new ApiError(403, "ORIGIN_NOT_ALLOWED", "Виконайте дію зі сторінки маркетплейсу.");
  next();
};
function context(req: Request, res: Response): OperationContext {
  input.noQuery.parse(req.query);
  const key = req.get("Idempotency-Key");
  if (key === undefined) throw new ApiError(400, "IDEMPOTENCY_KEY_REQUIRED", "Передайте ключ повтору запиту.");
  return { ...actor(res), key: input.keyInput.parse(key), requestId: res.locals.requestId };
}
function readBody(req: Request) {
  if (req.get("Transfer-Encoding") !== undefined || Number(req.get("Content-Length") ?? 0) > 0)
    throw new ApiError(400, "VALIDATION_ERROR", "Цей запит не приймає тіло.");
  input.noBody.parse(req.body);
}
function send(res: Response, result: Awaited<ReturnType<typeof createReport>>) {
  for (const [name, value] of Object.entries(result.headers ?? {})) res.setHeader(name, value);
  res.status(result.status).json(result.body);
}
/** Full paths; mount once at /api/v1. */
export function reportsRouter() {
  const router = Router(), writes = [noStore, ...requireAuth, origin], adminWrites = [noStore, ...requireAdmin, origin];
  router.post("/reports", writes, async (req: Request, res: Response) => send(res, await createReport(context(req, res), input.createInput.parse(req.body))));
  router.get("/reports/mine", [noStore, requireIdentity], async (req: Request, res: Response) => {
    readBody(req); res.json({ data: await listOwnReports(actor(res), input.mineInput.parse(req.query)) });
  });
  router.get("/reports/:reportId", [noStore, requireIdentity], async (req: Request, res: Response) => {
    readBody(req); input.noQuery.parse(req.query);
    res.json({ data: await getOwnReport(actor(res), input.uuidInput.parse(req.params.reportId)) });
  });
  router.get("/admin/reports", [noStore, ...requireAdmin], async (req: Request, res: Response) => {
    readBody(req); res.json({ data: await listAdminReports(actor(res), input.adminInput.parse(req.query)) });
  });
  router.get("/admin/reports/:reportId", [noStore, ...requireAdmin], async (req: Request, res: Response) => {
    readBody(req); input.noQuery.parse(req.query);
    res.json({ data: await getAdminReport(actor(res), input.uuidInput.parse(req.params.reportId)) });
  });
  for (const action of ["TAKE", "REJECT"] as const) router.post(`/admin/reports/:reportId/${action.toLowerCase()}`, adminWrites,
    async (req: Request, res: Response) => send(res, await changeReport(context(req, res), input.uuidInput.parse(req.params.reportId), action, input.actionInput.parse(req.body))));
  router.post("/admin/reports/:reportId/resolve", adminWrites, async (req: Request, res: Response) =>
    send(res, await resolveReport(context(req, res), input.uuidInput.parse(req.params.reportId), input.resolveInput.parse(req.body))));
  return router;
}
