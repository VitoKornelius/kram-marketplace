import { Router, type Request, type Response } from "express";
import { config } from "../config.js";
import { ApiError } from "../errors.js";
import { requireAuth } from "../auth/middleware.js";
import { addInput, keyInput, noBody, noQuery, quantityInput, removeInput, selectionInput, uuidInput } from "./validation.js";
import { addItem, getCart, removeItem, setQuantity, setSelection, type IdentityContext, type OperationContext } from "./service.js";

function identity(res: Response): IdentityContext {
  return { actorId: res.locals.identity!.user.id, sessionId: res.locals.identity!.sessionId };
}
function context(req: Request, res: Response): OperationContext {
  noQuery.parse(req.query);
  const key = req.get("Idempotency-Key");
  if (key === undefined) throw new ApiError(400, "IDEMPOTENCY_KEY_REQUIRED", "Передайте ключ повтору запиту.");
  return { ...identity(res), key: keyInput.parse(key), requestId: res.locals.requestId };
}
function send(res: Response, result: Awaited<ReturnType<typeof addItem>>) {
  for (const [key, value] of Object.entries(result.headers ?? {})) res.setHeader(key, value);
  res.status(result.status).json(result.body);
}

export function cartRouter() {
  const router = Router();
  router.use((_req, res, next) => { res.setHeader("Cache-Control", "no-store"); next(); });
  router.use(requireAuth);
  router.use((req, _res, next) => {
    if (!["GET", "HEAD"].includes(req.method) && req.get("Origin") !== config.APP_ORIGIN)
      throw new ApiError(403, "ORIGIN_NOT_ALLOWED", "Виконайте дію зі сторінки маркетплейсу.");
    next();
  });
  router.get("/", async (req: Request, res: Response) => {
    if (req.get("Transfer-Encoding") !== undefined || Number(req.get("Content-Length") ?? 0) > 0)
      throw new ApiError(400, "VALIDATION_ERROR", "Цей запит не приймає тіло.");
    noQuery.parse(req.query); noBody.parse(req.body);
    res.json({ data: await getCart(identity(res)) });
  });
  router.post("/items", async (req: Request, res: Response) => {
    send(res, await addItem(context(req, res), addInput.parse(req.body)));
  });
  router.patch("/items/:cartItemId", async (req: Request, res: Response) => {
    send(res, await setQuantity(context(req, res), uuidInput.parse(req.params.cartItemId), quantityInput.parse(req.body)));
  });
  router.delete("/items/:cartItemId", async (req: Request, res: Response) => {
    send(res, await removeItem(context(req, res), uuidInput.parse(req.params.cartItemId), removeInput.parse(req.body)));
  });
  router.patch("/selection", async (req: Request, res: Response) => {
    send(res, await setSelection(context(req, res), selectionInput.parse(req.body)));
  });
  return router;
}
