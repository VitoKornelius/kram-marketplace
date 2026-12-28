import type { Request, RequestHandler, Response } from "express";
import { db } from "../db.js";
import { ApiError } from "../errors.js";
import { config } from "../config.js";
import { identity, type IdentityContext, type OperationContext, type Tx } from "../checkout/locks.js";
import { keyInput, noBody, noQuery } from "../cart/validation.js";

export const actor = (res: Response): IdentityContext => ({ actorId: res.locals.identity!.user.id, sessionId: res.locals.identity!.sessionId });
export const noStore: RequestHandler = (_req, res, next) => { res.setHeader("Cache-Control", "no-store"); next(); };
export const writeOrigin: RequestHandler = (req, _res, next) => {
  if (req.get("Origin") !== config.APP_ORIGIN) throw new ApiError(403, "ORIGIN_NOT_ALLOWED", "Виконайте дію зі сторінки маркетплейсу.");
  if (!req.is("application/json")) throw new ApiError(400, "VALIDATION_ERROR", "Надішліть JSON.");
  next();
};
export function operationContext(req: Request, res: Response): OperationContext {
  noQuery.parse(req.query);
  const key = req.get("Idempotency-Key");
  if (key === undefined) throw new ApiError(400, "IDEMPOTENCY_KEY_REQUIRED", "Передайте ключ повтору запиту.");
  return { ...actor(res), requestId: res.locals.requestId, key: keyInput.parse(key) };
}
export function readBody(req: Request) {
  if (req.get("Transfer-Encoding") !== undefined || Number(req.get("Content-Length") ?? 0) > 0)
    throw new ApiError(400, "VALIDATION_ERROR", "Цей запит не приймає тіло.");
  noBody.parse(req.body);
}
export function send(res: Response, result: { status: number; body: unknown; headers?: Record<string, string> }) {
  for (const [name, value] of Object.entries(result.headers ?? {})) res.setHeader(name, value);
  res.status(result.status).json(result.body);
}
export async function adminIdentity(tx: Pick<Tx, "user" | "authSession" | "$queryRaw">, context: IdentityContext) {
  await identity(tx, context);
  const user = await tx.user.findUnique({ where: { id: context.actorId }, select: { role: true } });
  if (user?.role !== "ADMIN") throw new ApiError(403, "FORBIDDEN", "Недостатньо прав для цієї дії.");
}
export function adminSnapshot<T>(context: IdentityContext, read: (tx: Tx) => Promise<T>) {
  return db.$transaction(async tx => {
    await tx.$executeRaw`SET TRANSACTION READ ONLY`;
    await adminIdentity(tx, context);
    return read(tx);
  }, { isolationLevel: "RepeatableRead", maxWait: 2000, timeout: 10000 });
}
