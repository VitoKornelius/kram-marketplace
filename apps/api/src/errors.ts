import type { ErrorRequestHandler } from "express";
import { z, ZodError } from "zod";
import type { CheckoutBusinessErrorDetails, ReportAlreadyOpenDetails } from "@marketplace/shared";
type BusinessErrorDetails = CheckoutBusinessErrorDetails | ReportAlreadyOpenDetails;
const uuid = z.string().uuid();
const money = z.string().refine(value => /^(0|[1-9][0-9]{0,18})$/.test(value) && BigInt(value) <= 9223372036854775807n);
const priceFields = { oldRegularUnitPriceMinor: money, newRegularUnitPriceMinor: money, oldUnitPriceMinor: money, newUnitPriceMinor: money };
const boundedDetails: Record<string, z.ZodType> = {
  REPORT_ALREADY_OPEN: z.object({ reportId: uuid }).strict(),
  PRICE_CHANGED: z.object({ priceChanges: z.array(z.union([
    z.object({ sourceCartItemId: uuid, ...priceFields }).strict(),
    z.object({ orderItemId: uuid, ...priceFields }).strict(),
  ])).min(1).max(200) }).strict(),
  CHECKOUT_ITEMS_UNAVAILABLE: z.object({ unavailableItems: z.array(z.union([
    z.object({ sourceCartItemId: uuid, reason: z.literal("UNAVAILABLE") }).strict(),
    z.object({ orderItemId: uuid, reason: z.literal("UNAVAILABLE") }).strict(),
  ])).min(1).max(200) }).strict(),
  INSUFFICIENT_STOCK: z.object({ stockChanges: z.array(z.union([
    z.object({ sourceCartItemId: uuid, availableQuantity: z.number().int().min(0).max(2147483647) }).strict(),
    z.object({ orderItemId: uuid, availableQuantity: z.number().int().min(0).max(2147483647) }).strict(),
  ])).min(1).max(200) }).strict(),
  CHECKOUT_QUOTE_USED: z.object({ checkoutId: uuid }).strict(),
};
/** Both live errors and stored idempotent failures use this exact public allowlist. */
export function safeBusinessErrorDetails(code: string, value: unknown): BusinessErrorDetails | undefined {
  const parsed = Object.hasOwn(boundedDetails, code) ? boundedDetails[code]!.safeParse(value) : undefined;
  return parsed?.success ? parsed.data as BusinessErrorDetails : undefined;
}
export class ApiError extends Error {
  constructor(public status: number, public code: string, message: string, public details?: BusinessErrorDetails) { super(message); }
}
export function apiErrorBody(requestId: string, error: ApiError) {
  const details = safeBusinessErrorDetails(error.code, error.details);
  return { error: { code: error.code, message: error.message, requestId, ...(details ? { details } : {}) } };
}
export const errorHandler: ErrorRequestHandler = (error, req, res, _next) => {
  if (res.headersSent) { _next(error); return; }
  let status = 500, code = "INTERNAL_ERROR", message = "Не вдалося виконати запит.";
  let details: { field: string; message: string }[] | BusinessErrorDetails | undefined;
  if (error instanceof ApiError) { ({ status, code, message } = error); details = safeBusinessErrorDetails(code, error.details); }
  else if (error instanceof ZodError) {
    status = 400; code = "VALIDATION_ERROR"; message = "Перевірте введені дані.";
    details = error.issues.map(issue => ({ field: issue.path.join("."), message: issue.message }));
  } else if (error?.type === "entity.too.large") {
    status = 413; code = "PAYLOAD_TOO_LARGE"; message = "Запит завеликий.";
  } else if (error instanceof SyntaxError && "status" in error && error.status === 400) {
    status = 400; code = "VALIDATION_ERROR"; message = "Некоректні дані запиту.";
  }
  // Do not serialize database errors, SQL arguments, credential-bearing request bodies or mail content.
  if (status >= 500) req.log.error({ code, requestId: res.locals.requestId }, "Request failed");
  res.status(status).json({ error: { code, message, requestId: res.locals.requestId, ...(details ? { details } : {}) } });
};
