import { Router, raw, type NextFunction, type Request, type RequestHandler, type Response } from "express";
import { rateLimit } from "express-rate-limit";
import { z } from "zod";
import { requireAuth } from "../auth/middleware.js";
import { config } from "../config.js";
import { ApiError } from "../errors.js";
import { imageContentType, MAX_IMAGE_BYTES } from "../media/images.js";
import { preflightStorefrontUpload, readStorefrontImage, uploadStorefrontImage } from "./service.js";

const uuid = z.uuid().transform(value => value.toLowerCase());
const noQuery = z.object({}).strict();
const keySchema = z.string().min(1).max(128).refine(value => value.trim().length > 0);
const origin: RequestHandler = (req, _res, next) => {
  if (req.get("Origin") !== config.APP_ORIGIN) throw new ApiError(403, "ORIGIN_NOT_ALLOWED", "Виконайте дію зі сторінки маркетплейсу.");
  next();
};
function uploadKey(req: Request) {
  const key = req.get("Idempotency-Key");
  if (key === undefined) throw new ApiError(400, "IDEMPOTENCY_KEY_REQUIRED", "Передайте ключ повтору запиту.");
  return keySchema.parse(key);
}

export function storefrontMediaRouter() {
  const router = Router();
  router.use((_req, res, next) => { res.setHeader("Cache-Control", "no-store"); res.setHeader("X-Content-Type-Options", "nosniff"); next(); });
  const uploads = rateLimit({ windowMs: 15 * 60 * 1000, limit: 60, standardHeaders: "draft-8", legacyHeaders: false,
    keyGenerator: (_req, res) => `user:${res.locals.identity!.user.id}`,
    handler: (_req, res) => res.status(429).json({ error: { code: "RATE_LIMITED", message: "Забагато завантажень. Спробуйте пізніше.", requestId: res.locals.requestId } }) });
  router.post("/seller/store/uploads", requireAuth, origin, uploads, async (req: Request, res: Response, next: NextFunction) => {
    noQuery.parse(req.query); uploadKey(req); imageContentType(req.get("Content-Type"));
    if (req.get("Content-Encoding") && req.get("Content-Encoding") !== "identity") throw new ApiError(415, "UNSUPPORTED_MEDIA_TYPE", "Передайте зображення без стиснення HTTP.");
    await preflightStorefrontUpload(res.locals.identity!.user.id);
    next();
  }, raw({ type: () => true, limit: MAX_IMAGE_BYTES, inflate: false }), async (req: Request, res: Response) => {
    if (!Buffer.isBuffer(req.body)) throw new ApiError(400, "INVALID_IMAGE", "Передайте файл зображення у тілі запиту.");
    const result = await uploadStorefrontImage(res.locals.identity!.user.id, req.body, imageContentType(req.get("Content-Type")), uploadKey(req), res.locals.requestId);
    for (const [name, value] of Object.entries(result.headers ?? {})) res.setHeader(name, value);
    res.status(result.status).json(result.body);
  });
  router.get("/store-media/:id/private", requireAuth, async (req: Request, res: Response) => {
    noQuery.parse(req.query);
    res.type("image/webp").send(await readStorefrontImage(uuid.parse(req.params.id), res.locals.identity!.user.id));
  });
  router.get("/store-media/:id", async (req: Request, res: Response) => {
    noQuery.parse(req.query);
    res.type("image/webp").send(await readStorefrontImage(uuid.parse(req.params.id)));
  });
  return router;
}
