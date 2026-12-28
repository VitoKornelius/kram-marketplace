import { Router, type RequestHandler, type Response } from "express";
import { config } from "../config.js";
import { ApiError } from "../errors.js";
import { requireIdentity } from "../auth/middleware.js";
import { collectView } from "./service.js";
import { viewInput } from "./validation.js";
import { analyticsCookieLifetimeMs, analyticsCookieName, issueGuestSession, readGuestSession } from "./session.js";
import { BoundedRateLimit } from "./rate-limit.js";

export const analyticsViewsNoStore: RequestHandler = (_req, res, next) => { res.setHeader("Cache-Control", "no-store"); next(); };
function throttle(res: Response, retryAfter: number) {
  if (!retryAfter) return;
  res.setHeader("Retry-After", String(retryAfter));
  throw new ApiError(429, "RATE_LIMITED", "Забагато запитів. Спробуйте пізніше.");
}
const optionalIdentity: RequestHandler = (req, res, next) => {
  if (req.headers.authorization === undefined) return next();
  // A present invalid bearer must never silently create a guest identity.
  return requireIdentity(req, res, next);
};

export function analyticsViewsRouter() {
  const router = Router();
  const network = new BoundedRateLimit(60, 60_000), sessions = new BoundedRateLimit(120, 600_000);
  router.post("/analytics/views", analyticsViewsNoStore, (req, res, next) => {
    if (req.get("Origin") !== config.APP_ORIGIN)
      throw new ApiError(403, "ORIGIN_NOT_ALLOWED", "Виконайте дію зі сторінки маркетплейсу.");
    // Transient key only. It is never put in an event, log, cookie, or error payload.
    throttle(res, network.take(req.ip ?? req.socket.remoteAddress ?? "unknown"));
    if (!req.is("application/json")) throw new ApiError(415, "UNSUPPORTED_MEDIA_TYPE", "Потрібні дані JSON.");
    if (req.originalUrl.includes("?")) throw new ApiError(400, "VALIDATION_ERROR", "Параметри адреси не підтримуються.");
    viewInput.parse(req.body);
    next();
  }, optionalIdentity, async (req, res) => {
    const input = viewInput.parse(req.body);
    const actorId = res.locals.identity?.user.id;
    let sessionId = res.locals.identity?.sessionId;
    if (!sessionId) {
      sessionId = readGuestSession(req.cookies?.[analyticsCookieName], config.JWT_SECRET) ?? undefined;
      if (!sessionId) {
        const issued = issueGuestSession(config.JWT_SECRET);
        sessionId = issued.sessionId;
        res.cookie(analyticsCookieName, issued.cookie, { httpOnly: true, secure: config.COOKIE_SECURE,
          sameSite: "lax", path: "/api/v1/analytics", maxAge: analyticsCookieLifetimeMs });
      }
    }
    throttle(res, sessions.take(sessionId));
    res.json({ data: await collectView({ sessionId, ...(actorId ? { actorId } : {}) }, input) });
  });
  return router;
}
