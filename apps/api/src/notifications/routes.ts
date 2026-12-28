import { Router, type Request, type Response, type RequestHandler } from "express";
import { rateLimit } from "express-rate-limit";
import { requireAdmin, requireIdentity } from "../auth/middleware.js";
import { config } from "../config.js";
import { ApiError } from "../errors.js";
import type { IdentityContext, OperationContext } from "../checkout/locks.js";
import { send, readBody } from "../admin-users/context.js";
import { getNotificationPreferences, listNotifications, unreadNotifications } from "./reads.js";
import { markNotificationRead, markAllNotificationsRead, updateNotificationPreferences } from "./service.js";
import * as input from "./validation.js";

export const notificationsNoStore: RequestHandler = (_req, res, next) => { res.setHeader("Cache-Control", "no-store"); next(); };
const actor = (res: Response): IdentityContext => ({ actorId: res.locals.identity!.user.id, sessionId: res.locals.identity!.sessionId });
const origin: RequestHandler = (req, _res, next) => {
  if (req.get("Origin") !== config.APP_ORIGIN) throw new ApiError(403, "ORIGIN_NOT_ALLOWED", "Виконайте дію зі сторінки маркетплейсу.");
  if (!req.is("application/json")) throw new ApiError(400, "VALIDATION_ERROR", "Надішліть JSON.");
  next();
};
function operationContext(req: Request, res: Response): OperationContext {
  const key = req.get("Idempotency-Key");
  if (key === undefined) throw new ApiError(400, "IDEMPOTENCY_KEY_REQUIRED", "Передайте ключ повтору запиту.");
  return { ...actor(res), key: input.keyInput.parse(key), requestId: res.locals.requestId };
}
/** Full paths: mount at /api/v1; apply no-store before JSON parsing as well. */
export function notificationsRouter() {
  const router = Router();
  const limited = (limit: number) => rateLimit({ windowMs: 60000, limit, standardHeaders: "draft-8", legacyHeaders: false,
    keyGenerator: (_req, res) => res.locals.identity!.user.id,
    handler: (_req, _res, next) => next(new ApiError(429, "RATE_LIMITED", "Забагато запитів. Спробуйте трохи згодом.")) });
  const readLimit = limited(300), writeLimit = limited(60);
  for (const admin of [false, true]) {
    const prefix = admin ? "/admin/notifications" : "/notifications";
    const auth = admin ? requireAdmin : [requireIdentity];
    router.use(prefix, notificationsNoStore, ...auth);
    router.get(prefix, readLimit, async (req, res) => {
      readBody(req);
      const query = input.query(req.originalUrl);
      const parsed = admin ? { ...input.adminListInput.parse(query), context: "ALL" as const } : input.listInput.parse(query);
      res.json({ data: await listNotifications(actor(res), parsed, admin) });
    });
    router.get(`${prefix}/unread-count`, readLimit, async (req, res) => {
      readBody(req); input.empty.parse(input.query(req.originalUrl));
      res.json({ data: await unreadNotifications(actor(res), admin) });
    });
    router.post(`${prefix}/read-all`, origin, writeLimit, async (req, res) => {
      input.empty.parse(input.query(req.originalUrl));
      const filter = admin ? (input.empty.parse(req.body), "ALL" as const) : input.readAllInput.parse(req.body).context;
      send(res, await markAllNotificationsRead(operationContext(req, res), filter, admin));
    });
    router.post(`${prefix}/:id/read`, origin, writeLimit, async (req, res) => {
      input.empty.parse(input.query(req.originalUrl)); input.empty.parse(req.body);
      res.json({ data: await markNotificationRead(actor(res), input.uuidInput.parse(req.params.id), admin) });
    });
  }
  router.use("/notification-preferences", notificationsNoStore, requireIdentity);
  router.get("/notification-preferences", readLimit, async (req, res) => {
    readBody(req); input.empty.parse(input.query(req.originalUrl)); res.json({ data: await getNotificationPreferences(actor(res)) });
  });
  router.patch("/notification-preferences", origin, writeLimit, async (req, res) => {
    input.empty.parse(input.query(req.originalUrl));
    send(res, await updateNotificationPreferences(operationContext(req, res), input.preferencesInput.parse(req.body)));
  });
  return router;
}
