import type { RequestHandler } from "express";
import { listCatalog } from "./service.js";
import { parseCatalogQuery } from "./validation.js";

/** Mount on GET / in productsRouter before /:productId. */
export const catalogHandler: RequestHandler = async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.json({ data: await listCatalog(parseCatalogQuery(req.originalUrl)) });
};
