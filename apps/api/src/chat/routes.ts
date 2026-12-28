import { Router, type Request, type Response, type RequestHandler } from "express";
import { requireIdentity } from "../auth/middleware.js";
import { config } from "../config.js";
import { ApiError } from "../errors.js";
import { uuid, empty, keyInput, startInput, sendInput, readInput, listInput, pageInput, adminInput, query } from "./validation.js";
import { detail, list, start, send, messages, markRead, unreadCounts, type ChatContext } from "./service.js";
export const chatNoStore: RequestHandler = (_req, res, next) => { res.setHeader("Cache-Control", "no-store"); res.setHeader("X-Content-Type-Options", "nosniff"); next(); };
export const actor = (res: Response): ChatContext => ({ actorId: res.locals.identity!.user.id, sessionId: res.locals.identity!.sessionId, requestId: res.locals.requestId });
export const chatOrigin: RequestHandler = (req, _res, next) => { if (req.get("Origin") !== config.APP_ORIGIN) throw new ApiError(403, "ORIGIN_NOT_ALLOWED", "Виконайте дію зі сторінки маркетплейсу."); next(); };
export function operationKey(req: Request) { const value = req.get("Idempotency-Key"); if (value === undefined) throw new ApiError(400, "IDEMPOTENCY_KEY_REQUIRED", "Передайте ключ повтору запиту."); return keyInput.parse(value); }
export function bodyless(req: Request) { if (req.get("Transfer-Encoding") !== undefined || Number(req.get("Content-Length") ?? 0) > 0 || req.body !== undefined) throw new ApiError(400, "VALIDATION_ERROR", "Цей запит не приймає тіло."); }
export function chatRouter() {
  const router = Router();
  router.use(["/conversations", "/admin/conversations"], chatNoStore, requireIdentity);
  router.get("/conversations", async (req, res) => { bodyless(req); res.json({ data: await list(actor(res), listInput.parse(query(req.originalUrl))) }); });
  router.get("/conversations/unread-count", async (req, res) => { bodyless(req); empty.parse(query(req.originalUrl)); res.json({ data: await unreadCounts(actor(res)) }); });
  router.post("/conversations", chatOrigin, async (req, res) => { empty.parse(query(req.originalUrl)); const result = await start(actor(res), startInput.parse(req.body)); res.status(result.status).json({ data: result.data }); });
  router.post("/conversations/:id/messages", chatOrigin, async (req, res) => { empty.parse(query(req.originalUrl)); res.status(201).json({ data: await send(actor(res), uuid.parse(req.params.id), operationKey(req), sendInput.parse(req.body)) }); });
  router.put("/conversations/:id/read", chatOrigin, async (req, res) => { empty.parse(query(req.originalUrl)); res.json({ data: await markRead(actor(res), uuid.parse(req.params.id), readInput.parse(req.body).lastReadMessageId) }); });
  for (const prefix of ["", "/admin"]) {
    router.get(`${prefix}/conversations/:id`, async (req, res) => {
      bodyless(req); const q = query(req.originalUrl); const context = actor(res); if (prefix) context.admin = adminInput.parse(q); else empty.parse(q);
      res.json({ data: await detail(context, uuid.parse(req.params.id)) });
    });
    router.get(`${prefix}/conversations/:id/messages`, async (req, res) => {
      bodyless(req); const q = query(req.originalUrl); const context = actor(res);
      if (prefix) { context.admin = adminInput.parse({ ...(q.reportId ? { reportId: q.reportId } : {}), ...(q.disputeId ? { disputeId: q.disputeId } : {}) }); delete q.reportId; delete q.disputeId; }
      res.json({ data: await messages(context, uuid.parse(req.params.id), pageInput.parse(q)) });
    });
  }
  return router;
}
