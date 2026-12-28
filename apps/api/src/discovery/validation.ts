import { ApiError } from "../errors.js";

export type StoreDirectoryQuery = { page: number; pageSize: number; q?: string };
function invalid(): never { throw new ApiError(400, "VALIDATION_ERROR", "Перевірте параметри сторінки."); }

/** Inspect the original URL so duplicate/prototype-shaped query fields cannot disappear in Express parsing. */
function fields(originalUrl: string, allowed: readonly string[]): Map<string, string> {
  const separator = originalUrl.indexOf("?");
  const encoded = separator < 0 ? "" : originalUrl.slice(separator + 1);
  if (Buffer.byteLength(encoded, "utf8") > 1024) invalid();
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
export function parseStoreDirectoryQuery(originalUrl: string): StoreDirectoryQuery {
  const input = fields(originalUrl, ["page", "pageSize", "q"]);
  const integer = (name: string, fallback: string, max: number) => {
    const raw = input.get(name) ?? fallback;
    if (!/^[1-9]\d*$/.test(raw)) invalid();
    const value = Number(raw);
    if (!Number.isSafeInteger(value) || value > max) invalid();
    return value;
  };
  const page = integer("page", "1", 2147483647), pageSize = integer("pageSize", "24", 48);
  if ((page - 1) * pageSize > 2147483647) invalid();
  const q = input.get("q")?.trim().replace(/\s+/g, " ").toLowerCase();
  if (q && (q.length > 200 || q.includes("\u0000"))) invalid();
  return { page, pageSize, ...(q ? { q } : {}) };
}
export function noDiscoveryQuery(originalUrl: string): void { fields(originalUrl, []); }
