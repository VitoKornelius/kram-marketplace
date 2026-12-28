import { Router, type Request, type RequestHandler } from "express";
import { requireIdentity } from "../auth/middleware.js";
import { noBody } from "../cart/validation.js";
import { ApiError } from "../errors.js";
import { getBuyerOverview, getStoreDirectory } from "./reads.js";
import { noDiscoveryQuery, parseStoreDirectoryQuery } from "./validation.js";

const noStore: RequestHandler = (_req, res, next) => { res.setHeader("Cache-Control", "no-store"); next(); };
function readBody(req: Request) {
  if (req.get("Transfer-Encoding") !== undefined || Number(req.get("Content-Length") ?? 0) > 0)
    throw new ApiError(400, "VALIDATION_ERROR", "Цей запит не приймає тіло.");
  noBody.parse(req.body);
}
/** Mount at /api/v1. Both readers return the standard { data } envelope. */
export function discoveryRouter() {
  const router = Router();
  router.get("/stores", noStore, async (req, res) => {
    readBody(req);
    res.json({ data: await getStoreDirectory(parseStoreDirectoryQuery(req.originalUrl)) });
  });
  router.get("/account/overview", noStore, requireIdentity, async (req, res) => {
    readBody(req); noDiscoveryQuery(req.originalUrl);
    const { user, sessionId } = res.locals.identity!;
    res.json({ data: await getBuyerOverview({ actorId: user.id, sessionId }) });
  });
  return router;
}
