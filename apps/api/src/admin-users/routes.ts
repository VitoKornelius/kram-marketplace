import { Router, type Request, type Response } from "express";
import { requireAdmin } from "../auth/middleware.js";
import { actor, noStore, writeOrigin, operationContext, readBody, send } from "./context.js";
import { getAdminUser, getAdminUsers } from "./reads.js";
import { moderateUser } from "./service.js";
import * as input from "./validation.js";
export function adminUsersRouter() {
  const router = Router();
  router.get("/admin/users", [noStore, ...requireAdmin], async (req: Request, res: Response) => {
    readBody(req); res.json({ data: await getAdminUsers(actor(res), input.listInput.parse(req.query)) });
  });
  router.get("/admin/users/:userId", [noStore, ...requireAdmin], async (req: Request, res: Response) => {
    readBody(req); input.noQuery.parse(req.query);
    res.json({ data: await getAdminUser(actor(res), input.uuidInput.parse(req.params.userId)) });
  });
  for (const action of ["BLOCK", "UNBLOCK"] as const) router.post(`/admin/users/:userId/${action.toLowerCase()}`,
    [noStore, ...requireAdmin, writeOrigin], async (req: Request, res: Response) =>
      send(res, await moderateUser(operationContext(req, res), input.uuidInput.parse(req.params.userId), action, input.moderationInput.parse(req.body))));
  return router;
}
