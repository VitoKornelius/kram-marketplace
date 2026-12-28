import { z } from "zod";
import type { StoreGlobalConfig, StoreSectionDraft, StoreTarget } from "@marketplace/shared";
import { uuidInput } from "../products/validation.js";
import { ApiError } from "../errors.js";

// Preserve paragraphs and tabs. HTML and invisible control characters are not
// part of this plain-text document format; the renderer still escapes all text.
const text = (max: number, min = 0) => z.string().max(max).min(min)
  .refine(value => !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value), "Текст містить недопустимий керівний символ.")
  .refine(value => !/<\/?[a-z][^>]*>/iu.test(value), "Використовуйте звичайний текст без HTML.");
const label = (max: number) => text(max, 1).refine(value => value.trim().length > 0, "Поле не може бути порожнім.");
export const slugInput = z.string().trim().toLowerCase().min(3).max(80).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
export const routeSlugInput = z.string().min(3).max(80).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
const counter = z.number().int().min(1).max(2147483647);
const ids = (max: number, min = 0) => z.array(uuidInput).min(min).max(max)
  .refine(value => new Set(value).size === value.length, "Ідентифікатори не можна повторювати.");
const byteBound = (value: unknown, maximum: number) => Buffer.byteLength(JSON.stringify(value), "utf8") <= maximum;
export const targetInput = z.discriminatedUnion("type", [
  z.object({ type: z.literal("PRODUCT"), id: uuidInput }).strict(),
  z.object({ type: z.literal("COLLECTION"), id: uuidInput }).strict(),
  z.object({ type: z.literal("STORE_PAGE"), page: z.enum(["HOME", "CATALOG", "ABOUT", "REVIEWS"]) }).strict(),
]);
const image = z.object({ mediaId: uuidInput, altText: label(200) }).strict().nullable();
const button = z.object({ label: label(60), target: targetInput }).strict().nullable();
const align = z.enum(["LEFT", "CENTER", "RIGHT"]);
const title = text(160), subtitle = text(500), body = text(10000);
export const globalInput = z.object({
  displayName: label(120), shortDescription: text(300), logoMediaId: uuidInput.nullable(),
  primaryColor: z.string().regex(/^#[0-9a-fA-F]{6}$/).transform(value => value.toUpperCase()),
  secondaryColor: z.string().regex(/^#[0-9a-fA-F]{6}$/).transform(value => value.toUpperCase()),
  font: z.enum(["SYSTEM", "SERIF", "MONO"]), buttonStyle: z.enum(["ROUNDED", "SQUARE"]),
  header: z.object({ showSearch: z.boolean(), menu: z.array(z.object({ label: label(60), target: targetInput }).strict()).min(2).max(7)
    .refine(menu => ["HOME", "CATALOG"].every(page => menu.some(item => item.target.type === "STORE_PAGE" && item.target.page === page)),
      "Меню має містити Головну та Каталог.") }).strict(),
  announcement: z.object({ enabled: z.boolean(), text: text(500), target: targetInput.nullable() }).strict(),
  footer: z.object({ text: text(2000) }).strict(),
}).strict().refine(value => byteBound(value, 16 * 1024), "Налаштування перевищують 16 КіБ.");
const common = { id: uuidInput, position: z.number().int().min(0).max(23).optional(), isVisible: z.boolean() };
const configSchemas = {
  HERO: z.object({ title, subtitle, image, button, align, size: z.enum(["SMALL", "MEDIUM", "LARGE"]), overlay: z.boolean() }).strict(),
  COLLECTION_LIST: z.object({ title, collectionIds: ids(12, 1), itemsPerRow: z.union([z.literal(3), z.literal(4), z.literal(5)]) }).strict(),
  FEATURED_PRODUCTS: z.object({ title, source: z.discriminatedUnion("type", [
    z.object({ type: z.literal("MANUAL"), productIds: ids(24, 1) }).strict(),
    z.object({ type: z.literal("COLLECTION"), collectionId: uuidInput }).strict(),
  ]), limit: z.number().int().min(1).max(24), itemsPerRow: z.union([z.literal(2), z.literal(3), z.literal(4)]), showAll: z.boolean() }).strict(),
  NEW_PRODUCTS: z.object({ title, limit: z.number().int().min(1).max(24), itemsPerRow: z.union([z.literal(2), z.literal(3), z.literal(4)]), showAll: z.boolean() }).strict(),
  PROMO_BANNER: z.object({ title, subtitle, image, button, align }).strict(),
  IMAGE_WITH_TEXT: z.object({ title, body, image, imageSide: z.enum(["LEFT", "RIGHT"]), button }).strict(),
  STORE_REVIEWS: z.object({ title, limit: z.number().int().min(1).max(6), showAll: z.boolean() }).strict(),
  TEXT_BLOCK: z.object({ title, body, align }).strict(),
};
const sectionInput = z.discriminatedUnion("type", [
  z.object({ ...common, type: z.literal("HERO"), config: configSchemas.HERO }).strict(),
  z.object({ ...common, type: z.literal("COLLECTION_LIST"), config: configSchemas.COLLECTION_LIST }).strict(),
  z.object({ ...common, type: z.literal("FEATURED_PRODUCTS"), config: configSchemas.FEATURED_PRODUCTS }).strict(),
  z.object({ ...common, type: z.literal("NEW_PRODUCTS"), config: configSchemas.NEW_PRODUCTS }).strict(),
  z.object({ ...common, type: z.literal("PROMO_BANNER"), config: configSchemas.PROMO_BANNER }).strict(),
  z.object({ ...common, type: z.literal("IMAGE_WITH_TEXT"), config: configSchemas.IMAGE_WITH_TEXT }).strict(),
  z.object({ ...common, type: z.literal("STORE_REVIEWS"), config: configSchemas.STORE_REVIEWS }).strict(),
  z.object({ ...common, type: z.literal("TEXT_BLOCK"), config: configSchemas.TEXT_BLOCK }).strict(),
]).superRefine((section, ctx) => {
  if (!byteBound(section.config, 8 * 1024)) ctx.addIssue({ code: "custom", path: ["config"], message: "Налаштування секції перевищують 8 КіБ." });
});
export const sectionsInput = z.array(sectionInput).max(24).superRefine((sections, ctx) => {
  const seen = new Set<string>();
  sections.forEach((section, index) => {
    if (seen.has(section.id)) ctx.addIssue({ code: "custom", path: [index, "id"], message: "Секцію не можна повторювати." });
    seen.add(section.id);
    if (section.position !== undefined && section.position !== index) ctx.addIssue({ code: "custom", path: [index, "position"], message: "Позиція має відповідати порядку масиву." });
  });
}).transform(sections => sections.map((section, position) => ({ ...section, position })) as StoreSectionDraft[]);
export type DesignDocument = { configVersion: 1; template: "CLASSIC" | "MODERN"; globalConfig: StoreGlobalConfig; sections: StoreSectionDraft[] };
export function references(document: Pick<DesignDocument, "globalConfig" | "sections">) {
  const products = new Set<string>(), collections = new Set<string>(), media = new Map<string, boolean>();
  const target = (value: StoreTarget | null) => { if (value?.type === "PRODUCT") products.add(value.id); if (value?.type === "COLLECTION") collections.add(value.id); };
  const asset = (id: string | null, visible: boolean) => { if (id) media.set(id, (media.get(id) ?? false) || visible); };
  asset(document.globalConfig.logoMediaId, true);
  document.globalConfig.header.menu.forEach(item => target(item.target));
  target(document.globalConfig.announcement.target);
  for (const section of document.sections) {
    const config = section.config;
    if ("image" in config) asset(config.image?.mediaId ?? null, section.isVisible);
    if ("button" in config) target(config.button?.target ?? null);
    if (section.type === "COLLECTION_LIST") section.config.collectionIds.forEach(id => collections.add(id));
    if (section.type === "FEATURED_PRODUCTS") {
      if (section.config.source.type === "COLLECTION") collections.add(section.config.source.collectionId);
      else section.config.source.productIds.forEach(id => products.add(id));
    }
  }
  return { products: [...products].sort(), collections: [...collections].sort(), media };
}
export const documentInput = z.object({ configVersion: z.literal(1), template: z.enum(["CLASSIC", "MODERN"]), globalConfig: globalInput, sections: sectionsInput }).strict()
  .superRefine((document, ctx) => {
    if (!byteBound(document, 128 * 1024)) ctx.addIssue({ code: "custom", path: ["sections"], message: "Документ перевищує 128 КіБ." });
    const refs = references(document);
    if (new Set([...refs.products, ...refs.collections, ...refs.media.keys()]).size > 200) ctx.addIssue({ code: "custom", path: ["sections"], message: "Дозволено до 200 різних посилань." });
  });
export const saveInput = z.object({ expectedRevision: counter, configVersion: z.literal(1), template: z.enum(["CLASSIC", "MODERN"]), globalConfig: globalInput, sections: sectionsInput }).strict()
  .superRefine((value, ctx) => {
    const { expectedRevision: _, ...document } = value;
    const parsed = documentInput.safeParse(document);
    if (!parsed.success) parsed.error.issues.forEach(issue => ctx.addIssue({ code: "custom", path: issue.path, message: issue.message }));
  });
export const replaceSectionsInput = z.object({ expectedRevision: counter, configVersion: z.literal(1), sections: sectionsInput }).strict();
export const createDraftInput = z.object({ expectedPublishedDesignId: uuidInput.nullable() }).strict();
export const publishInput = z.object({ expectedRevision: counter, expectedPublishedDesignId: uuidInput.nullable(), configVersion: z.literal(1) }).strict();
const collectionFields = { name: label(120), slug: slugInput, description: text(5000).nullable(), imageMediaId: uuidInput.nullable() };
export const createCollectionInput = z.object(collectionFields).strict();
export const patchCollectionInput = z.object(collectionFields).partial().extend({ expectedVersion: counter }).strict()
  .refine(value => Object.keys(value).some(key => key !== "expectedVersion"), "Передайте зміни добірки.");
export const collectionProductsInput = z.object({ expectedVersion: counter, productIds: ids(500) }).strict();
export const collectionActionInput = z.object({ expectedVersion: counter }).strict();
const page = z.string().regex(/^[1-9]\d*$/).transform(Number).pipe(z.number().int().max(100000)).default(1);
const pageSize = z.string().regex(/^[1-9]\d*$/).transform(Number).pipe(z.number().int().max(100)).default(20);
export const paginationInput = z.object({ page, pageSize }).strict();
export const collectionListInput = paginationInput.extend({ q: text(100).optional(), status: z.enum(["ACTIVE", "INACTIVE"]).optional() }).strict();
export const publicCollectionsInput = z.object({ page, pageSize: z.string().regex(/^[1-9]\d*$/).transform(Number).pipe(z.number().int().max(100)).default(24) }).strict();
export function requirePublishable(document: DesignDocument) {
  for (const section of document.sections) {
    if (section.type === "TEXT_BLOCK" && !section.config.body.trim()
      || section.type === "IMAGE_WITH_TEXT" && !section.config.body.trim() && !section.config.image
      || (section.type === "HERO" || section.type === "PROMO_BANNER") && !section.config.title.trim() && !section.config.image) {
      throw new ApiError(400, "DESIGN_INCOMPLETE", `Заповніть вміст секції ${section.position + 1}.`);
    }
  }
}
