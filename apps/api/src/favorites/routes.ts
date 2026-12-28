import { Router, type Request, type Response, type RequestHandler } from "express";
import { config } from "../config.js";
import { ApiError } from "../errors.js";
import { requireAuth } from "../auth/middleware.js";
import { noBody, noFavoriteQuery, parseFavoriteQuery, parseFavoriteSummaryQuery, uuidInput } from "./validation.js";
import { favoriteSummary, listFavorites, setFavorite } from "./service.js";

export const favoritesNoStore: RequestHandler = (_req, res, next) => { res.setHeader("Cache-Control", "no-store"); next(); };
function context(res: Response) { return { actorId: res.locals.identity!.user.id, sessionId: res.locals.identity!.sessionId }; }
function bodyless(req: Request): void {
  if (req.get("Transfer-Encoding") !== undefined || Number(req.get("Content-Length") ?? 0) > 0)
    throw new ApiError(400, "VALIDATION_ERROR", "Цей запит не приймає тіло.");
  noBody.parse(req.body);
}

export function favoritesRouter() {
  const router = Router();
  router.use(favoritesNoStore);
  router.use(requireAuth);
  router.use((req, _res, next) => {
    if (!["GET", "HEAD"].includes(req.method) && req.get("Origin") !== config.APP_ORIGIN)
      throw new ApiError(403, "ORIGIN_NOT_ALLOWED", "Виконайте дію зі сторінки маркетплейсу.");
    bodyless(req); next();
  });
  router.get("/", async (req, res) => {
    res.json({ data: await listFavorites(context(res), parseFavoriteQuery(req.originalUrl)) });
  });
  router.get("/summary", async (req, res) => {
    res.json({ data: await favoriteSummary(context(res), parseFavoriteSummaryQuery(req.originalUrl)) });
  });
  for (const [method, present] of [["put", true], ["delete", false]] as const) {
    router[method]("/:productId", async (req, res) => {
      noFavoriteQuery(req.originalUrl);
      res.json({ data: await setFavorite(context(res), uuidInput.parse(req.params.productId), present) });
    });
  }
  return router;
}
