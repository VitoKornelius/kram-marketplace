import { randomUUID } from "node:crypto";
import pino from "pino";
import sanitizeHtml from "sanitize-html";
import { z } from "zod";
import type { StoreDesign, StoreDesignSummary, StoreDesignList, StoreGlobalConfig, StoreSectionDraft } from "@marketplace/shared";
import { Prisma, type StoreDesignVersion, type StoreSection } from "../generated/prisma/client.js";
import { config } from "../config.js";
import { ApiError } from "../errors.js";
import { conflict, expected, missing, operation, ownMedia, sellerStore, snapshot, type OperationContext, type Tx } from "./access.js";
import { createDraftInput, documentInput, paginationInput, publishInput, references, replaceSectionsInput, requirePublishable, saveInput, type DesignDocument } from "./validation.js";

const logger = pino({ level: config.LOG_LEVEL });
export type DesignRow = StoreDesignVersion & { sections: StoreSection[]; media: { mediaId: string; isPublic: boolean }[] };
export const designInclude = { sections: { orderBy: { position: "asc" as const } }, media: true };
export function designSummary(row: StoreDesignVersion): StoreDesignSummary {
  if (row.configVersion !== 1) throw new ApiError(404, "STOREFRONT_UNAVAILABLE", "Ця версія вітрини недоступна.");
  return { id: row.id, storeId: row.storeId, versionNumber: row.versionNumber, revision: row.revision,
    configVersion: 1, status: row.status, template: row.template, createdAt: row.createdAt.toISOString(), publishedAt: row.publishedAt?.toISOString() ?? null };
}
export function readDocument(row: DesignRow): DesignDocument {
  const parsed = documentInput.safeParse({ configVersion: row.configVersion, template: row.template, globalConfig: row.globalConfig,
    sections: row.sections.map(section => ({ id: section.id, type: section.type, position: section.position, isVisible: section.isVisible, config: section.config })) });
  if (!parsed.success) {
    logger.error({ code: "STOREFRONT_CONFIG_INVALID", designId: row.id, storeId: row.storeId, configVersion: row.configVersion,
      fields: parsed.error.issues.map(issue => issue.path.join(".")) }, "Stored storefront configuration is unsupported");
    throw new ApiError(404, "STOREFRONT_UNAVAILABLE", "Вітрина тимчасово недоступна.");
  }
  return parsed.data;
}
export function designDTO(row: DesignRow): StoreDesign {
  const document = readDocument(row);
  return { ...designSummary(row), globalConfig: document.globalConfig, sections: document.sections };
}
export async function loadDesign(tx: Tx, storeId: string, id: string, lock = false): Promise<DesignRow> {
  if (lock) await tx.$queryRaw`SELECT "id" FROM "StoreDesignVersion" WHERE "id" = ${id}::uuid AND "storeId" = ${storeId}::uuid FOR UPDATE`;
  const row = await tx.storeDesignVersion.findFirst({ where: { id, storeId }, include: designInclude });
  if (!row) throw missing();
  return row;
}
function draft(row: StoreDesignVersion) {
  if (row.status !== "DRAFT") conflict("STATUS_CONFLICT", "Змінювати та публікувати можна лише чернетку.");
}
export async function validateReferences(tx: Tx, storeId: string, document: DesignDocument) {
  const refs = references(document);
  // The Store lock already serializes every owned product/collection writer.
  // Locks on referenced rows also cover direct database updates consistently.
  if (refs.collections.length) {
    await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "Collection" WHERE "storeId" = ${storeId}::uuid AND "id" IN (${Prisma.join(refs.collections.map(id => Prisma.sql`${id}::uuid`))}) ORDER BY "id" FOR SHARE`);
    if (await tx.collection.count({ where: { id: { in: refs.collections }, storeId } }) !== refs.collections.length) throw missing();
  }
  if (refs.products.length) {
    await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "Product" WHERE "storeId" = ${storeId}::uuid AND "id" IN (${Prisma.join(refs.products.map(id => Prisma.sql`${id}::uuid`))}) ORDER BY "id" FOR SHARE`);
    if (await tx.product.count({ where: { id: { in: refs.products }, storeId } }) !== refs.products.length) throw missing();
  }
  await ownMedia(tx, storeId, [...refs.media.keys()], true);
  return refs;
}
async function writeSections(tx: Tx, row: Pick<DesignRow, "id" | "sections">, sections: StoreSectionDraft[]) {
  const ids = sections.map(section => section.id);
  const occupied = ids.length ? await tx.storeSection.findMany({ where: { id: { in: ids }, designVersionId: { not: row.id } }, select: { id: true } }) : [];
  if (occupied.length) throw missing();
  const previous = new Map(row.sections.map(section => [section.id, section]));
  await tx.storeSection.deleteMany({ where: { designVersionId: row.id } });
  if (sections.length) await tx.storeSection.createMany({ data: sections.map(section => ({ ...section, designVersionId: row.id,
    config: section.config as Prisma.InputJsonValue, createdAt: previous.get(section.id)?.createdAt,
    updatedAt: previous.get(section.id) && JSON.stringify(previous.get(section.id)!.config) === JSON.stringify(section.config)
      && previous.get(section.id)!.position === section.position && previous.get(section.id)!.isVisible === section.isVisible
      && previous.get(section.id)!.type === section.type ? previous.get(section.id)!.updatedAt : new Date() })) });
}
async function writeMedia(tx: Tx, designVersionId: string, refs: ReturnType<typeof references>) {
  await tx.storeDesignMedia.deleteMany({ where: { designVersionId } });
  if (refs.media.size) await tx.storeDesignMedia.createMany({ data: [...refs.media].map(([mediaId, isPublic]) => ({ designVersionId, mediaId, isPublic })) });
}
/** Only initial presentation defaults adapt legacy identity text. Never rewrite
 * Store fields, saved documents or published history through this conversion. */
