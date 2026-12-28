import { Router, type Request, type Response } from "express";
import { requireAuth } from "../auth/middleware.js";
import { noQuery } from "../cart/validation.js";
import { actor, noStore, operationContext, readBody, send, writeOrigin } from "../admin-users/context.js";
import { getStoreSettings, patchStoreSettings } from "./service.js";
import { storeSettingsInput } from "./validation.js";

export function storeSettingsRouter() {
  const router = Router();
  router.get("/seller/store/settings", [noStore, ...requireAuth], async (req: Request, res: Response) => {
    readBody(req); noQuery.parse(req.query); res.json({ data: await getStoreSettings(actor(res)) });
  });
  router.patch("/seller/store/settings", [noStore, ...requireAuth, writeOrigin], async (req: Request, res: Response) => {
    const context = operationContext(req, res);
    send(res, await patchStoreSettings(context, storeSettingsInput.parse(req.body)));
  });
  return router;
}
