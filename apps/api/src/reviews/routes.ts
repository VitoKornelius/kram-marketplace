import { Router, type Request, type RequestHandler, type Response } from "express";
import { requireAdmin, requireAuth, requireIdentity } from "../auth/middleware.js";
import { config } from "../config.js";
import { ApiError } from "../errors.js";
import type { IdentityContext, OperationContext } from "../checkout/locks.js";
import { createProductReview, createReply, createStoreReview, deleteReview, editReply, editReview, moderateReply, moderateReview } from "./service.js";
import { getAdminReviews, getPrivateReviews, getProductReviews, getReviewEligibility, getStoreReviews } from "./reads.js";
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
function send(res: Response, result: Awaited<ReturnType<typeof createProductReview>>) {
  for (const [name, value] of Object.entries(result.headers ?? {})) res.setHeader(name, value);
  res.status(result.status).json(result.body);
}
/** Full paths mounted once at /api/v1. Every mutation has active identity, origin and idempotency checks. */
export function reviewsRouter() {
  const router = Router(), writes = [noStore, ...requireAuth, origin], adminWrites = [noStore, ...requireAdmin, origin];
  router.get("/products/:productId/reviews", noStore, async (req: Request, res: Response) => {
    readBody(req); res.json({ data: await getProductReviews(input.uuidInput.parse(req.params.productId), input.pageInput.parse(req.query)) });
  });
  router.get("/stores/:slug/reviews", noStore, async (req: Request, res: Response) => {
    readBody(req); res.json({ data: await getStoreReviews(input.slugInput.parse(req.params.slug), input.pageInput.parse(req.query)) });
  });
  router.post("/products/:productId/reviews", writes, async (req: Request, res: Response) =>
    send(res, await createProductReview(context(req, res), input.uuidInput.parse(req.params.productId), input.createProductInput.parse(req.body))));
  router.post("/orders/:storeOrderId/store-review", writes, async (req: Request, res: Response) =>
    send(res, await createStoreReview(context(req, res), input.uuidInput.parse(req.params.storeOrderId), input.createStoreInput.parse(req.body))));
  for (const type of ["PRODUCT_REVIEW", "STORE_REVIEW"] as const) {
    const prefix = type === "PRODUCT_REVIEW" ? "product-reviews" : "store-reviews";
    router.patch(`/${prefix}/:reviewId`, writes, async (req: Request, res: Response) =>
      send(res, await editReview(context(req, res), type, input.uuidInput.parse(req.params.reviewId),
        (type === "PRODUCT_REVIEW" ? input.editProductInput : input.editStoreInput).parse(req.body))));
    router.delete(`/${prefix}/:reviewId`, writes, async (req: Request, res: Response) =>
      send(res, await deleteReview(context(req, res), type, input.uuidInput.parse(req.params.reviewId), input.deleteInput.parse(req.body).expectedVersion)));
  }
  router.post("/seller/review-replies", writes, async (req: Request, res: Response) =>
    send(res, await createReply(context(req, res), input.createReplyInput.parse(req.body))));
  router.patch("/seller/review-replies/:replyId", writes, async (req: Request, res: Response) =>
    send(res, await editReply(context(req, res), input.uuidInput.parse(req.params.replyId), input.editReplyInput.parse(req.body))));
  router.get("/reviews/mine", [noStore, requireIdentity], async (req: Request, res: Response) => {
    readBody(req); res.json({ data: await getPrivateReviews(actor(res), "BUYER", input.mineInput.parse(req.query)) });
  });
  router.get("/orders/:storeOrderId/review-eligibility", [noStore, requireIdentity], async (req: Request, res: Response) => {
    readBody(req); input.noQuery.parse(req.query);
    res.json({ data: await getReviewEligibility(actor(res), input.uuidInput.parse(req.params.storeOrderId)) });
  });
  router.get("/seller/reviews", [noStore, requireIdentity], async (req: Request, res: Response) => {
    readBody(req); res.json({ data: await getPrivateReviews(actor(res), "SELLER", input.sellerInput.parse(req.query)) });
  });
  router.get("/admin/reviews", [noStore, ...requireAdmin], async (req: Request, res: Response) => {
    readBody(req); res.json({ data: await getAdminReviews(actor(res), input.adminInput.parse(req.query)) });
  });
  for (const action of ["HIDE", "RESTORE"] as const) {
    router.post(`/admin/reviews/:reviewId/${action.toLowerCase()}`, adminWrites, async (req: Request, res: Response) => {
      const operation = context(req, res), body = input.moderateInput.parse(req.body);
      send(res, await moderateReview(operation, body.type, input.uuidInput.parse(req.params.reviewId), body, action));
    });
    router.post(`/admin/review-replies/:replyId/${action.toLowerCase()}`, adminWrites, async (req: Request, res: Response) =>
      send(res, await moderateReply(context(req, res), input.uuidInput.parse(req.params.replyId), input.moderateReplyInput.parse(req.body), action)));
  }
  return router;
}
