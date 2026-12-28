import { Router, type Request, type Response } from "express";
import { requireAdmin } from "../auth/middleware.js";
import { noQuery } from "../cart/validation.js";
import { actor, noStore, readBody, operationContext, send, writeOrigin } from "../admin-users/context.js";
import { getPlatformSettings, getPublicPlatformInfo } from "./reads.js";
import { updatePlatformSetting } from "./service.js";
import { settingInput, settingKeyInput } from "./validation.js";
export function platformSettingsRouter() {
  const router = Router();
  router.get("/platform-info", noStore, async (req: Request, res: Response) => {
    readBody(req); noQuery.parse(req.query); res.json({ data: await getPublicPlatformInfo() });
  });
  router.get("/admin/settings", [noStore, ...requireAdmin], async (req: Request, res: Response) => {
    readBody(req); noQuery.parse(req.query); res.json({ data: await getPlatformSettings(actor(res)) });
  });
  router.put("/admin/settings/:key", [noStore, ...requireAdmin, writeOrigin], async (req: Request, res: Response) => {
    const key = settingKeyInput.parse(req.params.key), context = operationContext(req, res);
    send(res, await updatePlatformSetting(context, key, settingInput(key).parse(req.body)));
  });
  return router;
}
