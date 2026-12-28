import { Router, type Request, type Response } from "express";
import { requireAdmin } from "../auth/middleware.js";
import { noQuery, uuidInput } from "../cart/validation.js";
import { actor, noStore, readBody } from "../admin-users/context.js";
import { getAdminAuditEntry, getAdminAuditLog } from "./reads.js";
import { listInput } from "./validation.js";
export function adminAuditRouter() {
  const router = Router();
  router.get("/admin/audit-log", [noStore, ...requireAdmin], async (req: Request, res: Response) => {
    readBody(req); res.json({ data: await getAdminAuditLog(actor(res), listInput.parse(req.query)) });
  });
  router.get("/admin/audit-log/:id", [noStore, ...requireAdmin], async (req: Request, res: Response) => {
    readBody(req); noQuery.parse(req.query); res.json({ data: await getAdminAuditEntry(actor(res), uuidInput.parse(req.params.id)) });
  });
  return router;
}
