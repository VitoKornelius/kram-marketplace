import { Router, type Request, type Response, type RequestHandler } from "express";
import { z } from "zod";
import { config } from "../config.js";
import { ApiError } from "../errors.js";
import { requireAdmin, requireAuth, requireIdentity } from "../auth/middleware.js";
import { catalogHandler } from "../catalog/routes.js";
import { actionInput, adjustmentInput, adminListInput, attachInput, createInput, imagePatchInput, keyInput,
  listInput, moderationInput, orderInput, patchInput, uuidInput, optionsInput, variantCreateInput, variantPatchInput,
  modeInput, selectionInput, inventoryHistoryInput, inventoryListInput } from "./validation.js";
import { adjustStock, attachImage, createProduct, deleteImage, getProduct, inventory, listProducts,
  moderateProduct, orderImages, patchImage, patchProduct, productAction, getOptions, getVariants, putOptions, createVariant,
  patchVariant, variantAction, changeMode, getVariantSelection, listInventory, type OperationContext } from "./service.js";

const noStore: RequestHandler = (_req, res, next) => { res.setHeader("Cache-Control", "no-store"); next(); };
const requireOrigin: RequestHandler = (req, _res, next) => {
  if (!["GET", "HEAD"].includes(req.method) && req.get("Origin") !== config.APP_ORIGIN) {
    throw new ApiError(403, "ORIGIN_NOT_ALLOWED", "Виконайте дію зі сторінки маркетплейсу.");
  }
  next();
};
const noQuery = z.object({}).strict();
function context(req: Request, res: Response): OperationContext {
  const key = req.get("Idempotency-Key");
  if (key === undefined) throw new ApiError(400, "IDEMPOTENCY_KEY_REQUIRED", "Передайте ключ повтору запиту.");
  noQuery.parse(req.query);
  return { actorId: res.locals.identity!.user.id, key: keyInput.parse(key), requestId: res.locals.requestId };
}
function send(res: Response, result: Awaited<ReturnType<typeof createProduct>>) {
  for (const [key, value] of Object.entries(result.headers ?? {})) res.setHeader(key, value);
  res.status(result.status).json(result.body);
}

export function productsRouter() {
  const router = Router();
  router.use(noStore);
  router.get("/", catalogHandler);
  router.get("/:productId/variant-selection", async (req: Request, res: Response) => {
    res.json({ data: await getVariantSelection(uuidInput.parse(req.params.productId), selectionInput.parse(req.query).optionValueIds) });
  });
  router.get("/:productId", async (req: Request, res: Response) => {
    noQuery.parse(req.query);
    res.json({ data: await getProduct(uuidInput.parse(req.params.productId)) });
  });
  return router;
}

