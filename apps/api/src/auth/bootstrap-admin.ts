import { z } from "zod";
import { config } from "../config.js";
import { db } from "../db.js";
import { hashPassword } from "./crypto.js";

// Explicit local operator command only. No HTTP route and no promotion of an
// existing account; credentials arrive over stdin, never command arguments.
async function main() {
  const origin = new URL(config.APP_ORIGIN);
  const database = new URL(config.DATABASE_URL);
  if (process.env.ALLOW_LOCAL_ADMIN_BOOTSTRAP !== "true"
    || !["localhost", "127.0.0.1"].includes(origin.hostname)
    || !["db", "localhost", "127.0.0.1"].includes(database.hostname)
    || !["/marketplace", "/marketplace_test"].includes(database.pathname)) {
    throw new Error("Local admin bootstrap is disabled for this environment.");
  }
  let raw = "";
  for await (const chunk of process.stdin) {
    raw += chunk;
    if (Buffer.byteLength(raw) > 4096) throw new Error("Admin input is too large.");
  }
  const input = z.object({
    email: z.string().trim().toLowerCase().max(254).email(),
    firstName: z.string().trim().min(1).max(80), lastName: z.string().trim().min(1).max(80),
    password: z.string().refine(value => Array.from(value).length >= 12 && Array.from(value).length <= 128 && Buffer.byteLength(value, "utf8") <= 512),
  }).strict().parse(JSON.parse(raw));
  const passwordHash = await hashPassword(input.password);
  await db.$transaction(async tx => {
    const user = await tx.user.create({ data: { email: input.email, firstName: input.firstName, lastName: input.lastName, passwordHash, role: "ADMIN", status: "ACTIVE" } });
    await tx.notificationPreference.create({ data: { userId: user.id } });
  });
  process.stdout.write("Local administrator created. Sign in using the supplied credentials.\n");
}
main().catch(() => {
  process.stderr.write("Admin creation failed: verify local opt-in, required fields and that the email is unused. No existing account was promoted.\n");
  process.exitCode = 1;
}).finally(() => db.$disconnect());
