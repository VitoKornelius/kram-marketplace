import { parseMoney } from "../products/money";
import type { AttributeFilter, CatalogQuery, CatalogSchema, CatalogScope } from "./types";

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const scalarKeys = new Set(["q", "categoryId", "storeId", "collectionId", "priceFromMinor", "priceToMinor", "inStock", "sale", "sort", "page", "productRatingMin", "storeRatingMin"]);
const maximumMoney = 9223372036854775807n;
function invalid(message: string): never { throw new Error(message); }
function uuid(value: string, label: string): string {
  if (!uuidPattern.test(value)) invalid(`Некоректний ідентифікатор: ${label}.`);
  return value.toLowerCase();
}
function minor(value: string | null): string | null {
  if (value === null) return null;
  if (!/^(?:0|[1-9]\d*)$/.test(value) || value.length > 19 || BigInt(value) > maximumMoney) invalid("Некоректна сума в адресі каталогу.");
  return BigInt(value).toString();
}
export function normalizeDecimal(value: string): string {
  if (!/^-?\d{1,20}(?:\.\d{1,10})?$/.test(value)) invalid("Числова характеристика: до 20 цифр перед крапкою та до 10 після неї.");
  const negative = value.startsWith("-");
  const [rawWhole, rawFraction = ""] = (negative ? value.slice(1) : value).split(".");
  const whole = rawWhole!.replace(/^0+(?=\d)/, ""); const fraction = rawFraction.replace(/0+$/, "");
  return `${negative && (whole !== "0" || fraction) ? "-" : ""}${whole}${fraction ? `.${fraction}` : ""}`;
}
function decimalUnits(value: string): bigint {
  const negative = value.startsWith("-"); const [whole, fraction = ""] = (negative ? value.slice(1) : value).split(".");
  return (BigInt(whole!) * 10000000000n + BigInt(fraction.padEnd(10, "0"))) * (negative ? -1n : 1n);
}
function booleanValue(value: string, label: string): boolean {
  if (value !== "true" && value !== "false") invalid(`«${label}»: очікується true або false.`);
  return value === "true";
}

