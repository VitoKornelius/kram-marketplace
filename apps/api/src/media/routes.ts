import { Router, raw, type NextFunction, type Request, type RequestHandler, type Response } from "express";
import { rateLimit } from "express-rate-limit";
import { z } from "zod";
import { requireAuth, requireIdentity } from "../auth/middleware.js";
import { config } from "../config.js";
import { ApiError } from "../errors.js";
import { imageContentType, MAX_IMAGE_BYTES } from "./images.js";
import { preflightUpload, readMedia, uploadProductImage } from "./service.js";

const uuid = z.uuid().transform(value => value.toLowerCase());
const keyInput = z.string().min(1).max(128).refine(value => value.trim().length > 0);
const origin: RequestHandler = (req, _res, next) => {
  if (req.get("Origin") !== config.APP_ORIGIN) throw new ApiError(403, "ORIGIN_NOT_ALLOWED", "Цей запит має виконуватися зі сторінки маркетплейсу.");
  next();
};
function uploadKey(req: Request): string {
  const value = req.get("Idempotency-Key");
  if (value === undefined) throw new ApiError(400, "IDEMPOTENCY_KEY_REQUIRED", "Передайте ключ повтору запиту.");
  return keyInput.parse(value);
}

export function mediaRouter() {
  const router = Router();
  router.use((_req, res, next) => { res.setHeader("Cache-Control", "no-store"); res.setHeader("X-Content-Type-Options", "nosniff"); next(); });
  const uploads = rateLimit({ windowMs: 15 * 60 * 1000, limit: 60, standardHeaders: "draft-8", legacyHeaders: false,
    keyGenerator: (_req, res) => `user:${res.locals.identity!.user.id}`,
    handler: (_req, res) => res.status(429).json({ error: { code: "RATE_LIMITED", message: "Забагато завантажень. Спробуйте пізніше.", requestId: res.locals.requestId } }) });
  router.post("/seller/products/:productId/uploads", requireAuth, origin, uploads,
    async (req: Request, res: Response, next: NextFunction) => {
      const productId = uuid.parse(req.params.productId);
      uploadKey(req);
      imageContentType(req.get("Content-Type"));
      if (req.get("Content-Encoding") && req.get("Content-Encoding") !== "identity") {
        throw new ApiError(415, "UNSUPPORTED_MEDIA_TYPE", "Передайте зображення без стиснення HTTP.");
      }
      await preflightUpload(res.locals.identity!.user.id, productId);
      next();
    }, raw({ type: () => true, limit: MAX_IMAGE_BYTES, inflate: false }), async (req: Request, res: Response) => {
      if (!Buffer.isBuffer(req.body)) throw new ApiError(400, "INVALID_IMAGE", "Передайте файл зображення у тілі запиту.");
      const result = await uploadProductImage(res.locals.identity!.user.id, uuid.parse(req.params.productId), req.body,
        imageContentType(req.get("Content-Type")), uploadKey(req), res.locals.requestId);
      if (result.headers) for (const [name, value] of Object.entries(result.headers)) res.setHeader(name, value);
      res.status(result.status).json(result.body);
    });
  router.get("/media/:id/private", requireIdentity, async (req: Request, res: Response) => {
    const bytes = await readMedia(uuid.parse(req.params.id), res.locals.identity!.user.id);
    res.type("image/webp").send(bytes);
  });
  router.get("/media/:id", async (req: Request, res: Response) => {
    const bytes = await readMedia(uuid.parse(req.params.id));
    res.type("image/webp").send(bytes);
  });
  return router;
}
