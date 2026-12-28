import assert from "node:assert/strict";
import { createHash, randomUUID, scrypt as scryptCallback, timingSafeEqual } from "node:crypto";
import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";
import { after, afterEach, beforeEach, describe, test } from "node:test";
import express from "express";
import request, { type Response as TestResponse } from "supertest";
import { decodeJwt, jwtVerify, SignJWT } from "jose";
import type { AuthMailer, AuthMailType } from "../src/auth/mail.js";

// HTTP transactions commit: an explicit isolated test database is mandatory.
// DATABASE_URL may already equal this value in the Docker verify service.
const testDatabase = process.env.DATABASE_TEST_URL;
if (testDatabase) {
  const parsed = new URL(testDatabase);
  assert.ok(["postgres:", "postgresql:"].includes(parsed.protocol), "DATABASE_TEST_URL must be PostgreSQL");
  assert.match(decodeURIComponent(parsed.pathname.slice(1)), /(?:^|[_-])test(?:ing)?(?:$|[_-])/i,
    "Refusing auth fixture writes: DATABASE_TEST_URL database name must identify a test database");
}
process.env.DATABASE_URL = testDatabase ?? "postgresql://test:test@127.0.0.1:1/auth_test";
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "auth-integration-test-only-secret-".repeat(4);
process.env.APP_ORIGIN = "http://localhost:8088";
process.env.COOKIE_SECURE = "false";
process.env.LOG_LEVEL = "silent";

const { createApp } = await import("../src/app.js");
const { db } = await import("../src/db.js");
const { requireIdentity, requireAuth, requireAdmin } = await import("../src/auth/middleware.js");
const { errorHandler } = await import("../src/errors.js");
const origin = process.env.APP_ORIGIN;
const prefix = `auth-${randomUUID().slice(0, 8)}-`;
const emails = new Set<string>();
const password = "Safe auth fixture password 42!";
const replacementPassword = "A different fixture password 57!";
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const key = new TextEncoder().encode(process.env.JWT_SECRET);
type Mail = { to: string; type: AuthMailType; token: string };
let mails: Mail[] = [];
let app: ReturnType<typeof createApp>;
const mailer: AuthMailer = async (to, type, token) => { mails.push({ to, type, token }); };

// These guards are exercised through HTTP without exposing test routes in production.
const guarded = express();
guarded.use((_req, res, next) => { res.locals.requestId = randomUUID(); next(); });
guarded.get("/identity", requireIdentity, (_req, res) => res.json({ userId: res.locals.identity!.user.id }));
guarded.post("/activity", ...requireAuth, (_req, res) => res.json({ userId: res.locals.identity!.user.id }));
guarded.get("/admin", ...requireAdmin, (_req, res) => res.json({ userId: res.locals.identity!.user.id }));
guarded.use(errorHandler);

