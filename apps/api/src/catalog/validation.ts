import { Prisma } from "../generated/prisma/client.js";
import { ApiError } from "../errors.js";
import { moneyInput, uuidInput } from "../products/validation.js";
import type { AttributeFilter, CatalogQuery } from "./types.js";

const scalarKeys = new Set(["q", "categoryId", "storeId", "collectionId", "priceFromMinor", "priceToMinor", "inStock", "sale", "productRatingMin", "storeRatingMin", "sort", "page"]);
const decimalPattern = /^-?\d{1,20}(?:\.\d{1,10})?$/;
export function invalidCatalog(message: string): never { throw new ApiError(400, "VALIDATION_ERROR", message); }

function uuid(value: string): string {
  const parsed = uuidInput.safeParse(value);
  if (!parsed.success) invalidCatalog("Некоректний ідентифікатор фільтра.");
  return parsed.data;
}
function decimal(value: string): string {
  if (!decimalPattern.test(value)) invalidCatalog("Числовий фільтр потребує десяткового рядка до 20 цілих і 10 дробових цифр.");
  return new Prisma.Decimal(value).toFixed();
}
function boolean(value: string): boolean {
  if (value !== "true" && value !== "false") invalidCatalog("Логічний фільтр приймає тільки true або false.");
  return value === "true";
}
function money(value: string | undefined): string | null {
  if (value === undefined) return null;
  const parsed = moneyInput.safeParse(value);
  if (!parsed.success) invalidCatalog("Ціна має бути цілим рядком копійок у допустимому діапазоні.");
  return parsed.data;
}
function rating(value: string | undefined): number | null {
  if (value === undefined) return null;
  if (!/^[1-5]$/.test(value)) invalidCatalog("Мінімальний рейтинг має бути цілим числом від 1 до 5.");
  return Number(value);
}

