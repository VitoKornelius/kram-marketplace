import { Router, type Request, type Response, type RequestHandler } from "express";
import { z } from "zod";
import { requireAuth } from "../auth/middleware.js";
import { config } from "../config.js";
import { ApiError } from "../errors.js";
import { keyInput, uuidInput } from "../products/validation.js";
import { collectionAction, createCollection, getCollection, listCollections, patchCollection, replaceCollectionProducts } from "./collections.js";
import { createDraft, getDesign, listDesigns, publishDesign, replaceSections, saveDesign } from "./designs.js";
import { previewDesign, publicCollectionDetail, publicCollections, publicStorefront, scopedQuery, storeCatalog } from "./public.js";
import { collectionActionInput, collectionListInput, collectionProductsInput, createCollectionInput, createDraftInput, paginationInput,
  patchCollectionInput, publicCollectionsInput, publishInput, replaceSectionsInput, routeSlugInput, saveInput } from "./validation.js";
import type { OperationContext } from "./access.js";

const noQuery = z.object({}).strict();
const noStore: RequestHandler = (_req, res, next) => { res.setHeader("Cache-Control", "no-store"); next(); };
const origin: RequestHandler = (req, _res, next) => {
  if (!["GET", "HEAD"].includes(req.method) && req.get("Origin") !== config.APP_ORIGIN)
    throw new ApiError(403, "ORIGIN_NOT_ALLOWED", "Виконайте дію зі сторінки маркетплейсу.");
  next();
};
function context(req: Request, res: Response): OperationContext {
  noQuery.parse(req.query);
  const key = req.get("Idempotency-Key");
  if (key === undefined) throw new ApiError(400, "IDEMPOTENCY_KEY_REQUIRED", "Передайте ключ повтору запиту.");
  return { actorId: res.locals.identity!.user.id, key: keyInput.parse(key), requestId: res.locals.requestId };
}
function send(res: Response, result: Awaited<ReturnType<typeof createCollection>>) {
  for (const [key, value] of Object.entries(result.headers ?? {})) res.setHeader(key, value);
  res.status(result.status).json(result.body);
}
export function sellerCollectionsRouter() {
  const router = Router(); router.use(noStore, origin, ...requireAuth);
  router.get("/", async (req, res) => { res.json({ data: await listCollections(res.locals.identity!.user.id, collectionListInput.parse(req.query)) }); });
  router.post("/", async (req, res) => { send(res, await createCollection(context(req, res), createCollectionInput.parse(req.body))); });
  router.get("/:id", async (req, res) => { noQuery.parse(req.query); res.json({ data: await getCollection(res.locals.identity!.user.id, uuidInput.parse(req.params.id)) }); });
  router.patch("/:id", async (req, res) => { send(res, await patchCollection(context(req, res), uuidInput.parse(req.params.id), patchCollectionInput.parse(req.body))); });
  router.put("/:id/products", async (req, res) => { send(res, await replaceCollectionProducts(context(req, res), uuidInput.parse(req.params.id), collectionProductsInput.parse(req.body))); });
  for (const action of ["activate", "deactivate"] as const) router.post(`/:id/${action}`, async (req, res) => {
    send(res, await collectionAction(context(req, res), uuidInput.parse(req.params.id), action === "activate", collectionActionInput.parse(req.body)));
  });
  return router;
}
export function sellerDesignsRouter() {
  const router = Router(); router.use(noStore, origin, ...requireAuth);
  router.get("/", async (req, res) => { res.json({ data: await listDesigns(res.locals.identity!.user.id, paginationInput.parse(req.query)) }); });
  router.post("/draft", async (req, res) => { send(res, await createDraft(context(req, res), createDraftInput.parse(req.body))); });
  router.get("/:id/preview", async (req, res) => { noQuery.parse(req.query); res.json({ data: await previewDesign(res.locals.identity!.user.id, uuidInput.parse(req.params.id)) }); });
  router.get("/:id", async (req, res) => { noQuery.parse(req.query); res.json({ data: await getDesign(res.locals.identity!.user.id, uuidInput.parse(req.params.id)) }); });
  router.patch("/:id", async (req, res) => { send(res, await saveDesign(context(req, res), uuidInput.parse(req.params.id), saveInput.parse(req.body))); });
  router.put("/:id/sections", async (req, res) => { send(res, await replaceSections(context(req, res), uuidInput.parse(req.params.id), replaceSectionsInput.parse(req.body))); });
  router.post("/:id/publish", async (req, res) => { send(res, await publishDesign(context(req, res), uuidInput.parse(req.params.id), publishInput.parse(req.body))); });
  return router;
}
export function storefrontRouter() {
  const router = Router(); router.use(noStore);
  router.get("/:slug/products", async (req, res) => { res.json({ data: await storeCatalog(routeSlugInput.parse(req.params.slug), scopedQuery(req.originalUrl)) }); });
  router.get("/:slug/collections", async (req, res) => { res.json({ data: await publicCollections(routeSlugInput.parse(req.params.slug), publicCollectionsInput.parse(req.query)) }); });
  router.get("/:slug/collections/:collectionSlug", async (req, res) => { res.json({ data: await publicCollectionDetail(routeSlugInput.parse(req.params.slug), routeSlugInput.parse(req.params.collectionSlug), scopedQuery(req.originalUrl)) }); });
  router.get("/:slug", async (req, res) => { noQuery.parse(req.query); res.json({ data: await publicStorefront(routeSlugInput.parse(req.params.slug)) }); });
  return router;
}
