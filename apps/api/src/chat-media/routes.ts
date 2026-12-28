import { Router, raw } from "express";
import { rateLimit } from "express-rate-limit";
import { requireIdentity } from "../auth/middleware.js";
import { ApiError } from "../errors.js";
import { imageContentType, MAX_IMAGE_BYTES } from "../media/images.js";
import { actor, chatNoStore, chatOrigin, operationKey, bodyless } from "../chat/routes.js";
import { uuid, empty, adminInput, query } from "../chat/validation.js";
import { uploadPreflight, upload, readUpload } from "./service.js";
export function chatMediaRouter() {
  const router = Router();
  const limiter = rateLimit({ windowMs: 900000, limit: 60, standardHeaders: "draft-8", legacyHeaders: false, keyGenerator: (_req, res) => `chat:${res.locals.identity!.user.id}`,
    handler: (_req, res) => res.status(429).json({ error: { code: "RATE_LIMITED", message: "Забагато завантажень. Спробуйте пізніше.", requestId: res.locals.requestId } }) });
  router.post("/conversations/:id/uploads", chatNoStore, requireIdentity, chatOrigin, limiter, async (req, res, next) => {
    empty.parse(query(req.originalUrl)); operationKey(req); imageContentType(req.get("Content-Type"));
    if (req.get("Content-Encoding") && req.get("Content-Encoding") !== "identity") throw new ApiError(415, "UNSUPPORTED_MEDIA_TYPE", "Передайте файл без стиснення HTTP.");
    await uploadPreflight(actor(res), uuid.parse(req.params.id)); next();
  }, raw({ type: () => true, limit: MAX_IMAGE_BYTES, inflate: false }), async (req, res) => {
    if (!Buffer.isBuffer(req.body)) throw new ApiError(400, "INVALID_IMAGE", "Передайте файл зображення.");
    res.status(201).json({ data: await upload(actor(res), uuid.parse(req.params.id), operationKey(req), req.body, imageContentType(req.get("Content-Type"))) });
  });
  for (const prefix of ["", "/admin"]) router.get(`${prefix}/conversations/:id/uploads/:uploadId`, chatNoStore, requireIdentity, async (req, res) => {
    bodyless(req); const context = actor(res), q = query(req.originalUrl); if (prefix) context.admin = adminInput.parse(q); else empty.parse(q);
    res.type("image/webp").send(await readUpload(context, uuid.parse(req.params.id), uuid.parse(req.params.uploadId)));
  });
  return router;
}