export function sellerProductsRouter() {
  const router = Router();
  router.use(noStore, requireOrigin);
  router.get("/", requireIdentity, async (req: Request, res: Response) => {
    res.json({ data: await listProducts(res.locals.identity!.user.id, listInput.parse(req.query)) });
  });
  router.get("/:productId", requireIdentity, async (req: Request, res: Response) => {
    noQuery.parse(req.query);
    res.json({ data: await getProduct(uuidInput.parse(req.params.productId), res.locals.identity!.user.id) });
  });
  router.get("/:productId/inventory", requireIdentity, async (req: Request, res: Response) => {
    res.json({ data: await inventory(res.locals.identity!.user.id, uuidInput.parse(req.params.productId), inventoryHistoryInput.parse(req.query)) });
  });
  router.get("/:productId/options", requireIdentity, async (req: Request, res: Response) => {
    noQuery.parse(req.query); res.json({ data: await getOptions(res.locals.identity!.user.id, uuidInput.parse(req.params.productId)) });
  });
  router.get("/:productId/variants", requireIdentity, async (req: Request, res: Response) => {
    noQuery.parse(req.query); res.json({ data: await getVariants(res.locals.identity!.user.id, uuidInput.parse(req.params.productId)) });
  });
  router.put("/:productId/options", requireAuth, async (req: Request, res: Response) => {
    send(res, await putOptions(context(req, res), uuidInput.parse(req.params.productId), optionsInput.parse(req.body)));
  });
  router.post("/:productId/variants", requireAuth, async (req: Request, res: Response) => {
    send(res, await createVariant(context(req, res), uuidInput.parse(req.params.productId), variantCreateInput.parse(req.body)));
  });
  router.patch("/:productId/variants/:variantId", requireAuth, async (req: Request, res: Response) => {
    send(res, await patchVariant(context(req, res), uuidInput.parse(req.params.productId), uuidInput.parse(req.params.variantId), variantPatchInput.parse(req.body)));
  });
  for (const action of ["activate", "deactivate"] as const) router.post(`/:productId/variants/:variantId/${action}`, requireAuth, async (req: Request, res: Response) => {
    send(res, await variantAction(context(req, res), uuidInput.parse(req.params.productId), uuidInput.parse(req.params.variantId), action === "activate", actionInput.parse(req.body)));
  });
  router.post("/:productId/mode", requireAuth, async (req: Request, res: Response) => {
    send(res, await changeMode(context(req, res), uuidInput.parse(req.params.productId), modeInput.parse(req.body)));
  });
  router.post("/", requireAuth, async (req: Request, res: Response) => {
    send(res, await createProduct(context(req, res), createInput.parse(req.body)));
  });
  router.patch("/:productId", requireAuth, async (req: Request, res: Response) => {
    send(res, await patchProduct(context(req, res), uuidInput.parse(req.params.productId), patchInput.parse(req.body)));
  });
  for (const action of ["publish", "archive", "restore"] as const) router.post(`/:productId/${action}`, requireAuth, async (req: Request, res: Response) => {
    send(res, await productAction(context(req, res), uuidInput.parse(req.params.productId), action, actionInput.parse(req.body)));
  });
  router.post("/:productId/images", requireAuth, async (req: Request, res: Response) => {
    send(res, await attachImage(context(req, res), uuidInput.parse(req.params.productId), attachInput.parse(req.body)));
  });
  router.put("/:productId/images/order", requireAuth, async (req: Request, res: Response) => {
    send(res, await orderImages(context(req, res), uuidInput.parse(req.params.productId), orderInput.parse(req.body)));
  });
  router.patch("/:productId/images/:imageId", requireAuth, async (req: Request, res: Response) => {
    send(res, await patchImage(context(req, res), uuidInput.parse(req.params.productId), uuidInput.parse(req.params.imageId), imagePatchInput.parse(req.body)));
  });
  router.delete("/:productId/images/:imageId", requireAuth, async (req: Request, res: Response) => {
    send(res, await deleteImage(context(req, res), uuidInput.parse(req.params.productId), uuidInput.parse(req.params.imageId), actionInput.parse(req.body)));
  });
  return router;
}

export function sellerInventoryRouter() {
  const router = Router();
  router.use(noStore, requireOrigin);
  router.get("/", requireIdentity, async (req: Request, res: Response) => {
    res.json({ data: await listInventory(res.locals.identity!.user.id, inventoryListInput.parse(req.query)) });
  });
  router.post("/adjustments", requireAuth, async (req: Request, res: Response) => { send(res, await adjustStock(context(req, res), adjustmentInput.parse(req.body))); });
  return router;
}

export function adminProductsRouter() {
  const router = Router();
  router.use(noStore, requireOrigin, requireAdmin);
  router.get("/", async (req: Request, res: Response) => {
    res.json({ data: await listProducts(res.locals.identity!.user.id, adminListInput.parse(req.query), true) });
  });
  router.get("/:productId", async (req: Request, res: Response) => {
    noQuery.parse(req.query);
    res.json({ data: await getProduct(uuidInput.parse(req.params.productId), res.locals.identity!.user.id, true) });
  });
  for (const action of ["block", "unblock"] as const) router.post(`/:productId/${action}`, async (req: Request, res: Response) => {
    send(res, await moderateProduct(context(req, res), uuidInput.parse(req.params.productId), action, moderationInput.parse(req.body)));
  });
  return router;
}
