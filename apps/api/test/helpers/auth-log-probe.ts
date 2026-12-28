// Executed only as a child of auth.test.ts; stdout is the real Pino destination.
import assert from "node:assert/strict";
import request from "supertest";

assert.equal(process.env.NODE_ENV, "test");
assert.ok(process.env.DATABASE_TEST_URL, "Log probe requires the explicit isolated test DB");
assert.equal(process.env.DATABASE_URL, process.env.DATABASE_TEST_URL);
const email = process.env.AUTH_LOG_TEST_EMAIL!;
assert.match(email, /^auth-[a-f0-9-]+-log-probe-/);
const { createApp } = await import("../../src/app.js");
const { db } = await import("../../src/db.js");
const password = "LOG_PROBE_PRIVATE_PASSWORD_62!";
const malformedSecret = "LOG_PROBE_MALFORMED_BODY_SECRET";
const headerSecret = "LOG_PROBE_AUTHORIZATION_SECRET";
const urlSecret = "LOG_PROBE_URL_TOKEN_SECRET";
const exceptionSecret = "LOG_PROBE_MAIL_EXCEPTION_SECRET";
const secrets = [email, password, malformedSecret, headerSecret, urlSecret, exceptionSecret];
let resetToken = "";
const app = createApp({ credentialLimit: 1000, mailer: async (_to, _type, token) => {
  resetToken = token;
  secrets.push(token);
  throw new Error(`${exceptionSecret}: ${email} ${token}`);
} });
const origin = process.env.APP_ORIGIN!;
const post = (path: string, body: object) => request(app).post(`/api/v1/auth${path}`).set("Origin", origin).send(body);

try {
  const registration = await post("/register", { email, firstName: "Log", lastName: "Probe", password }).expect(201);
  const access = registration.body.data.accessToken as string;
  const cookie = (registration.headers["set-cookie"] as unknown as string[])[0]!.split(";")[0]!;
  secrets.push(access, cookie.slice(cookie.indexOf("=") + 1));
  const stored = await db.user.findUniqueOrThrow({ where: { email } });
  secrets.push(stored.passwordHash);
  await request(app).get("/api/v1/auth/me").set("Authorization", `Bearer ${access}`).set("Cookie", cookie).expect(200);
  const mail = await post("/forgot-password", { email }).expect(202);
  assert.deepEqual(Object.keys(mail.body.data), ["message"]);
  assert.ok(resetToken);
  await post("/reset-password", { token: resetToken, password: "short" }).expect(400);
  await post("/login", { email, password, accessToken: headerSecret }).expect(400);
  await request(app).post("/api/v1/auth/login").set("Origin", origin).set("Content-Type", "application/json")
    .send(`{"password":"${malformedSecret}",`).expect(400);
  await request(app).get(`/reset-password/${urlSecret}?token=${urlSecret}`).set("Authorization", `Bearer ${headerSecret}`)
    .set("Cookie", `marketplace_refresh=${headerSecret}`).expect(404);
  await request(app).get("/api/v1/auth/me").set("Authorization", `Bearer ${headerSecret}`).expect(401);
  await new Promise<void>((resolve, reject) => process.send!({ secrets }, error => error ? reject(error) : resolve()));
} finally {
  await db.$disconnect();
}
