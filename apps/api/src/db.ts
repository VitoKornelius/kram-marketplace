import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "./generated/prisma/client.js";
import { config } from "./config.js";
const adapter = new PrismaPg({ connectionString: config.DATABASE_URL, connectionTimeoutMillis: 3000 });
export const db = new PrismaClient({ adapter });
