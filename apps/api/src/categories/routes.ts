import { Router, type Request, type RequestHandler, type Response } from "express";
import { requireAdmin } from "../auth/middleware.js";
import { config } from "../config.js";
import { ApiError } from "../errors.js";
import * as service from "./service.js";
import { actionInput, createAttributeInput, createCategoryInput, createOptionInput, emptyQueryInput,
  idempotencyKeyInput, patchAttributeInput, patchCategoryInput, patchOptionInput, uuidInput, type StatusAction } from "./validation.js";

const noStore: RequestHandler = (_req, res, next) => { res.setHeader("Cache-Control", "no-store"); next(); };
const requireOrigin: RequestHandler = (req, _res, next) => {
  if (req.method !== "GET" && req.method !== "HEAD" && req.get("Origin") !== config.APP_ORIGIN) {
    throw new ApiError(403, "ORIGIN_NOT_ALLOWED", "Цей запит має виконуватися зі сторінки маркетплейсу.");
  }
  next();
};
function context(req: Request, res: Response): service.MutationContext {
  const key = req.get("Idempotency-Key");
  if (key === undefined) throw new ApiError(400, "VALIDATION_ERROR", "Передайте ключ повтору запиту.");
  return { actorId: res.locals.identity!.user.id, key: idempotencyKeyInput.parse(key), requestId: res.locals.requestId };
}
function send(res: Response, result: Awaited<ReturnType<typeof service.createCategory>>) {
  if (result.headers) for (const [name, value] of Object.entries(result.headers)) res.setHeader(name, value);
  if (result.status === 204) { res.status(204).end(); return; }
  res.status(result.status).json(result.body);
}

export function categoriesRouter() {
  const router = Router();
  router.use(noStore);
  router.get("/tree", async (req, res) => {
    emptyQueryInput.parse(req.query);
    res.json({ data: await service.getPublicTree() });
  });
  router.get("/:categoryId/schema", async (req, res) => {
    emptyQueryInput.parse(req.query);
    res.json({ data: await service.getPublicSchema(uuidInput.parse(req.params.categoryId)) });
  });
  return router;
}

export function adminCategoriesRouter() {
  const router = Router();
  router.use(noStore, requireOrigin, requireAdmin);
  router.get("/tree", async (req, res) => {
    emptyQueryInput.parse(req.query);
    res.json({ data: await service.getAdminTree() });
  });
  router.get("/:categoryId/attributes", async (req, res) => {
    emptyQueryInput.parse(req.query);
    res.json({ data: await service.getAdminAttributes(uuidInput.parse(req.params.categoryId)) });
  });
  router.post("/", async (req, res) => {
    send(res, await service.createCategory(context(req, res), createCategoryInput.parse(req.body)));
  });
  router.patch("/:categoryId", async (req, res) => {
    send(res, await service.patchCategory(context(req, res), uuidInput.parse(req.params.categoryId), patchCategoryInput.parse(req.body)));
  });
  router.delete("/:categoryId", async (req, res) => {
    send(res, await service.deleteCategory(context(req, res), uuidInput.parse(req.params.categoryId), actionInput.parse(req.body)));
  });
  router.post("/:categoryId/attributes", async (req, res) => {
    send(res, await service.createAttribute(context(req, res), uuidInput.parse(req.params.categoryId), createAttributeInput.parse(req.body)));
  });
  router.patch("/:categoryId/attributes/:attributeId", async (req, res) => {
    send(res, await service.patchAttribute(context(req, res), uuidInput.parse(req.params.categoryId), uuidInput.parse(req.params.attributeId), patchAttributeInput.parse(req.body)));
  });
  router.delete("/:categoryId/attributes/:attributeId", async (req, res) => {
    send(res, await service.deleteAttribute(context(req, res), uuidInput.parse(req.params.categoryId), uuidInput.parse(req.params.attributeId), actionInput.parse(req.body)));
  });
  const optionPath = "/:categoryId/attributes/:attributeId/options";
  router.post(optionPath, async (req, res) => {
    send(res, await service.createOption(context(req, res), uuidInput.parse(req.params.categoryId), uuidInput.parse(req.params.attributeId), createOptionInput.parse(req.body)));
  });
  router.patch(`${optionPath}/:optionId`, async (req, res) => {
    send(res, await service.patchOption(context(req, res), uuidInput.parse(req.params.categoryId), uuidInput.parse(req.params.attributeId), uuidInput.parse(req.params.optionId), patchOptionInput.parse(req.body)));
  });
  router.delete(`${optionPath}/:optionId`, async (req, res) => {
    send(res, await service.deleteOption(context(req, res), uuidInput.parse(req.params.categoryId), uuidInput.parse(req.params.attributeId), uuidInput.parse(req.params.optionId), actionInput.parse(req.body)));
  });
  for (const action of ["activate", "deactivate"] satisfies StatusAction[]) {
    router.post(`/:categoryId/${action}`, async (req, res) => {
      send(res, await service.setCategoryStatus(context(req, res), uuidInput.parse(req.params.categoryId), action, actionInput.parse(req.body)));
    });
    router.post(`/:categoryId/attributes/:attributeId/${action}`, async (req, res) => {
      send(res, await service.setAttributeStatus(context(req, res), uuidInput.parse(req.params.categoryId), uuidInput.parse(req.params.attributeId), action, actionInput.parse(req.body)));
    });
    router.post(`${optionPath}/:optionId/${action}`, async (req, res) => {
      send(res, await service.setOptionStatus(context(req, res), uuidInput.parse(req.params.categoryId), uuidInput.parse(req.params.attributeId), uuidInput.parse(req.params.optionId), action, actionInput.parse(req.body)));
    });
  }
  return router;
}
