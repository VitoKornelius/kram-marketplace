import type { RequestHandler } from "express";
import type { User } from "../generated/prisma/client.js";
import { db } from "../db.js";
import { ApiError } from "../errors.js";
import { readAccess } from "./crypto.js";
export type Identity = { user: User; sessionId: string };
declare global { namespace Express { interface Locals { identity?: Identity; requestId: string; } } }
export const requireIdentity: RequestHandler = async (req, res, next) => {
  const header = req.headers.authorization;
  if (!header?.startsWith("Bearer ")) throw new ApiError(401, "AUTH_REQUIRED", "Увійдіть до облікового запису.");
  let claims;
  try { claims = await readAccess(header.slice(7)); }
  catch { throw new ApiError(401, "SESSION_EXPIRED", "Сесія завершилась. Увійдіть знову."); }
  const session = await db.authSession.findFirst({ where: { id: claims.sessionId, userId: claims.userId, revokedAt: null, expiresAt: { gt: new Date() } }, include: { user: true } });
  if (!session) throw new ApiError(401, "SESSION_EXPIRED", "Сесія завершилась. Увійдіть знову.");
  res.locals.identity = { user: session.user, sessionId: session.id };
  next();
};
export const requireActiveUser: RequestHandler = (_req, res, next) => {
  if (res.locals.identity?.user.status !== "ACTIVE") throw new ApiError(403, "ACCOUNT_BLOCKED", "Обліковий запис заблоковано. Доступні історія та дії щодо наявних зобов’язань.");
  next();
};
export const requireAuth = [requireIdentity, requireActiveUser];
export const requireAdmin: RequestHandler[] = [...requireAuth, (_req, res, next) => {
  if (res.locals.identity!.user.role !== "ADMIN") throw new ApiError(403, "FORBIDDEN", "Недостатньо прав для цієї дії.");
  next();
}];
export function userDTO(user: User) {
  const { id, email, firstName, lastName, displayName, phone, role, status, blockedReason, emailVerifiedAt, createdAt } = user;
  return { id, email, firstName, lastName, displayName, phone, role, status, blockedReason, emailVerifiedAt, createdAt };
}
