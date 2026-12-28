import { createHash, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { SignJWT, jwtVerify } from "jose";
import { config } from "../config.js";

const cost = { N: 131072, r: 8, p: 1, maxmem: 256 * 1024 * 1024 };
const derive = (password: string, salt: Buffer) => new Promise<Buffer>((resolve, reject) => {
  scrypt(password, salt, 64, cost, (error, key) => error ? reject(error) : resolve(key));
});
export async function hashPassword(password: string) {
  const salt = randomBytes(16);
  const key = await derive(password, salt);
  return `scrypt$131072$8$1$${salt.toString("hex")}$${key.toString("hex")}`;
}
export async function verifyPassword(password: string, hash: string) {
  const parts = hash.split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt" || parts[1] !== "131072" || parts[2] !== "8" || parts[3] !== "1"
    || !/^[0-9a-f]{32}$/.test(parts[4]!) || !/^[0-9a-f]{128}$/.test(parts[5]!)) return false;
  const actual = await derive(password, Buffer.from(parts[4]!, "hex"));
  return timingSafeEqual(actual, Buffer.from(parts[5]!, "hex"));
}
export const randomToken = () => randomBytes(32).toString("base64url");
export const tokenHash = (token: string) => createHash("sha256").update(token).digest("hex");
const key = new TextEncoder().encode(config.JWT_SECRET);
export const accessLifetime = 15 * 60;
export const sessionLifetimeMs = 30 * 24 * 60 * 60 * 1000;
export const signAccess = (userId: string, sessionId: string) => new SignJWT({ sid: sessionId })
  .setProtectedHeader({ alg: "HS256", typ: "JWT" }).setSubject(userId).setIssuedAt()
  .setIssuer("kram-api").setAudience("kram-web").setExpirationTime(`${accessLifetime}s`).sign(key);
export async function readAccess(token: string) {
  const { payload } = await jwtVerify(token, key, { algorithms: ["HS256"], issuer: "kram-api", audience: "kram-web", requiredClaims: ["sub", "sid", "iat", "exp"] });
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (typeof payload.sub !== "string" || typeof payload.sid !== "string" || !uuid.test(payload.sub) || !uuid.test(payload.sid)) throw new Error("Invalid token identity");
  return { userId: payload.sub, sessionId: payload.sid };
}