function fixtureEmail(label = "user") {
  const value = `${prefix}${label}-${randomUUID().slice(0, 8)}@example.invalid`;
  emails.add(value);
  return value;
}
function post(path: string, body: object = {}, target = app) {
  return request(target).post(`/api/v1/auth${path}`).set("Origin", origin).send(body);
}
function cookie(response: TestResponse) {
  const values = response.headers["set-cookie"] as unknown as string[];
  const value = values?.find(item => item.startsWith("marketplace_refresh="));
  assert.ok(value, "Expected the refresh cookie");
  return value;
}
function cookiePair(response: TestResponse) { return cookie(response).split(";")[0]!; }
function rawRefresh(response: TestResponse) { return cookiePair(response).slice("marketplace_refresh=".length); }
function bearer(response: TestResponse) { return `Bearer ${response.body.data.accessToken}`; }
function me(response: TestResponse) { return request(app).get("/api/v1/auth/me").set("Authorization", bearer(response)); }
function errorCode(response: TestResponse, code: string) {
  assert.equal(response.body.error.code, code);
  assert.ok(response.body.error.requestId);
  if (response.headers["x-request-id"]) assert.equal(response.body.error.requestId, response.headers["x-request-id"]);
  assert.equal(response.body.error.stack, undefined);
}
function assertSafeUser(user: Record<string, unknown>) {
  assert.deepEqual(Object.keys(user).sort(), ["id", "email", "firstName", "lastName", "displayName", "phone", "role", "status",
    "blockedReason", "emailVerifiedAt", "createdAt"].sort());
}
async function register(label = "user") {
  const email = fixtureEmail(label);
  const response = await post("/register", { firstName: "Test", lastName: "User", email, password }).expect(201);
  return { response, email, id: response.body.data.user.id as string };
}
async function login(email: string, suppliedPassword = password) {
  return post("/login", { email, password: suppliedPassword }).expect(200);
}
async function sessionFor(response: TestResponse) {
  return db.authSession.findUniqueOrThrow({ where: { refreshTokenHash: sha256(rawRefresh(response)) } });
}
async function issueReset(email: string) {
  const previousCount = mails.length;
  await post("/forgot-password", { email }).expect(202);
  assert.equal(mails.length, previousCount + 1);
  const sent = mails.at(-1)!;
  assert.equal(sent.to, email);
  assert.equal(sent.type, "PASSWORD_RESET");
  return sent.token;
}
async function issueVerification(response: TestResponse) {
  const previousCount = mails.length;
  await post("/request-email-verification").set("Authorization", bearer(response)).expect(202);
  assert.equal(mails.length, previousCount + 1);
  assert.equal(mails.at(-1)!.type, "EMAIL_VERIFICATION");
  return mails.at(-1)!.token;
}
async function signedClaims(claims: Record<string, unknown>, options: { secret?: Uint8Array; issuer?: string; audience?: string; expiry?: number } = {}) {
  return new SignJWT(claims).setProtectedHeader({ alg: "HS256", typ: "JWT" }).setIssuedAt()
    .setIssuer(options.issuer ?? "kram-api").setAudience(options.audience ?? "kram-web")
    .setExpirationTime(options.expiry ?? Math.floor(Date.now() / 1000) + 900).sign(options.secret ?? key);
}
async function bootstrapAdmin(input: object, optIn: boolean) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = fork(fileURLToPath(new URL("../src/auth/bootstrap-admin.ts", import.meta.url)), [], {
      execArgv: ["--import", "tsx"], silent: true,
      env: { ...process.env, ALLOW_LOCAL_ADMIN_BOOTSTRAP: optIn ? "true" : "false" },
    });
    let stdout = "", stderr = "";
    const timer = setTimeout(() => { child.kill(); reject(new Error("Local admin bootstrap timed out")); }, 15_000);
    child.stdout!.on("data", chunk => { stdout += String(chunk); });
    child.stderr!.on("data", chunk => { stderr += String(chunk); });
    child.stdin!.on("error", error => { if ((error as NodeJS.ErrnoException).code !== "EPIPE") reject(error); });
    child.stdin!.end(JSON.stringify(input));
    child.once("error", error => { clearTimeout(timer); reject(error); });
    child.once("close", code => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
}