/** Parse the flat API grammar before making a request; never discard invalid input. */
export function parseCatalogState(search: string, routeCategoryId?: string | null, scope?: CatalogScope): CatalogQuery {
  const raw = search.replace(/^\?/, "");
  if (new TextEncoder().encode(raw).length > 16384) invalid("Адреса містить забагато фільтрів (межа — 16 КіБ).");
  for (const pair of raw ? raw.split("&") : []) if (!pair || !pair.includes("=")) invalid("Кожен параметр адреси має містити назву та знак «=». Порожні параметри не дозволені.");
  try { decodeURIComponent(raw.replace(/\+/g, " ")); } catch { invalid("Пошкоджене кодування адреси каталогу."); }
  const params = new URLSearchParams(raw); const seen = new Set<string>();
  const groups = new Map<string, AttributeFilter>();
  for (const [key, value] of params) {
    if (seen.has(key)) invalid(`Параметр «${key}» повторюється в адресі.`); seen.add(key);
    if (scalarKeys.has(key)) continue;
    const match = /^(attr|min|max|bool|text)\[([^\]]+)\]$/.exec(key);
    if (!match) invalid(`Невідомий параметр «${key}». Перевірте адресу.`);
    const kind = match[1]!; const id = uuid(match[2]!, "характеристика"); const previous = groups.get(id);
    if (kind === "attr") {
      if (previous) invalid("Характеристика повторюється або має різні типи фільтра.");
      const options = value.split(",").map(option => uuid(option, "опція"));
      if (options.length > 50 || new Set(options).size !== options.length) invalid("Оберіть до 50 різних опцій однієї характеристики.");
      groups.set(id, { attributeId: id, kind: "options", optionIds: options.sort() });
    } else if (kind === "text") {
      if (previous) invalid("Характеристика повторюється або має різні типи фільтра.");
      const text = value.trim().replace(/\s+/g, " ").toLowerCase();
      if (!text || text.length > 200 || text.includes("\u0000")) invalid("Текст характеристики: від 1 до 200 символів.");
      groups.set(id, { attributeId: id, kind: "text", value: text });
    } else if (kind === "bool") {
      if (previous) invalid("Характеристика повторюється або має різні типи фільтра.");
      groups.set(id, { attributeId: id, kind: "boolean", value: booleanValue(value, "характеристика") });
    } else {
      if (previous && previous.kind !== "number") invalid("Характеристика має різні типи фільтра.");
      const next = previous as Extract<AttributeFilter, { kind: "number" }> | undefined;
      const edge = kind as "min" | "max";
      if (next?.[edge] !== null && next?.[edge] !== undefined) invalid("Межа характеристики повторюється.");
      groups.set(id, { attributeId: id, kind: "number", min: next?.min ?? null, max: next?.max ?? null, [edge]: normalizeDecimal(value) });
    }
  }
  if (groups.size > 32) invalid("Можна застосувати до 32 характеристик одночасно.");
  const q = params.get("q")?.trim().replace(/\s+/g, " ").toLowerCase() || null;
  if (q && (q.length > 200 || q.includes("\u0000"))) invalid("Пошуковий запит має містити до 200 символів без нульового символу.");
  const identifier = (key: string) => params.has(key) ? uuid(params.get(key)!, key) : null;
  let categoryId = identifier("categoryId"); let storeId = identifier("storeId"); let collectionId = identifier("collectionId");
  if (routeCategoryId) {
    const routeId = uuid(routeCategoryId, "категорія");
    if (categoryId && categoryId !== routeId) invalid("Категорія в адресі не відповідає параметру categoryId.");
    categoryId = routeId;
  }
  if (scope) {
    const fixedStore = uuid(scope.storeId, "магазин"); const fixedCollection = scope.collectionId ? uuid(scope.collectionId, "добірка") : null;
    if (storeId && storeId !== fixedStore || fixedCollection && collectionId && collectionId !== fixedCollection) invalid("Параметри адреси не відповідають поточному магазину або добірці.");
    storeId = fixedStore; collectionId = fixedCollection ?? collectionId;
  }
  if (collectionId && !storeId) invalid("Для добірки потрібно вказати магазин.");
  if (groups.size && !categoryId) invalid("Спершу оберіть кінцеву категорію для фільтрів характеристик.");
  const priceFromMinor = minor(params.get("priceFromMinor")); const priceToMinor = minor(params.get("priceToMinor"));
  if (priceFromMinor !== null && priceToMinor !== null && BigInt(priceFromMinor) > BigInt(priceToMinor)) invalid("Ціна «від» не може перевищувати ціну «до».");
  const sort = params.get("sort") ?? (q ? "relevance" : "newest");
  if (!["relevance", "newest", "price_asc", "price_desc", "rating_desc"].includes(sort) || sort === "relevance" && !q) invalid("Некоректне сортування. Релевантність доступна лише для пошуку.");
  const ratingMin = (key: string) => { const value = params.get(key); if (value === null) return null; if (!/^[1-5]$/.test(value)) invalid("Мінімальний рейтинг має бути цілим числом від 1 до 5."); return Number(value); };
  const page = params.get("page") ?? "1";
  if (!/^[1-9][0-9]*$/.test(page) || page.length > 6 || Number(page) > 100000) invalid("Номер сторінки має бути цілим числом від 1 до 100000.");
  const attributes = [...groups.values()].sort((a, b) => a.attributeId.localeCompare(b.attributeId));
  for (const attribute of attributes) if (attribute.kind === "number" && attribute.min !== null && attribute.max !== null && decimalUnits(attribute.min) > decimalUnits(attribute.max)) invalid("Нижня межа характеристики не може перевищувати верхню.");
  return { q, categoryId, storeId, collectionId, priceFromMinor, priceToMinor,
    productRatingMin: ratingMin("productRatingMin"), storeRatingMin: ratingMin("storeRatingMin"),
    inStock: params.has("inStock") ? booleanValue(params.get("inStock")!, "наявність") : false,
    sale: params.has("sale") ? booleanValue(params.get("sale")!, "знижка") : false,
    sort: sort as CatalogQuery["sort"], page: Number(page), attributes };
}

