import { z } from "zod";
import { SELLER_ANALYTICS_PERIODS, SELLER_PRODUCT_SORTS } from "@marketplace/shared";
export { query } from "../notifications/validation.js";

const date = z.string().regex(/^(20\d{2}|2100)-\d{2}-\d{2}$/).refine(value => {
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}, "Укажіть справжню календарну дату.");
const fields = { period: z.enum(SELLER_ANALYTICS_PERIODS).default("LAST_30_DAYS"), from: date.optional(), to: date.optional() };
const positive = (max: number) => z.string().regex(/^[1-9][0-9]*$/).transform(Number).pipe(z.number().int().max(max));
function periodCheck(value: { period: string; from?: string; to?: string }, ctx: z.RefinementCtx) {
  if (value.period !== "CUSTOM") {
    if (value.from !== undefined || value.to !== undefined) ctx.addIssue({ code: "custom", message: "Дати дозволені лише для CUSTOM." });
    return;
  }
  if (!value.from || !value.to) { ctx.addIssue({ code: "custom", message: "Для CUSTOM потрібні from і to." }); return; }
  const days = (Date.parse(value.to) - Date.parse(value.from)) / 86400000 + 1;
  if (!(days >= 1 && days <= 3660)) ctx.addIssue({ code: "custom", message: "Період має містити від 1 до 3660 календарних днів." });
}
export const periodInput = z.object(fields).strict().superRefine(periodCheck);
export const productsInput = z.object({ ...fields, page: positive(100000).default(1), pageSize: positive(100).default(20),
  sort: z.enum(SELLER_PRODUCT_SORTS).default("COMPLETED_UNITS") }).strict().superRefine(periodCheck);
export const transactionsInput = z.object({ ...fields, page: positive(100000).default(1), pageSize: positive(100).default(20),
  status: z.enum(["ALL", "HELD", "RELEASED", "REFUNDED", "DISPUTED", "PAID_OUT"]).default("ALL") }).strict().superRefine(periodCheck);