after(async () => { await db.$disconnect(); });
describe("authentication HTTP and committed database boundaries", {
  skip: testDatabase ? false : "Set DATABASE_TEST_URL to an isolated migrated test database", concurrency: false,
}, () => {
  beforeEach(() => { mails = []; app = createApp({ mailer, credentialLimit: 1000 }); });
  afterEach(async () => {
    // Concurrent moderation may notify this fixture's temporary ADMIN. Retire
    // exact owned identities rather than deleting recipients of durable history.
    if (emails.size) await db.$transaction(async tx => {
      await tx.authSession.updateMany({ where: { user: { email: { in: [...emails] } } }, data: { revokedAt: new Date() } });
      await tx.user.updateMany({ where: { email: { in: [...emails] } }, data: {
        status: "BLOCKED", blockedAt: new Date(), blockedReason: "Completed isolated authentication fixture",
      } });
    });
    emails.clear();
  });

  test("readiness reports a connected isolated test database", async () => {
    const response = await request(app).get("/api/v1/ready").expect(200);
    assert.deepEqual(response.body.data, { status: "ready", database: "connected" });
  });

  test("registration normalizes identity, derives a salted password and returns only the public DTO", async () => {
    const email = fixtureEmail("normalize");
    const started = Date.now();
    const response = await post("/register", { firstName: "  Ірина  ", lastName: "  Коваль  ", email: `  ${email.toUpperCase()}  `, password }).expect(201);
    const user = response.body.data.user;
    assert.equal(user.email, email);
    assert.equal(user.firstName, "Ірина");
    assert.equal(user.lastName, "Коваль");
    assert.equal(user.role, "USER");
    assert.equal(user.status, "ACTIVE");
    assertSafeUser(user);
    assert.equal(response.headers["cache-control"], "no-store");
    assert.equal(response.body.data.expiresIn, 900);
    const stored = await db.user.findUniqueOrThrow({ where: { id: user.id } });
    assert.equal(await db.notificationPreference.count({ where: { userId: user.id } }), 1);
    assert.notEqual(stored.passwordHash, password);
    const pieces = stored.passwordHash.split("$");
    assert.deepEqual(pieces.slice(0, 4), ["scrypt", "131072", "8", "1"]);
    assert.match(pieces[4]!, /^[a-f0-9]{32}$/);
    const independentlyDerived = await new Promise<Buffer>((resolve, reject) => scryptCallback(password, Buffer.from(pieces[4]!, "hex"), 64,
      { N: 131072, r: 8, p: 1, maxmem: 256 * 1024 * 1024 }, (error, value) => error ? reject(error) : resolve(value)));
    assert.ok(timingSafeEqual(independentlyDerived, Buffer.from(pieces[5]!, "hex")));
    assert.ok(!JSON.stringify(response.body).includes(stored.passwordHash));
    const session = await sessionFor(response);
    assert.equal(session.userId, user.id);
    assert.notEqual(session.refreshTokenHash, rawRefresh(response));
    assert.match(session.refreshTokenHash, /^[a-f0-9]{64}$/);
    assert.ok(session.expiresAt.getTime() >= started + 30 * 24 * 60 * 60_000);
    assert.ok(session.expiresAt.getTime() <= Date.now() + 30 * 24 * 60 * 60_000);
    const attributes = cookie(response);
    assert.match(attributes, /; HttpOnly(?:;|$)/i);
    assert.match(attributes, /; SameSite=Lax(?:;|$)/i);
    assert.match(attributes, /; Path=\/api\/v1\/auth(?:;|$)/i);
    assert.doesNotMatch(attributes, /; Secure(?:;|$)/i);
    const verified = await jwtVerify(response.body.data.accessToken, key, { issuer: "kram-api", audience: "kram-web", algorithms: ["HS256"] });
    assert.equal(verified.payload.sub, user.id);
    assert.equal(verified.payload.sid, session.id);
    assert.equal(verified.payload.exp! - verified.payload.iat!, 900);
    assert.deepEqual(Object.keys(verified.payload).sort(), ["aud", "exp", "iat", "iss", "sid", "sub"]);
    assertSafeUser((await me(response).expect(200)).body.data.user);
  });

  test("duplicate normalized emails return a conflict and concurrent registration creates one account", async () => {
    const email = fixtureEmail("duplicate");
    const payload = { firstName: "Test", lastName: "User", email, password };
    const responses = await Promise.all([post("/register", payload), post("/register", { ...payload, email: ` ${email.toUpperCase()} ` })]);
    assert.deepEqual(responses.map(response => response.status).sort(), [201, 409]);
    errorCode(responses.find(response => response.status === 409)!, "EMAIL_ALREADY_EXISTS");
    const users = await db.user.findMany({ where: { email }, include: { authSessions: true } });
    assert.equal(users.length, 1);
    assert.equal(users[0]!.authSessions.length, 1);
  });

  test("registration rejects privilege and ownership mass assignment without writing users", async () => {
    for (const extra of [{ role: "ADMIN" }, { status: "BLOCKED" }, { emailVerifiedAt: new Date().toISOString() }, { passwordHash: "injected" }, { id: randomUUID() }]) {
      const email = fixtureEmail("mass-assignment");
      const response = await post("/register", { firstName: "Test", lastName: "User", email, password, ...extra }).expect(400);
      errorCode(response, "VALIDATION_ERROR");
      assert.equal(await db.user.count({ where: { email } }), 0);
      assert.equal(response.headers["set-cookie"], undefined);
    }
  });

  test("registration enforces name, email and password limits before persistence", async () => {
    for (const invalid of [{ firstName: "   " }, { lastName: "x".repeat(81) }, { password: "x".repeat(11) }, { password: "x".repeat(129) }, { email: "not-an-email" }]) {
      const email = fixtureEmail("validation");
      errorCode(await post("/register", { firstName: "Test", lastName: "User", email, password, ...invalid }).expect(400), "VALIDATION_ERROR");
      assert.equal(await db.user.count({ where: { email } }), 0);
    }
  });

  test("login normalizes email, gives generic wrong-credential errors and never creates a failed session", async () => {
    const user = await register();
    const incorrect = await post("/login", { email: user.email, password: "Wrong password 99!" }).expect(401);
    const unknown = await post("/login", { email: fixtureEmail("absent"), password }).expect(401);
    errorCode(incorrect, "INVALID_CREDENTIALS");
    errorCode(unknown, "INVALID_CREDENTIALS");
    assert.equal(incorrect.body.error.message, unknown.body.error.message);
    assert.equal(incorrect.headers["set-cookie"], undefined);
    assert.equal(await db.authSession.count({ where: { userId: user.id } }), 1);
    const successful = await login(` ${user.email.toUpperCase()} `);
    assertSafeUser(successful.body.data.user);
    assert.notEqual(rawRefresh(successful), rawRefresh(user.response));
    assert.equal(await db.authSession.count({ where: { userId: user.id } }), 2);
  });

  test("password limits count Unicode code points and allow a 128-character 512-byte password", async () => {
    const email = fixtureEmail("unicode");
    const invalid = await post("/register", { firstName: "Test", lastName: "User", email, password: "😀".repeat(11) }).expect(400);
    errorCode(invalid, "VALIDATION_ERROR");
    const unicodePassword = "😀".repeat(128);
    await post("/register", { firstName: "Test", lastName: "User", email, password: unicodePassword }).expect(201);
    await login(email, unicodePassword);
    await post("/login", { email, password: "😀".repeat(129) }).expect(400);
  });

  test("two users stay distinct and caller-controlled IDs cannot change the authenticated identity", async () => {
    const first = await register("first");
    const second = await register("second");
    const stored = await db.user.findMany({ where: { id: { in: [first.id, second.id] } }, select: { passwordHash: true } });
    assert.equal(stored.length, 2);
    assert.notEqual(stored[0]!.passwordHash, stored[1]!.passwordHash, "Equal passwords must use independent salts");
    assert.equal((await me(first.response).query({ userId: second.id }).expect(200)).body.data.user.id, first.id);
    assert.equal((await me(second.response).expect(200)).body.data.user.id, second.id);
    errorCode(await request(app).get("/api/v1/auth/me").expect(401), "AUTH_REQUIRED");
    const firstSession = await sessionFor(first.response);
    const mixed = await signedClaims({ sub: second.id, sid: firstSession.id });
    errorCode(await request(app).get("/api/v1/auth/me").set("Authorization", `Bearer ${mixed}`).expect(401), "SESSION_EXPIRED");
  });

  test("JWT expiry, signature, issuer, audience and missing session claims are enforced over HTTP", async () => {
    const user = await register();
    const session = await sessionFor(user.response);
    const claims = { sub: user.id, sid: session.id };
    const invalid = ["not.a.jwt", await signedClaims(claims, { secret: new TextEncoder().encode("wrong-signature-secret".repeat(4)) }),
      await signedClaims(claims, { issuer: "different-api" }), await signedClaims(claims, { audience: "different-client" }),
      await signedClaims(claims, { expiry: Math.floor(Date.now() / 1000) - 1 }), await signedClaims({ sub: user.id }),
      await signedClaims({ sub: user.id, sid: randomUUID() })];
    for (const token of invalid) errorCode(await request(app).get("/api/v1/auth/me").set("Authorization", `Bearer ${token}`).expect(401), "SESSION_EXPIRED");
  });

  test("expired and revoked database sessions reject both unexpired access JWTs and refresh cookies", async () => {
    const user = await register();
    for (const change of [{ createdAt: new Date(Date.now() - 60_000), expiresAt: new Date(Date.now() - 1000) }, { revokedAt: new Date() }]) {
      const response = await login(user.email);
      const session = await sessionFor(response);
      await db.authSession.update({ where: { id: session.id }, data: change });
      errorCode(await me(response).expect(401), "SESSION_EXPIRED");
      errorCode(await post("/refresh").set("Cookie", cookiePair(response)).expect(401), "SESSION_EXPIRED");
    }
  });

  test("refresh rotates one session and preserves its absolute expiry; old cookies stop working", async () => {
    const user = await register();
    const original = await sessionFor(user.response);
    const absoluteExpiry = new Date(Date.now() + 5 * 60_000);
    await db.authSession.update({ where: { id: original.id }, data: { expiresAt: absoluteExpiry } });
    const rotated = await post("/refresh").set("Cookie", cookiePair(user.response)).expect(200);
    const next = await sessionFor(rotated);
    assert.equal(next.id, original.id);
    assert.equal(next.expiresAt.getTime(), absoluteExpiry.getTime());
    assert.notEqual(rawRefresh(rotated), rawRefresh(user.response));
    assert.equal(decodeJwt(rotated.body.data.accessToken).sid, original.id);
    errorCode(await post("/refresh").set("Cookie", cookiePair(user.response)).expect(401), "SESSION_EXPIRED");
    await me(rotated).expect(200);
    assert.equal(await db.authSession.count({ where: { userId: user.id } }), 1);
  });

  test("two concurrent refreshes consume the same cookie exactly once", async () => {
    const user = await register();
    const responses = await Promise.all([post("/refresh").set("Cookie", cookiePair(user.response)), post("/refresh").set("Cookie", cookiePair(user.response))]);
    assert.deepEqual(responses.map(response => response.status).sort(), [200, 401]);
    const winner = responses.find(response => response.status === 200)!;
    errorCode(responses.find(response => response.status === 401)!, "SESSION_EXPIRED");
    assert.equal(await db.authSession.count({ where: { userId: user.id } }), 1);
    assert.equal((await sessionFor(winner)).userId, user.id);
    await me(winner).expect(200);
    await post("/refresh").set("Cookie", cookiePair(winner)).expect(200);
  });

  test("logout is idempotent, clears the cookie and revokes only that session", async () => {
    const user = await register();
    const otherSession = await login(user.email);
    const otherUser = await register("unrelated");
    const loggedOut = await post("/logout").set("Cookie", cookiePair(user.response)).expect(204);
    assert.match(cookie(loggedOut), /marketplace_refresh=;/);
    assert.match(cookie(loggedOut), /Expires=Thu, 01 Jan 1970/i);
    errorCode(await me(user.response).expect(401), "SESSION_EXPIRED");
    await post("/refresh").set("Cookie", cookiePair(user.response)).expect(401);
    await post("/logout").set("Cookie", cookiePair(user.response)).expect(204);
    await post("/logout").expect(204);
    await me(otherSession).expect(200);
    await me(otherUser.response).expect(200);
  });

  test("logout-all requires identity and revokes every session only for that user", async () => {
    const user = await register();
    const otherSession = await login(user.email);
    const otherUser = await register("unrelated");
    await post("/logout-all").expect(401);
    await post("/logout-all").set("Authorization", bearer(user.response)).expect(204);
    for (const response of [user.response, otherSession]) {
      await me(response).expect(401);
      await post("/refresh").set("Cookie", cookiePair(response)).expect(401);
    }
    assert.equal(await db.authSession.count({ where: { userId: user.id, revokedAt: null } }), 0);
    await me(otherUser.response).expect(200);
    await post("/refresh").set("Cookie", cookiePair(otherUser.response)).expect(200);
  });

  test("logout with a stale pre-rotation cookie and valid access token revokes the rotated session", async () => {
    const user = await register();
    const rotated = await post("/refresh").set("Cookie", cookiePair(user.response)).expect(200);
    await post("/logout").set("Cookie", cookiePair(user.response)).set("Authorization", bearer(user.response)).expect(204);
    await me(rotated).expect(401);
    await post("/refresh").set("Cookie", cookiePair(rotated)).expect(401);
  });

  test("admin guards read the current role, reject users and revoke privileges immediately", async () => {
    const user = await register();
    await request(guarded).get("/admin").expect(401);
    errorCode(await request(guarded).get("/admin").set("Authorization", bearer(user.response)).expect(403), "FORBIDDEN");
    await request(app).get("/api/v1/admin/session").set("Authorization", bearer(user.response)).expect(403);
    await db.user.update({ where: { id: user.id }, data: { role: "ADMIN" } });
    await request(guarded).get("/admin").set("Authorization", bearer(user.response)).expect(200);
    await request(app).get("/api/v1/admin/session").set("Authorization", bearer(user.response)).expect(200);
    await db.user.update({ where: { id: user.id }, data: { role: "USER" } });
    await request(guarded).get("/admin").set("Authorization", bearer(user.response)).expect(403);
  });

  test("local admin bootstrap needs explicit opt-in, creates an admin and never promotes an existing user", {
    skip: testDatabase && new URL(testDatabase).pathname !== "/marketplace_test" ? "Bootstrap intentionally allows only marketplace_test" : false,
  }, async () => {
    const email = fixtureEmail("bootstrap");
    const input = { email, firstName: "Local", lastName: "Admin", password };
    const disabled = await bootstrapAdmin(input, false);
    assert.equal(disabled.code, 1);
    assert.equal(await db.user.count({ where: { email } }), 0);
    const created = await bootstrapAdmin(input, true);
    assert.equal(created.code, 0, created.stderr);
    const stored = await db.user.findUniqueOrThrow({ where: { email } });
    assert.equal(stored.role, "ADMIN");
    assert.equal(await db.notificationPreference.count({ where: { userId: stored.id } }), 1);
    const session = await login(email);
    await request(app).get("/api/v1/admin/session").set("Authorization", bearer(session)).expect(200);
    const existing = await register("no-promotion");
    const refused = await bootstrapAdmin({ ...input, email: existing.email }, true);
    assert.equal(refused.code, 1);
    assert.equal((await db.user.findUniqueOrThrow({ where: { id: existing.id } })).role, "USER");
    await request(app).get("/api/v1/admin/session").set("Authorization", bearer(existing.response)).expect(403);
    for (const result of [disabled, created, refused]) {
      assert.ok(!`${result.stdout}${result.stderr}`.includes(password));
      assert.ok(!`${result.stdout}${result.stderr}`.includes(email));
    }
  });

  test("BLOCKED users retain identity and session management while new activity and admin access are denied", async () => {
    const user = await register();
    await db.user.update({ where: { id: user.id }, data: { role: "ADMIN", status: "BLOCKED", blockedReason: "Test restriction" } });
    const profile = await me(user.response).expect(200);
    assert.equal(profile.body.data.user.status, "BLOCKED");
    assert.equal(profile.body.data.user.blockedReason, "Test restriction");
    await request(guarded).get("/identity").set("Authorization", bearer(user.response)).expect(200);
    for (const [method, path] of [["post", "/activity"], ["get", "/admin"]] as const) {
      errorCode(await request(guarded)[method](path).set("Authorization", bearer(user.response)).expect(403), "ACCOUNT_BLOCKED");
    }
    const restrictedLogin = await login(user.email);
    assert.equal(restrictedLogin.body.data.user.status, "BLOCKED");
    const restrictedRefresh = await post("/refresh").set("Cookie", cookiePair(restrictedLogin)).expect(200);
    assert.equal(restrictedRefresh.body.data.user.status, "BLOCKED");
    await post("/logout-all").set("Authorization", bearer(restrictedRefresh)).expect(204);
    await me(user.response).expect(401);
  });

  test("every mutating auth route rejects missing, foreign and lookalike Origins before any action", async () => {
    for (const path of ["/register", "/login", "/refresh", "/logout", "/logout-all", "/forgot-password", "/reset-password", "/request-email-verification", "/verify-email"]) {
      for (const suppliedOrigin of [undefined, "https://attacker.invalid", `${origin}.attacker.invalid`]) {
        let pending = request(app).post(`/api/v1/auth${path}`).send({});
        if (suppliedOrigin) pending = pending.set("Origin", suppliedOrigin);
        errorCode(await pending.expect(403), "ORIGIN_NOT_ALLOWED");
      }
    }
    assert.equal(mails.length, 0);
  });

  test("credential, recovery and session rate limits return structured 429s", async () => {
    const limited = createApp({ mailer, credentialLimit: 2 });
    for (const path of ["/login", "/forgot-password", "/refresh"]) {
      const expected = path === "/refresh" ? 401 : 400;
      await post(path, {}, limited).expect(expected);
      await post(path, {}, limited).expect(expected);
      const denied = await post(path, {}, limited).expect(429);
      errorCode(denied, "RATE_LIMITED");
      assert.ok(denied.headers["retry-after"]);
      assert.ok(denied.headers["ratelimit"]);
    }
  });

  test("login and recovery account limits survive IP, email normalization and route spelling changes", async () => {
    for (const path of ["/login", "/forgot-password"]) {
      const limited = createApp({ mailer, credentialLimit: 2 });
      const email = fixtureEmail("rate-account");
      const credentials = path === "/login" ? { password } : {};
      const initialStatus = path === "/login" ? 401 : 202;
      await post(path, { email, ...credentials }, limited).set("X-Forwarded-For", "192.0.2.10").expect(initialStatus);
      await post(`${path.toUpperCase()}/`, { email: ` ${email.toUpperCase()} `, ...credentials }, limited)
        .set("X-Forwarded-For", "192.0.2.11").expect(initialStatus);
      for (const [index, spelling] of [path, path.toUpperCase(), `${path}/`].entries()) {
        errorCode(await post(spelling, { email, ...credentials }, limited)
          .set("X-Forwarded-For", `192.0.2.${12 + index}`).expect(429), "RATE_LIMITED");
      }
      // A distinct account on the unused IP is not blocked by the first account's limit.
      await post(path, { email: fixtureEmail("different-rate-account"), ...credentials }, limited)
        .set("X-Forwarded-For", "192.0.2.15").expect(initialStatus);
    }
  });

  test("refresh and logout routes reject unknown body fields without rotating or revoking the session", async () => {
    const user = await register();
    const original = await sessionFor(user.response);
    for (const path of ["/refresh", "/logout", "/logout-all"]) {
      for (const body of [{ email: fixtureEmail("spoof-body") }, { token: rawRefresh(user.response) }]) {
        const response = await post(path, body).set("Cookie", cookiePair(user.response))
          .set("Authorization", bearer(user.response)).expect(400);
        errorCode(response, "VALIDATION_ERROR");
        const current = await db.authSession.findUniqueOrThrow({ where: { id: original.id } });
        assert.equal(current.refreshTokenHash, original.refreshTokenHash);
        assert.equal(current.revokedAt, null);
      }
    }
    await me(user.response).expect(200);
  });

  test("refresh account limits cannot be bypassed with changing emails and IP addresses", async () => {
    const user = await register();
    const limited = createApp({ mailer, credentialLimit: 2 });
    const first = await post("/refresh", {}, limited).set("Cookie", cookiePair(user.response)).set("X-Forwarded-For", "192.0.2.20").expect(200);
    const second = await post("/refresh", {}, limited).set("Cookie", cookiePair(first)).set("X-Forwarded-For", "192.0.2.21").expect(200);
    const current = await sessionFor(second);
    for (const [index, email] of [fixtureEmail("spoof-one"), fixtureEmail("spoof-two")].entries()) {
      const response = await post("/refresh", { email }, limited).set("Cookie", cookiePair(second))
        .set("X-Forwarded-For", `192.0.2.${22 + index}`);
      // Either early input validation or the exhausted account limit may reject
      // the request; neither ordering is allowed to issue another access token.
      assert.ok([400, 429].includes(response.status));
      assert.equal(response.body.data, undefined);
      assert.equal(response.headers["set-cookie"], undefined);
      assert.equal((await db.authSession.findUniqueOrThrow({ where: { id: current.id } })).refreshTokenHash, current.refreshTokenHash);
    }
    errorCode(await post("/refresh", {}, limited).set("Cookie", cookiePair(second)).set("X-Forwarded-For", "192.0.2.24").expect(429), "RATE_LIMITED");
  });

  test("forgot-password does not reveal account existence and stores only a bounded-lifetime token hash", async () => {
    const user = await register();
    const unknown = await post("/forgot-password", { email: fixtureEmail("unknown") }).expect(202);
    assert.equal(mails.length, 0);
    const started = Date.now();
    const known = await post("/forgot-password", { email: ` ${user.email.toUpperCase()} ` }).expect(202);
    assert.deepEqual(known.body, unknown.body);
    assert.equal(mails.length, 1);
    const sent = mails[0]!;
    assert.equal(sent.to, user.email);
    assert.equal(sent.type, "PASSWORD_RESET");
    assert.match(sent.token, /^[A-Za-z0-9_-]{43}$/);
    assert.ok(!JSON.stringify(known.body).includes(sent.token));
    const stored = await db.authToken.findUniqueOrThrow({ where: { tokenHash: sha256(sent.token) } });
    assert.notEqual(stored.tokenHash, sent.token);
    assert.equal(stored.userId, user.id);
    assert.equal(stored.usedAt, null);
    assert.ok(stored.expiresAt.getTime() >= started + 30 * 60_000);
    assert.ok(stored.expiresAt.getTime() <= Date.now() + 30 * 60_000);
  });

  test("reset reissue invalidates older links, expiry is enforced and token types cannot be swapped", async () => {
    const user = await register();
    const old = await issueReset(user.email);
    const current = await issueReset(user.email);
    assert.notEqual(old, current);
    assert.ok((await db.authToken.findUniqueOrThrow({ where: { tokenHash: sha256(old) } })).usedAt);
    errorCode(await post("/reset-password", { token: old, password: replacementPassword }).expect(400), "TOKEN_INVALID");
    await db.authToken.update({ where: { tokenHash: sha256(current) }, data: { createdAt: new Date(Date.now() - 60_000), expiresAt: new Date(Date.now() - 1000) } });
    errorCode(await post("/reset-password", { token: current, password: replacementPassword }).expect(400), "TOKEN_INVALID");
    const verification = await issueVerification(user.response);
    errorCode(await post("/reset-password", { token: verification, password: replacementPassword }).expect(400), "TOKEN_INVALID");
    const freshReset = await issueReset(user.email);
    errorCode(await post("/verify-email", { token: freshReset }).expect(400), "TOKEN_INVALID");
    await login(user.email);
  });

  test("password reset is single-use, changes the password and revokes all sessions without affecting another user", async () => {
    const user = await register();
    const otherSession = await login(user.email);
    const otherUser = await register("unrelated");
    const token = await issueReset(user.email);
    const reset = await post("/reset-password", { token, password: replacementPassword }).expect(204);
    assert.match(cookie(reset), /marketplace_refresh=;/);
    assert.ok((await db.authToken.findUniqueOrThrow({ where: { tokenHash: sha256(token) } })).usedAt);
    for (const response of [user.response, otherSession]) {
      await me(response).expect(401);
      await post("/refresh").set("Cookie", cookiePair(response)).expect(401);
    }
    assert.equal(await db.authSession.count({ where: { userId: user.id, revokedAt: null } }), 0);
    await post("/login", { email: user.email, password }).expect(401);
    await login(user.email, replacementPassword);
    errorCode(await post("/reset-password", { token, password: "Third fixture password 81!" }).expect(400), "TOKEN_INVALID");
    await login(user.email, replacementPassword);
    await me(otherUser.response).expect(200);
  });

  test("concurrent password resets consume a token exactly once", async () => {
    const user = await register();
    const token = await issueReset(user.email);
    const responses = await Promise.all([post("/reset-password", { token, password: replacementPassword }), post("/reset-password", { token, password: replacementPassword })]);
    assert.deepEqual(responses.map(response => response.status).sort(), [204, 400]);
    errorCode(responses.find(response => response.status === 400)!, "TOKEN_INVALID");
    await login(user.email, replacementPassword);
  });

  test("email verification reissue, expiry and single-use are enforced without revoking valid sessions", async () => {
    const user = await register();
    await post("/request-email-verification").expect(401);
    const started = Date.now();
    const first = await issueVerification(user.response);
    const stored = await db.authToken.findUniqueOrThrow({ where: { tokenHash: sha256(first) } });
    assert.ok(stored.expiresAt.getTime() >= started + 24 * 60 * 60_000);
    assert.ok(stored.expiresAt.getTime() <= Date.now() + 24 * 60 * 60_000);
    const second = await issueVerification(user.response);
    await post("/verify-email", { token: first }).expect(400);
    await db.authToken.update({ where: { tokenHash: sha256(second) }, data: { createdAt: new Date(Date.now() - 60_000), expiresAt: new Date(Date.now() - 1000) } });
    errorCode(await post("/verify-email", { token: second }).expect(400), "TOKEN_INVALID");
    const third = await issueVerification(user.response);
    const responses = await Promise.all([post("/verify-email", { token: third }), post("/verify-email", { token: third })]);
    assert.deepEqual(responses.map(response => response.status).sort(), [204, 400]);
    assert.ok((await db.user.findUniqueOrThrow({ where: { id: user.id } })).emailVerifiedAt);
    assert.ok((await me(user.response).expect(200)).body.data.user.emailVerifiedAt);
    await post("/verify-email", { token: third }).expect(400);
    const sentCount = mails.length;
    await post("/request-email-verification").set("Authorization", bearer(user.response)).expect(202);
    assert.equal(mails.length, sentCount);
  });

  test("mail delivery failures keep generic responses and actual structured logs never contain credentials or tokens", async () => {
    const email = fixtureEmail("log-probe");
    const result = await new Promise<{ stdout: string; stderr: string; secrets: string[] }>((resolve, reject) => {
      const child = fork(fileURLToPath(new URL("./helpers/auth-log-probe.ts", import.meta.url)), [], {
        execArgv: ["--import", "tsx"], silent: true,
        env: { ...process.env, LOG_LEVEL: "info", AUTH_LOG_TEST_EMAIL: email },
      });
      let stdout = "", stderr = "", secrets: string[] = [];
      const timer = setTimeout(() => { child.kill(); reject(new Error("Auth log probe timed out")); }, 30_000);
      child.stdout!.on("data", chunk => { stdout += String(chunk); });
      child.stderr!.on("data", chunk => { stderr += String(chunk); });
      child.on("message", message => { if (message && typeof message === "object" && "secrets" in message) secrets = message.secrets as string[]; });
      child.once("error", error => { clearTimeout(timer); reject(error); });
      child.once("close", code => {
        clearTimeout(timer);
        if (code !== 0) reject(new Error(`Auth log probe failed (exit ${code}): ${stderr}`));
        else resolve({ stdout, stderr, secrets });
      });
    });
    assert.ok(result.secrets.length >= 7, "Probe must exercise and report actual generated credentials");
    const lines = result.stdout.split(/\r?\n/).filter(line => line.startsWith("{"));
    assert.ok(lines.length >= 6, "Capture actual request logs, not a silent logger");
    const records = lines.map(line => JSON.parse(line));
    assert.ok(records.some(record => record.event === "AUTH_MAIL_DELIVERY_FAILED"));
    for (const secret of result.secrets) {
      assert.ok(!result.stdout.includes(secret), "A credential or personal field leaked to structured logs");
      assert.ok(!result.stderr.includes(secret), "A credential or personal field leaked to stderr");
    }
  });
});