function defaultPlainText(value: string | null, max: number, fallback: string): string {
  const escaped = sanitizeHtml(value ?? "", {
    allowedTags: [], allowedAttributes: {}, allowedSchemes: [],
    nonTextTags: ["script", "style", "textarea", "option", "xmp", "iframe", "svg", "math", "noscript"], nestingLimit: 20,
  });
  // sanitize-html escapes its plain output. Decode those escapes for plain-text
  // fields, then remove tag-shaped literal text too (for example &lt;b&gt;).
  const entities: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", "#39": "'", "#x27": "'" };
  const plain = escaped.replace(/&(amp|lt|gt|quot|apos|#39|#x27);/gi, (_match, entity: string) => entities[entity.toLowerCase()]!)
    .replace(/<\/?[a-z][^>]*>/giu, " ")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, " ").replace(/\s+/gu, " ").trim();
  // Do not split a surrogate pair when bounding the derived presentation text.
  return plain.slice(0, max).replace(/[\uD800-\uDBFF]$/u, "").trim() || fallback;
}
function defaults(store: { name: string; shortDescription: string | null }): DesignDocument {
  const displayName = defaultPlainText(store.name, 120, "Мій магазин");
  const shortDescription = defaultPlainText(store.shortDescription, 300, "Вітаємо у нашому магазині.");
  const globalConfig: StoreGlobalConfig = { displayName, shortDescription, logoMediaId: null,
    primaryColor: "#1D4ED8", secondaryColor: "#F1F5F9", font: "SYSTEM", buttonStyle: "ROUNDED",
    header: { showSearch: true, menu: [
      { label: "Головна", target: { type: "STORE_PAGE", page: "HOME" } }, { label: "Каталог", target: { type: "STORE_PAGE", page: "CATALOG" } },
      { label: "Про магазин", target: { type: "STORE_PAGE", page: "ABOUT" } }, { label: "Відгуки", target: { type: "STORE_PAGE", page: "REVIEWS" } },
    ] }, announcement: { enabled: false, text: "", target: null }, footer: { text: displayName } };
  return documentInput.parse({ configVersion: 1, template: "CLASSIC", globalConfig, sections: [
    { id: randomUUID(), type: "HERO", position: 0, isVisible: true, config: { title: displayName, subtitle: shortDescription, image: null,
      button: { label: "Переглянути каталог", target: { type: "STORE_PAGE", page: "CATALOG" } }, align: "LEFT", size: "MEDIUM", overlay: false } },
    { id: randomUUID(), type: "NEW_PRODUCTS", position: 1, isVisible: true, config: { title: "Нові товари", limit: 8, itemsPerRow: 4, showAll: true } },
  ] });
}
export function listDesigns(actorId: string, input: z.infer<typeof paginationInput>): Promise<StoreDesignList> {
  return snapshot(async tx => {
    const store = await sellerStore(tx, actorId);
    const currentDraft = await tx.storeDesignVersion.findFirst({ where: { storeId: store.id, status: "DRAFT" }, include: designInclude });
    const published = store.activePublishedDesignId ? await tx.storeDesignVersion.findFirst({ where: { id: store.activePublishedDesignId, storeId: store.id, status: "PUBLISHED" } }) : null;
    const where = { storeId: store.id, status: { not: "DRAFT" as const } };
    const total = await tx.storeDesignVersion.count({ where });
    const history = await tx.storeDesignVersion.findMany({ where, orderBy: { versionNumber: "desc" }, skip: (input.page - 1) * input.pageSize, take: input.pageSize });
    return { draft: currentDraft ? designDTO(currentDraft) : null, activePublished: published ? designSummary(published) : null,
      history: history.map(designSummary), pagination: { ...input, total, totalPages: Math.ceil(total / input.pageSize) } };
  });
}
export function getDesign(actorId: string, id: string) {
  return snapshot(async tx => { const store = await sellerStore(tx, actorId); return designDTO(await loadDesign(tx, store.id, id)); });
}
export function createDraft(context: OperationContext, input: z.infer<typeof createDraftInput>) {
  return operation(context, "DESIGN_DRAFT_CREATE", null, input, async (tx, store) => {
    if (store.activePublishedDesignId !== input.expectedPublishedDesignId) conflict("VERSION_CONFLICT", "Опубліковану версію вже змінено.");
    if (await tx.storeDesignVersion.findFirst({ where: { storeId: store.id, status: "DRAFT" }, select: { id: true } }))
      conflict("DRAFT_EXISTS", "У магазині вже є чернетка. Відкрийте її для редагування.");
    const prior = store.activePublishedDesignId ? await loadDesign(tx, store.id, store.activePublishedDesignId) : null;
    if (prior && prior.status !== "PUBLISHED") throw missing();
    const source = prior ? readDocument(prior) : defaults(store);
    const document = { ...source, sections: source.sections.map(section => ({ ...section, id: randomUUID() })) };
    const refs = await validateReferences(tx, store.id, document);
    const maximum = await tx.storeDesignVersion.aggregate({ where: { storeId: store.id }, _max: { versionNumber: true } });
    const row = await tx.storeDesignVersion.create({ data: { storeId: store.id, createdByUserId: context.actorId,
      versionNumber: (maximum._max.versionNumber ?? 0) + 1, revision: 1, configVersion: 1,
      template: document.template, globalConfig: document.globalConfig as Prisma.InputJsonValue } });
    await writeSections(tx, { id: row.id, sections: [] }, document.sections);
    await writeMedia(tx, row.id, refs);
    return designDTO(await loadDesign(tx, store.id, row.id));
  }, 201);
}
async function save(tx: Tx, row: DesignRow, document: DesignDocument) {
  const refs = await validateReferences(tx, row.storeId, document);
  await writeSections(tx, row, document.sections);
  await writeMedia(tx, row.id, refs);
  await tx.storeDesignVersion.update({ where: { id: row.id }, data: { template: document.template,
    globalConfig: document.globalConfig as Prisma.InputJsonValue, configVersion: 1, revision: { increment: 1 } } });
  return designDTO(await loadDesign(tx, row.storeId, row.id));
}
export function saveDesign(context: OperationContext, id: string, input: z.infer<typeof saveInput>) {
  return operation(context, "DESIGN_SAVE", id, input, async (tx, store) => {
    const row = await loadDesign(tx, store.id, id, true); draft(row); expected(row.revision, input.expectedRevision);
    const { expectedRevision: _, ...document } = input;
    return save(tx, row, documentInput.parse(document));
  });
}
export function replaceSections(context: OperationContext, id: string, input: z.infer<typeof replaceSectionsInput>) {
  return operation(context, "DESIGN_SECTIONS", id, input, async (tx, store) => {
    const row = await loadDesign(tx, store.id, id, true); draft(row); expected(row.revision, input.expectedRevision);
    return save(tx, row, documentInput.parse({ ...readDocument(row), sections: input.sections }));
  });
}
export function publishDesign(context: OperationContext, id: string, input: z.infer<typeof publishInput>) {
  return operation(context, "DESIGN_PUBLISH", id, input, async (tx, store) => {
    const row = await loadDesign(tx, store.id, id, true); draft(row); expected(row.revision, input.expectedRevision);
    if (store.activePublishedDesignId !== input.expectedPublishedDesignId) conflict("VERSION_CONFLICT", "Опубліковану версію вже змінено.");
    const document = readDocument(row); requirePublishable(document);
    const refs = await validateReferences(tx, store.id, document);
    if (refs.media.size !== row.media.length || row.media.some(item => refs.media.get(item.mediaId) !== item.isPublic))
      conflict("DESIGN_REFERENCES_INVALID", "Посилання на зображення не відповідають документу. Збережіть чернетку ще раз.");
    // The immediate unique PUBLISHED index requires archive first. SQL updates
    // status only, preserving every byte/timestamp of immutable history.
    if (store.activePublishedDesignId) await tx.$executeRaw`UPDATE "StoreDesignVersion" SET "status" = 'ARCHIVED'
      WHERE "id" = ${store.activePublishedDesignId}::uuid AND "storeId" = ${store.id}::uuid AND "status" = 'PUBLISHED'`;
    const published = await tx.storeDesignVersion.update({ where: { id }, data: { status: "PUBLISHED", publishedAt: new Date() } });
    await tx.store.update({ where: { id: store.id }, data: { activePublishedDesignId: id } });
    return { published: designSummary(published) };
  });
}
