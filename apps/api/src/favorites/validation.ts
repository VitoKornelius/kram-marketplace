import { z } from "zod";
import type { FavoriteSort } from "@marketplace/shared";
import { ApiError } from "../errors.js";
export { noBody, uuidInput } from "../cart/validation.js";
import { uuidInput } from "../cart/validation.js";

export type FavoriteQuery = { page: number; sort: FavoriteSort };
const sorts = z.enum(["recent", "price_asc", "price_desc", "rating_desc"]);
function invalid(): never { throw new ApiError(400, "VALIDATION_ERROR", "Перевірте параметри списку обраного."); }

/** Flat original-URL grammar also rejects duplicate and prototype-shaped fields. */
function fields(originalUrl: string, allowed: readonly string[]): Map<string, string> {
  const separator = originalUrl.indexOf("?");
  const encoded = separator < 0 ? "" : originalUrl.slice(separator + 1);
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

export function parseFavoriteQuery(originalUrl: string): FavoriteQuery {
  const values = fields(originalUrl, ["page", "sort"]);
  const rawPage = values.get("page") ?? "1";
  if (!/^[1-9]\d*$/.test(rawPage)) invalid();
  const page = Number(rawPage);
  if (!Number.isSafeInteger(page) || !Number.isSafeInteger((page - 1) * 24)) invalid();
  return { page, sort: sorts.parse(values.get("sort") ?? "recent") };
}

export function parseFavoriteSummaryQuery(originalUrl: string): string[] {
  const value = fields(originalUrl, ["productIds"]).get("productIds");
  if (value === undefined) return [];
  const ids = z.array(uuidInput).min(1).max(100).parse(value.split(","));
  return [...new Set(ids)];
}

export function noFavoriteQuery(originalUrl: string): void { fields(originalUrl, []); }