export function filterableAttributes(schema: CatalogSchema) {
  return schema.attributes.filter(attribute => attribute.filterable && attribute.status !== "INACTIVE")
    .map(attribute => ({ ...attribute, options: attribute.options.filter(option => option.isActive !== false) }));
}
export function validateSchemaFilters(query: CatalogQuery, schema: CatalogSchema | null): void {
  if (!query.attributes.length) return;
  if (!schema || !schema.category.isLeaf || schema.category.id !== query.categoryId) invalid("Характеристики доступні лише в обраній кінцевій категорії.");
  const allowed = filterableAttributes(schema);
  for (const filter of query.attributes) {
    const attribute = allowed.find(item => item.id === filter.attributeId);
    if (!attribute) invalid("Одна з обраних характеристик більше не доступна для фільтрації в цій категорії.");
    if (filter.kind === "options") {
      if (!["SELECT", "MULTISELECT"].includes(attribute.type) || filter.optionIds.some(id => !attribute.options.some(option => option.id === id))) invalid(`«${attribute.name}»: опція недоступна або має інший тип.`);
    } else if (filter.kind === "number" ? attribute.type !== "NUMBER" : filter.kind === "text" ? attribute.type !== "TEXT" : attribute.type !== "BOOLEAN") invalid(`«${attribute.name}»: некоректний тип фільтра.`);
  }
}

export function serializeCatalogState(query: CatalogQuery): string {
  const params = new URLSearchParams();
  for (const key of ["q", "categoryId", "storeId", "collectionId", "priceFromMinor", "priceToMinor"] as const) if (query[key] !== null) params.set(key, query[key]!);
  if (query.inStock) params.set("inStock", "true"); if (query.sale) params.set("sale", "true");
  if (query.productRatingMin != null) params.set("productRatingMin", String(query.productRatingMin)); if (query.storeRatingMin != null) params.set("storeRatingMin", String(query.storeRatingMin));
  if (query.sort !== (query.q ? "relevance" : "newest")) params.set("sort", query.sort);
  if (query.page !== 1) params.set("page", String(query.page));
  for (const filter of [...query.attributes].sort((a, b) => a.attributeId.localeCompare(b.attributeId))) {
    if (filter.kind === "options") params.set(`attr[${filter.attributeId}]`, [...filter.optionIds].sort().join(","));
    else if (filter.kind === "text") params.set(`text[${filter.attributeId}]`, filter.value);
    else if (filter.kind === "boolean") params.set(`bool[${filter.attributeId}]`, String(filter.value));
    else { if (filter.min !== null) params.set(`min[${filter.attributeId}]`, filter.min); if (filter.max !== null) params.set(`max[${filter.attributeId}]`, filter.max); }
  }
  return params.toString();
}
export function catalogHref(pathname: string, query: CatalogQuery): string {
  const params = new URLSearchParams(serializeCatalogState(query));
  if (pathname.startsWith("/catalog/")) params.delete("categoryId");
  if (pathname.startsWith("/store/")) { params.delete("storeId"); params.delete("collectionId"); }
  return `${pathname}${params.size ? `?${params}` : ""}`;
}
export function clearCatalogFilters(query: CatalogQuery): CatalogQuery {
  return { ...query, priceFromMinor: null, priceToMinor: null, productRatingMin: null, storeRatingMin: null, inStock: false, sale: false, attributes: [], page: 1 };
}
export function categoryHref(path: string | null, query: CatalogQuery): string {
  return catalogHref(path === null ? "/catalog" : `/catalog/${path.split("/").map(encodeURIComponent).join("/")}`, { ...query, categoryId: null, attributes: [], page: 1 });
}
export function parseStoreCatalogState(search: string): CatalogQuery {
  const params = new URLSearchParams(search);
  if (params.has("storeId") || params.has("collectionId")) invalid("Магазин і добірка визначаються адресою сторінки. Приберіть storeId та collectionId з параметрів.");
  return parseCatalogState(search);
}
export function scopedCategoryHref(pathname: string, categoryId: string | null, query: CatalogQuery): string {
  return catalogHref(pathname, { ...query, categoryId, attributes: [], page: 1, storeId: null, collectionId: null });
}
export function priceInputToMinor(value: string): string | null { return value.trim() ? parseMoney(value) : null; }
