import { Router, type Request, type RequestHandler, type Response } from "express";
import { requireAdmin, requireAuth, requireIdentity } from "../auth/middleware.js";
import { config } from "../config.js";
import { ApiError } from "../errors.js";
import { createStore, getAdminStore, getSellerStore, listAdminStores, moderateStore, patchStore, submitStore } from "./service.js";
import { createStoreInput, idempotencyKeyInput, moderateStoreInput, patchStoreInput,
  storeIdInput, storeListInput, submitStoreInput, type ModerationAction } from "./validation.js";

const privateResponses: RequestHandler = (_req, res, next) => {
  res.setHeader("Cache-Control", "no-store");
  next();
};
const requireOrigin: RequestHandler = (req, _res, next) => {
  if (req.method !== "GET" && req.method !== "HEAD" && req.get("Origin") !== config.APP_ORIGIN) {
    throw new ApiError(403, "ORIGIN_NOT_ALLOWED", "Цей запит має виконуватися зі сторінки маркетплейсу.");
  }
  next();
};

function idempotencyKey(req: Request) {
  const key = req.get("Idempotency-Key");
  if (key === undefined) throw new ApiError(400, "IDEMPOTENCY_KEY_REQUIRED", "Передайте ключ повтору запиту.");
  return idempotencyKeyInput.parse(key);
}

function sendOperationResult(res: Response, result: Awaited<ReturnType<typeof submitStore>>) {
  if (result.headers) for (const [name, value] of Object.entries(result.headers)) res.setHeader(name, value);
  res.status(result.status).json(result.body);
}

export function sellerStoreRouter() {
  const router = Router();
  router.use(privateResponses, requireOrigin);
  router.get("/", requireIdentity, async (_req, res) => {
    res.json({ data: await getSellerStore(res.locals.identity!.user.id) });
  });
  router.post("/", requireAuth, async (req: Request, res: Response) => {
    const input = createStoreInput.parse(req.body);
    const store = await createStore(res.locals.identity!.user.id, input, res.locals.requestId);
    res.status(201).json({ data: { store } });
  });
  router.patch("/", requireAuth, async (req: Request, res: Response) => {
    const store = await patchStore(res.locals.identity!.user.id, patchStoreInput.parse(req.body));
    res.json({ data: { store } });
  });
  router.post("/submit", requireAuth, async (req: Request, res: Response) => {
    const input = submitStoreInput.parse(req.body);
    const result = await submitStore(res.locals.identity!.user.id, input, idempotencyKey(req), res.locals.requestId);
    sendOperationResult(res, result);
  });
  return router;
}

export function adminStoresRouter() {
  const router = Router();
  router.use(privateResponses, requireOrigin, requireAdmin);
  router.get("/", async (req, res) => {
    res.json({ data: await listAdminStores(storeListInput.parse(req.query)) });
  });
  router.get("/:storeId", async (req, res) => {
    res.json({ data: await getAdminStore(storeIdInput.parse(req.params.storeId)) });
  });
  const actions: ModerationAction[] = ["approve", "reject", "block", "unblock"];
  for (const action of actions) router.post(`/:storeId/${action}`, async (req, res) => {
    const storeId = storeIdInput.parse(req.params.storeId);
    const input = moderateStoreInput.parse(req.body);
    const result = await moderateStore(res.locals.identity!.user.id, storeId, action, input, idempotencyKey(req), res.locals.requestId);
    sendOperationResult(res, result);
  });
  return router;
}
