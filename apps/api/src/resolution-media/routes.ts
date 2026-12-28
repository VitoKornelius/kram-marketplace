import { Router, raw, type NextFunction, type Request, type RequestHandler, type Response } from "express";
import { rateLimit } from "express-rate-limit";
import { z } from "zod";
import type { ResolutionContext } from "@marketplace/shared";
import { requireAdmin, requireIdentity } from "../auth/middleware.js";
import { config } from "../config.js";
import { ApiError } from "../errors.js";
import type { IdentityContext, OperationContext } from "../checkout/locks.js";
import { imageContentType, MAX_IMAGE_BYTES } from "../media/images.js";
import { preflightEvidenceUpload, readEvidenceImage, uploadEvidenceImage, type EvidenceUploadContext } from "./service.js";

const uuid = z.uuid().transform(value => value.toLowerCase());
const empty = z.object({}).strict();
const keyInput = z.string().min(1).max(128).refine(value => value.trim().length > 0);
const actor = (res: Response): IdentityContext => ({ actorId: res.locals.identity!.user.id, sessionId: res.locals.identity!.sessionId });
const origin: RequestHandler = (req, _res, next) => {
  if (req.get("Origin") !== config.APP_ORIGIN) throw new ApiError(403, "ORIGIN_NOT_ALLOWED", "Виконайте дію зі сторінки маркетплейсу.");
  next();
};
function operation(req: Request, res: Response): OperationContext {
  empty.parse(req.query);
  const key = req.get("Idempotency-Key");
  if (key === undefined) throw new ApiError(400, "IDEMPOTENCY_KEY_REQUIRED", "Передайте ключ повтору запиту.");
  return { ...actor(res), key: keyInput.parse(key), requestId: res.locals.requestId };
}
export function resolutionMediaRouter() {
  const router = Router();
  router.use((_req, res, next) => { res.setHeader("Cache-Control", "no-store"); res.setHeader("X-Content-Type-Options", "nosniff"); next(); });
  // One limiter instance shares the actor allowance across buyer/seller contexts.
  const uploads = rateLimit({ windowMs: 15 * 60 * 1000, limit: 60, standardHeaders: "draft-8", legacyHeaders: false,
    keyGenerator: (_req, res) => `evidence:${res.locals.identity!.user.id}`,
    handler: (_req, res) => res.status(429).json({ error: { code: "RATE_LIMITED", message: "Забагато завантажень. Спробуйте пізніше.", requestId: res.locals.requestId } }) });
  for (const [prefix, scope] of [["", "BUYER"], ["/seller", "SELLER"]] as const) {
    router.post(`${prefix}/disputes/:disputeId/uploads`, requireIdentity, origin, uploads,
      async (req: Request, res: Response, next: NextFunction) => {
        const context = operation(req, res); imageContentType(req.get("Content-Type"));
        if (req.get("Content-Encoding") && req.get("Content-Encoding") !== "identity")
          throw new ApiError(415, "UNSUPPORTED_MEDIA_TYPE", "Передайте зображення без стиснення HTTP.");
        await preflightEvidenceUpload(context, uuid.parse(req.params.disputeId), scope);
        next();
      }, raw({ type: () => true, limit: MAX_IMAGE_BYTES, inflate: false }), async (req: Request, res: Response) => {
        if (!Buffer.isBuffer(req.body)) throw new ApiError(400, "INVALID_IMAGE", "Передайте файл зображення у тілі запиту.");
        const result = await uploadEvidenceImage(operation(req, res), uuid.parse(req.params.disputeId), scope as EvidenceUploadContext,
          req.body, imageContentType(req.get("Content-Type")));
        for (const [name, value] of Object.entries(result.headers ?? {})) res.setHeader(name, value);
        res.status(result.status).json(result.body);
      });
  }
  for (const [prefix, scope] of [["", "BUYER"], ["/seller", "SELLER"], ["/admin", "ADMIN"]] as const) {
    const auth = scope === "ADMIN" ? requireAdmin : [requireIdentity];
    router.get(`${prefix}/disputes/:disputeId/uploads/:uploadId`, auth, async (req: Request, res: Response) => {
      empty.parse(req.query);
      if (req.get("Transfer-Encoding") !== undefined || Number(req.get("Content-Length") ?? 0) > 0 || req.body !== undefined)
        throw new ApiError(400, "VALIDATION_ERROR", "Цей запит не приймає тіло.");
      const bytes = await readEvidenceImage(actor(res), uuid.parse(req.params.disputeId), uuid.parse(req.params.uploadId), scope as ResolutionContext);
      res.type("image/webp").send(bytes);
    });
  }
  return router;
}
