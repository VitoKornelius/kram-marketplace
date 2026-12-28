import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";

export const analyticsCookieName = "marketplace_analytics_session";
export const analyticsCookieLifetimeMs = 30 * 24 * 60 * 60 * 1000;
const purpose = "kram:analytics-guest-session:v1:";
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
function signature(payload: string, secret: string): string {
  return createHmac("sha256", secret).update(purpose).update(payload).digest("base64url");
}

export function issueGuestSession(secret: string, now = Date.now()) {
  const sessionId = randomUUID(), expiresAt = now + analyticsCookieLifetimeMs;
  const payload = `${sessionId}.${expiresAt}`;
  return { sessionId, cookie: `${payload}.${signature(payload, secret)}` };
}

export function readGuestSession(value: unknown, secret: string, now = Date.now()): string | null {
  if (typeof value !== "string" || value.length > 128) return null;
  const parts = value.split(".");
  if (parts.length !== 3) return null;
  const [sessionId, expiry, mac] = parts as [string, string, string];
  if (!uuid.test(sessionId) || !/^[1-9][0-9]{12}$/.test(expiry) || !/^[A-Za-z0-9_-]{43}$/.test(mac)) return null;
  const expiresAt = Number(expiry);
  if (expiresAt <= now || expiresAt > now + analyticsCookieLifetimeMs) return null;
  const expected = signature(`${sessionId}.${expiry}`, secret);
  return timingSafeEqual(Buffer.from(mac), Buffer.from(expected)) ? sessionId : null;
}
