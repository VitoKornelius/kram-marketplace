import { Router, type Request, type Response } from "express";
import { rateLimit, ipKeyGenerator } from "express-rate-limit";
import { z } from "zod";
import { db } from "../db.js";
import { config } from "../config.js";
import { ApiError } from "../errors.js";
import { accessLifetime, hashPassword, randomToken, readAccess, sessionLifetimeMs, signAccess, tokenHash, verifyPassword } from "./crypto.js";
import { requireIdentity, userDTO } from "./middleware.js";
import { sendAuthMail, type AuthMailer, type AuthMailType } from "./mail.js";
import type { Prisma, User } from "../generated/prisma/client.js";

export const refreshCookieName = "marketplace_refresh";
const cookieOptions = { httpOnly: true, sameSite: "lax" as const, secure: config.COOKIE_SECURE, path: "/api/v1/auth" };
const email = z.string().trim().toLowerCase().max(254).email("Введіть коректний email.");
const password = z.string().refine(value => Array.from(value).length >= 12, "Пароль має містити щонайменше 12 символів.")
  .refine(value => Array.from(value).length <= 128, "Пароль має містити не більше 128 символів.")
  .refine(value => Buffer.byteLength(value, "utf8") <= 512, "Пароль завеликий.");
const name = z.string().trim().min(1, "Заповніть це поле.").max(80, "Не більше 80 символів.");
const token = z.string().regex(/^[A-Za-z0-9_-]{43}$/, "Некоректне посилання.");
const registerInput = z.object({ email, password, firstName: name, lastName: name }).strict();
const loginInput = z.object({ email, password: z.string().min(1).refine(value => Array.from(value).length <= 128 && Buffer.byteLength(value, "utf8") <= 512) }).strict();
const invalidSession = () => new ApiError(401, "SESSION_EXPIRED", "Сесія завершилась. Увійдіть знову.");
const invalidToken = () => new ApiError(400, "TOKEN_INVALID", "Посилання недійсне або термін його дії минув. Запросіть нове.");
const invalidCredentials = () => new ApiError(401, "INVALID_CREDENTIALS", "Неправильний email або пароль.");
const genericMail = { data: { message: "Якщо запит можна виконати, лист із подальшими діями буде надіслано." } };

