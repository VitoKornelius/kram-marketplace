import { z } from "zod";
import { ApiError } from "../errors.js";
import { uuidInput } from "../cart/validation.js";
export { uuidInput, noBody } from "../cart/validation.js";

export const addInput = z.object({ productId: uuidInput, selectedVariantId: uuidInput.nullable() }).strict();
export const replaceInput = z.object({ selectedVariantId: uuidInput.nullable(), expectedSelectedVariantId: uuidInput.nullable() }).strict();
function invalid(): never { throw new ApiError(400, "VALIDATION_ERROR", "Перевірте параметри порівняння."); }
function fields(originalUrl: string, allowed: readonly string[]) {
  const encoded = originalUrl.includes("?") ? originalUrl.slice(originalUrl.indexOf("?") + 1) : "";
  if (Buffer.byteLength(encoded, "utf8") > 8192) invalid();
  const result = new Map<string, string>();
  for (const pair of encoded ? encoded.split("&") : []) {
    const equal = pair.indexOf("=");
    if (equal < 1) invalid();
    let key: string, value: string;
    try {
      key = decodeURIComponent(pair.slice(0, equal).replaceAll("+", " "));
      value = decodeURIComponent(pair.slice(equal + 1).replaceAll("+", " "));
    } catch { invalid(); }
    if (!allowed.includes(key) || result.has(key)) invalid();
    result.set(key, value);
  }
  return result;
}
export function noComparisonQuery(originalUrl: string): void { fields(originalUrl, []); }
export function parseComparisonSummaryQuery(originalUrl: string): string[] {
  const value = fields(originalUrl, ["productIds"]).get("productIds");
  if (value === undefined || value === "") return [];
  return [...new Set(z.array(uuidInput).min(1).max(100).parse(value.split(",")))];
}