/** Read the original URL: Express query-parser settings cannot change the accepted flat grammar. */
export function parseCatalogQuery(originalUrl: string): CatalogQuery {
  const separator = originalUrl.indexOf("?");
  const encoded = separator < 0 ? "" : originalUrl.slice(separator + 1);
  if (Buffer.byteLength(encoded, "utf8") > 16 * 1024) invalidCatalog("Рядок фільтрів перевищує 16 КіБ.");
  const scalars = new Map<string, string>();
  const groups = new Map<string, AttributeFilter>();
  const seen = new Set<string>();
  for (const pair of encoded ? encoded.split("&") : []) {
    if (!pair) invalidCatalog("Порожній параметр запиту.");
    const equal = pair.indexOf("=");
    if (equal < 0) invalidCatalog("Кожен параметр має містити значення.");
    let key: string, value: string;
    try {
      key = decodeURIComponent(pair.slice(0, equal).replaceAll("+", " "));
      value = decodeURIComponent(pair.slice(equal + 1).replaceAll("+", " "));
    } catch { invalidCatalog("Некоректне кодування параметрів запиту."); }
    if (scalarKeys.has(key)) {
      if (seen.has(key)) invalidCatalog("Параметри запиту не можна повторювати.");
      seen.add(key); scalars.set(key, value); continue;
    }
    const match = /^(attr|min|max|bool|text)\[([^\[\]]+)\]$/.exec(key);
    if (!match) invalidCatalog("Невідомий параметр або вкладена структура фільтра.");
    const kind = match[1]!, attributeId = uuid(match[2]!);
    const normalizedKey = `${kind}[${attributeId}]`;
    if (seen.has(normalizedKey)) invalidCatalog("Характеристику не можна повторювати в одному типі фільтра.");
    seen.add(normalizedKey);
    const existing = groups.get(attributeId);
    if (kind === "attr") {
      if (existing) invalidCatalog("Оберіть один тип фільтра для характеристики.");
      const values = value.split(",");
      if (!value || values.length > 50) invalidCatalog("Оберіть від 1 до 50 значень характеристики.");
      const optionIds = values.map(uuid).sort();
      if (new Set(optionIds).size !== optionIds.length) invalidCatalog("Значення характеристики не можна повторювати.");
      groups.set(attributeId, { attributeId, kind: "options", optionIds });
    } else if (kind === "text") {
      if (existing) invalidCatalog("Оберіть один тип фільтра для характеристики.");
      const text = value.trim().replace(/\s+/g, " ").toLowerCase();
      if (!text || text.length > 200 || text.includes("\u0000")) invalidCatalog("Текст характеристики: від 1 до 200 символів.");
      groups.set(attributeId, { attributeId, kind: "text", value: text });
    } else if (kind === "bool") {
      if (existing) invalidCatalog("Оберіть один тип фільтра для характеристики.");
      groups.set(attributeId, { attributeId, kind: "boolean", value: boolean(value) });
    } else {
      if (existing && existing.kind !== "number") invalidCatalog("Оберіть один тип фільтра для характеристики.");
      const filter: Extract<AttributeFilter, { kind: "number" }> = existing ?? { attributeId, kind: "number", min: null, max: null };
      filter[kind === "min" ? "min" : "max"] = decimal(value);
      groups.set(attributeId, filter);
    }
    if (groups.size > 32) invalidCatalog("Дозволено щонайбільше 32 характеристики у фільтрах.");
  }
  const normalizedText = scalars.get("q")?.trim().replace(/\s+/gu, " ").toLowerCase() ?? "";
  if (normalizedText.includes("\u0000")) invalidCatalog("Пошуковий запит містить недопустимий символ.");
  if (normalizedText.length > 200) invalidCatalog("Пошуковий запит має містити не більше 200 символів.");
  const q = normalizedText || null;
  const categoryId = scalars.has("categoryId") ? uuid(scalars.get("categoryId")!) : null;
  const storeId = scalars.has("storeId") ? uuid(scalars.get("storeId")!) : null;
  const collectionId = scalars.has("collectionId") ? uuid(scalars.get("collectionId")!) : null;
  if (collectionId && !storeId) invalidCatalog("Для добірки потрібно вказати магазин.");
  const priceFromMinor = money(scalars.get("priceFromMinor")), priceToMinor = money(scalars.get("priceToMinor"));
  if (priceFromMinor !== null && priceToMinor !== null && BigInt(priceFromMinor) > BigInt(priceToMinor)) {
    invalidCatalog("Мінімальна ціна перевищує максимальну.");
  }
  const sort = scalars.get("sort") ?? (q ? "relevance" : "newest");
  if (sort !== "relevance" && sort !== "newest" && sort !== "price_asc" && sort !== "price_desc" && sort !== "rating_desc") invalidCatalog("Невідоме сортування каталогу.");
  if (sort === "relevance" && !q) invalidCatalog("Сортування за відповідністю потребує пошукового запиту.");
  const rawPage = scalars.get("page") ?? "1";
  if (!/^[1-9][0-9]*$/.test(rawPage) || rawPage.length > 6 || Number(rawPage) > 100000) invalidCatalog("Номер сторінки має бути від 1 до 100000.");
  const attributes = [...groups.values()].sort((a, b) => a.attributeId.localeCompare(b.attributeId));
  for (const filter of attributes) if (filter.kind === "number" && filter.min !== null && filter.max !== null && new Prisma.Decimal(filter.min).greaterThan(filter.max)) {
    invalidCatalog("Мінімальне значення характеристики перевищує максимальне.");
  }
  if (attributes.length && !categoryId) invalidCatalog("Для характеристик оберіть кінцеву категорію.");
  return { q, categoryId, storeId, collectionId, priceFromMinor, priceToMinor,
    inStock: scalars.has("inStock") ? boolean(scalars.get("inStock")!) : false,
    sale: scalars.has("sale") ? boolean(scalars.get("sale")!) : false,
    productRatingMin: rating(scalars.get("productRatingMin")), storeRatingMin: rating(scalars.get("storeRatingMin")),
    sort, page: Number(rawPage), attributes };
}