async function lockUser(tx: Prisma.TransactionClient, id: string) {
  await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${id}::uuid FOR UPDATE`;
}
async function createSession(tx: Prisma.TransactionClient, userId: string, req: Request) {
  const raw = randomToken();
  const session = await tx.authSession.create({ data: { userId, refreshTokenHash: tokenHash(raw), expiresAt: new Date(Date.now() + sessionLifetimeMs), userAgent: req.get("User-Agent")?.slice(0, 512) } });
  return { session, raw };
}
async function respondWithSession(res: Response, user: User, session: { id: string; expiresAt: Date }, raw: string, status = 200) {
  const accessToken = await signAccess(user.id, session.id);
  res.cookie(refreshCookieName, raw, { ...cookieOptions, expires: session.expiresAt });
  res.status(status).json({ data: { user: userDTO(user), accessToken, expiresIn: accessLifetime } });
}

export function authRouter(options: { mailer?: AuthMailer; credentialLimit?: number } = {}) {
  const router = Router();
  const mailer = options.mailer ?? sendAuthMail;
  const limited = (limit: number, keyGenerator?: (req: Request, res: Response) => Promise<string>) => rateLimit({ windowMs: 15 * 60 * 1000, limit, keyGenerator, standardHeaders: "draft-8", legacyHeaders: false,
    handler: (_req, res) => res.status(429).json({ error: { code: "RATE_LIMITED", message: "Забагато спроб. Спробуйте пізніше.", requestId: res.locals.requestId } }) });
  const credentials = limited(options.credentialLimit ?? 30);
  const recovery = limited(options.credentialLimit ?? 10);
  const sessionRequests = limited(options.credentialLimit ?? 120);
  const emailAccountKey = async (req: Request, res: Response) => {
    if (res.locals.identity) return `user:${res.locals.identity.user.id}`;
    if (typeof req.body?.email === "string") return `email:${tokenHash(req.body.email.trim().toLowerCase().slice(0, 254))}`;
    return `anonymous:${ipKeyGenerator(req.ip ?? "127.0.0.1")}`;
  };
  const sessionAccountKey = async (req: Request) => {
    const raw = req.cookies[refreshCookieName];
    if (typeof raw === "string" && token.safeParse(raw).success) {
      const session = await db.authSession.findUnique({ where: { refreshTokenHash: tokenHash(raw) }, select: { userId: true } });
      if (session) return `user:${session.userId}`;
    }
    return `anonymous:${ipKeyGenerator(req.ip ?? "127.0.0.1")}`;
  };
  const credentialsAccount = limited(options.credentialLimit ?? 10, emailAccountKey);
  const recoveryAccount = limited(options.credentialLimit ?? 5, emailAccountKey);
  const sessionsAccount = limited(options.credentialLimit ?? 120, sessionAccountKey);
  router.use((_req, res, next) => { res.setHeader("Cache-Control", "no-store"); next(); });
  router.use((req, _res, next) => {
    if (req.method !== "GET" && req.method !== "HEAD" && req.get("Origin") !== config.APP_ORIGIN) {
      throw new ApiError(403, "ORIGIN_NOT_ALLOWED", "Цей запит має виконуватися зі сторінки маркетплейсу.");
    }
    next();
  });

  router.post("/register", credentials, credentialsAccount, async (req, res) => {
    const input = registerInput.parse(req.body);
    const passwordHash = await hashPassword(input.password);
    try {
      const result = await db.$transaction(async tx => {
        const user = await tx.user.create({ data: { email: input.email, firstName: input.firstName, lastName: input.lastName, passwordHash, role: "USER", status: "ACTIVE" } });
        await tx.notificationPreference.create({ data: { userId: user.id } });
        return { user, ...await createSession(tx, user.id, req) };
      });
      await respondWithSession(res, result.user, result.session, result.raw, 201);
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === "P2002") throw new ApiError(409, "EMAIL_ALREADY_EXISTS", "Цей email уже зареєстровано. Увійдіть або відновіть пароль.");
      throw error;
    }
  });
  router.post("/login", credentials, credentialsAccount, async (req, res) => {
    const input = loginInput.parse(req.body);
    const found = await db.user.findUnique({ where: { email: input.email } });
    // Unknown email still pays the password derivation cost, without a shared weak fake hash.
    if (!found) { await hashPassword(input.password); throw invalidCredentials(); }
    if (!await verifyPassword(input.password, found.passwordHash)) throw invalidCredentials();
    const result = await db.$transaction(async tx => {
      await lockUser(tx, found.id);
      const user = await tx.user.findUniqueOrThrow({ where: { id: found.id } });
      if (user.passwordHash !== found.passwordHash) throw invalidCredentials();
      return { user, ...await createSession(tx, user.id, req) };
    });
    await respondWithSession(res, result.user, result.session, result.raw);
  });
  router.post("/refresh", sessionRequests, sessionsAccount, async (req, res) => {
    z.object({}).strict().parse(req.body ?? {});
    const raw = req.cookies[refreshCookieName];
    if (typeof raw !== "string" || !token.safeParse(raw).success) throw invalidSession();
    const hash = tokenHash(raw);
    const found = await db.authSession.findUnique({ where: { refreshTokenHash: hash } });
    if (!found) throw invalidSession();
    const nextRaw = randomToken();
    const result = await db.$transaction(async tx => {
      await lockUser(tx, found.userId);
      const changed = await tx.authSession.updateMany({ where: { id: found.id, refreshTokenHash: hash, revokedAt: null, expiresAt: { gt: new Date() } }, data: { refreshTokenHash: tokenHash(nextRaw) } });
      if (changed.count !== 1) throw invalidSession();
      const user = await tx.user.findUniqueOrThrow({ where: { id: found.userId } });
      return { user, session: found };
    });
    await respondWithSession(res, result.user, result.session, nextRaw);
  });
  router.post("/logout", sessionRequests, async (req, res) => {
    z.object({}).strict().parse(req.body ?? {});
    const raw = req.cookies[refreshCookieName];
    const current = typeof raw === "string" ? await db.authSession.findUnique({ where: { refreshTokenHash: tokenHash(raw) } }) : null;
    let identity: { userId: string; sessionId: string } | undefined;
    const bearer = req.get("Authorization");
    if (bearer?.startsWith("Bearer ")) {
      try { identity = await readAccess(bearer.slice(7)); } catch { /* Logout remains idempotent for expired credentials. */ }
    }
    // A concurrent rotation may replace the cookie hash; a valid access sid still
    // identifies the session to revoke. Locking the user serializes with refresh.
    const target = current ? { userId: current.userId, sessionId: current.id } : identity;
    if (target) await db.$transaction(async tx => {
      await lockUser(tx, target.userId);
      await tx.authSession.updateMany({ where: { id: target.sessionId, userId: target.userId, revokedAt: null }, data: { revokedAt: new Date() } });
    });
    res.clearCookie(refreshCookieName, cookieOptions).status(204).end();
  });
  router.post("/logout-all", sessionRequests, requireIdentity, async (_req, res) => {
    z.object({}).strict().parse(_req.body ?? {});
    const userId = res.locals.identity!.user.id;
    await db.$transaction(async tx => {
      await lockUser(tx, userId);
      await tx.authSession.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: new Date() } });
    });
    res.clearCookie(refreshCookieName, cookieOptions).status(204).end();
  });
  router.get("/me", requireIdentity, (_req, res) => res.json({ data: { user: userDTO(res.locals.identity!.user) } }));

  async function issueMail(userId: string, type: AuthMailType, req: Request) {
    const raw = randomToken();
    const user = await db.$transaction(async tx => {
      await lockUser(tx, userId);
      const user = await tx.user.findUniqueOrThrow({ where: { id: userId } });
      await tx.authToken.updateMany({ where: { userId, type, usedAt: null }, data: { usedAt: new Date() } });
      await tx.authToken.create({ data: { userId, type, tokenHash: tokenHash(raw), expiresAt: new Date(Date.now() + (type === "PASSWORD_RESET" ? 30 * 60_000 : 24 * 60 * 60_000)) } });
      return user;
    });
    try { await mailer(user.email, type, raw); }
    catch { req.log.error({ event: "AUTH_MAIL_DELIVERY_FAILED", requestId: req.res?.locals.requestId }, "Authentication mail delivery failed"); }
  }
  router.post("/forgot-password", recovery, recoveryAccount, async (req, res) => {
    const input = z.object({ email }).strict().parse(req.body);
    const user = await db.user.findUnique({ where: { email: input.email } });
    if (user) await issueMail(user.id, "PASSWORD_RESET", req);
    res.status(202).json(genericMail);
  });
  router.post("/request-email-verification", recovery, requireIdentity, recoveryAccount, async (req, res) => {
    z.object({}).strict().parse(req.body ?? {});
    const user = res.locals.identity!.user;
    if (!user.emailVerifiedAt) await issueMail(user.id, "EMAIL_VERIFICATION", req);
    res.status(202).json(genericMail);
  });
  router.post("/reset-password", recovery, async (req, res) => {
    const input = z.object({ token, password }).strict().parse(req.body);
    const found = await db.authToken.findUnique({ where: { tokenHash: tokenHash(input.token) } });
    if (!found || found.type !== "PASSWORD_RESET" || found.usedAt || found.expiresAt <= new Date()) throw invalidToken();
    const passwordHash = await hashPassword(input.password);
    await db.$transaction(async tx => {
      await lockUser(tx, found.userId);
      const claimed = await tx.authToken.updateMany({ where: { id: found.id, usedAt: null, expiresAt: { gt: new Date() }, type: "PASSWORD_RESET" }, data: { usedAt: new Date() } });
      if (claimed.count !== 1) throw invalidToken();
      await tx.user.update({ where: { id: found.userId }, data: { passwordHash } });
      await tx.authToken.updateMany({ where: { userId: found.userId, type: "PASSWORD_RESET", usedAt: null }, data: { usedAt: new Date() } });
      await tx.authSession.updateMany({ where: { userId: found.userId, revokedAt: null }, data: { revokedAt: new Date() } });
    });
    res.clearCookie(refreshCookieName, cookieOptions).status(204).end();
  });
  router.post("/verify-email", recovery, async (req, res) => {
    const input = z.object({ token }).strict().parse(req.body);
    const found = await db.authToken.findUnique({ where: { tokenHash: tokenHash(input.token) } });
    if (!found || found.type !== "EMAIL_VERIFICATION") throw invalidToken();
    await db.$transaction(async tx => {
      await lockUser(tx, found.userId);
      const claimed = await tx.authToken.updateMany({ where: { id: found.id, usedAt: null, expiresAt: { gt: new Date() }, type: "EMAIL_VERIFICATION" }, data: { usedAt: new Date() } });
      if (claimed.count !== 1) throw invalidToken();
      await tx.user.update({ where: { id: found.userId }, data: { emailVerifiedAt: new Date() } });
    });
    res.status(204).end();
  });
  return router;
}
