import "dotenv/config";
import { z } from "zod";
import { isAbsolute, resolve } from "node:path";
const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  DATABASE_URL: z.string().min(1),
  APP_ORIGIN: z.string().url().default("http://localhost:8088"),
  JWT_SECRET: z.string().min(64),
  COOKIE_SECURE: z.enum(["true", "false"]).default("false").transform(value => value === "true"),
  SMTP_HOST: z.string().min(1).default("mailpit"),
  SMTP_PORT: z.coerce.number().int().min(1).max(65535).default(1025),
  MAIL_FROM: z.string().email().default("noreply@kram.local"),
  LOG_LEVEL: z.enum(["silent", "fatal", "error", "warn", "info", "debug", "trace"]).default("info"),
  UPLOAD_DIR: z.string().min(1).default(resolve("data/uploads")).refine(isAbsolute, "Use an absolute upload directory."),
}).superRefine((value, ctx) => {
  if (!URL.canParse(value.APP_ORIGIN)) return;
  const origin = new URL(value.APP_ORIGIN);
  if (origin.origin !== value.APP_ORIGIN || !["http:", "https:"].includes(origin.protocol)) {
    ctx.addIssue({ code: "custom", path: ["APP_ORIGIN"], message: "Use an exact HTTP(S) origin without a trailing slash or path." });
  }
  if (origin.protocol === "https:" && !value.COOKIE_SECURE) {
    ctx.addIssue({ code: "custom", path: ["COOKIE_SECURE"], message: "HTTPS requires secure cookies." });
  }
});
const parsed = envSchema.safeParse(process.env);
if (!parsed.success) {
  const names = parsed.error.issues.map(issue => issue.path.join(".")).join(", ");
  throw new Error(`Invalid or missing environment configuration: ${names}`);
}
export const config = parsed.data;
