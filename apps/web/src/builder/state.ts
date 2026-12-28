import type { StoreDesign, StoreSectionDraft, StoreSectionType, StoreTarget, Storefront, StorefrontPreview, PublicCollection, HydratedStoreSection, StoreImageInput, StoreButtonInput } from "@marketplace/shared";
import type { CatalogCard } from "../catalog/types";
export const sectionLabels: Record<StoreSectionType, string> = { HERO: "Головний банер", COLLECTION_LIST: "Колекції", FEATURED_PRODUCTS: "Вибрані товари", NEW_PRODUCTS: "Нові товари", PROMO_BANNER: "Промобанер", IMAGE_WITH_TEXT: "Зображення з текстом", STORE_REVIEWS: "Відгуки", TEXT_BLOCK: "Текстовий блок" };
export function newSection(type: StoreSectionType, id: string, position: number): StoreSectionDraft {
  const common = { id, position, isVisible: true };
  switch (type) {
    case "HERO": return { ...common, type, config: { title: "Вітаємо у нашому магазині", subtitle: "", image: null, button: null, align: "LEFT", size: "MEDIUM", overlay: false } };
    case "COLLECTION_LIST": return { ...common, type, config: { title: "Наші колекції", collectionIds: [], itemsPerRow: 3 } };
    case "FEATURED_PRODUCTS": return { ...common, type, config: { title: "Обрані товари", source: { type: "MANUAL", productIds: [] }, limit: 8, itemsPerRow: 4, showAll: true } };
    case "NEW_PRODUCTS": return { ...common, type, config: { title: "Нові надходження", limit: 8, itemsPerRow: 4, showAll: true } };
    case "PROMO_BANNER": return { ...common, type, config: { title: "Відкрийте для себе більше", subtitle: "", image: null, button: null, align: "CENTER" } };
    case "IMAGE_WITH_TEXT": return { ...common, type, config: { title: "Наша історія", body: "", image: null, imageSide: "LEFT", button: null } };
    case "STORE_REVIEWS": return { ...common, type, config: { title: "Відгуки про магазин", limit: 3, showAll: true } };
    case "TEXT_BLOCK": return { ...common, type, config: { title: "Про нас", body: "", align: "LEFT" } };
  }
}
export function moveItem<T>(items: readonly T[], from: number, to: number): T[] {
  const next = [...items]; if (from < 0 || to < 0 || from >= next.length || to >= next.length) return next;
  const [item] = next.splice(from, 1); next.splice(to, 0, item!); return next;
}
export const positionSections = (sections: StoreSectionDraft[]) => sections.map((section, position) => ({ ...section, position }));
export function designDocument(design: StoreDesign) { return { expectedRevision: design.revision, configVersion: 1 as const, template: design.template, globalConfig: design.globalConfig, sections: positionSections(design.sections) }; }
export function designFingerprint(design: StoreDesign) { const { expectedRevision: _, ...content } = designDocument(design); return JSON.stringify(content); }
export function switchTemplate(design: StoreDesign, template: StoreDesign["template"]): StoreDesign { return { ...design, template }; }
export function isNewerDesignSnapshot(snapshot: StoreDesign, base: StoreDesign): boolean {
  return snapshot.id === base.id && snapshot.storeId === base.storeId && snapshot.status === "DRAFT" && snapshot.revision > base.revision;
}
export function canReplaceEditorDocument(phase: string, mediaBusy: boolean): boolean {
  return !mediaBusy && !["pending", "uncertain", "confirmed"].includes(phase);
}
export type SavedPreviewSnapshot = { document: StoreDesign; storefront: StorefrontPreview<CatalogCard> };
/** A read after hydration detects any save that raced the preview request. */
export function pairSavedPreview(expected: StoreDesign, current: StoreDesign, storefront: StorefrontPreview<CatalogCard>): SavedPreviewSnapshot {
  if (expected.id !== current.id || expected.storeId !== current.storeId || expected.revision !== current.revision || current.status !== "DRAFT"
    || designFingerprint(expected) !== designFingerprint(current) || storefront.design.id !== current.id || storefront.store.id !== current.storeId) {
    throw new Error("Чернетка змінилася під час завантаження перегляду. Оновіть серверну версію та повторіть перегляд.");
  }
  return { document: JSON.parse(JSON.stringify(current)) as StoreDesign, storefront };
}
export function previewForDocument(snapshot: SavedPreviewSnapshot | null, document: StoreDesign): SavedPreviewSnapshot | null {
  return snapshot && snapshot.document.id === document.id && snapshot.document.storeId === document.storeId && snapshot.document.revision === document.revision
    && designFingerprint(snapshot.document) === designFingerprint(document) ? snapshot : null;
}
export function mergeDesignEdits(local: StoreDesign, current: StoreDesign): StoreDesign {
  if (local.id !== current.id || local.storeId !== current.storeId || current.status !== "DRAFT") throw new Error("Можна поєднувати лише ту саму чернетку магазину.");
  return { ...local, revision: current.revision, status: current.status };
}
export function targetHref(target: StoreTarget | null, slug: string, collections: Pick<PublicCollection, "id" | "slug">[], resolvedCollections: ReadonlyMap<string, string> = new Map()): string | null {
  if (!target) return null;
  const root = `/store/${encodeURIComponent(slug)}`;
  if (target.type === "STORE_PAGE") return `${root}${({ HOME: "", CATALOG: "/catalog", ABOUT: "/about", REVIEWS: "/reviews" })[target.page]}`;
  if (target.type === "PRODUCT") return `/products/${encodeURIComponent(target.id)}`;
  const collection = collections.find(item => item.id === target.id);
  return collection ? `${root}/collections/${encodeURIComponent(collection.slug)}` : resolvedCollections.get(target.id) ?? null;
}
/** Recover ID→URL associations only from the exact document that produced hydration. */
export function savedCollectionLinks(saved: StorefrontPreview<CatalogCard> | null, document: StoreDesign | null): Map<string, string> {
  const links = new Map<string, string>();
  if (!saved || !document) return links;
  const add = (target: StoreTarget | null, href: string | null | undefined) => { if (target?.type === "COLLECTION" && href) links.set(target.id, href); };
  const menu = document.globalConfig.header.menu; const resolvedMenu = saved.design?.globalConfig.header.menu ?? [];
  menu.forEach((item, index) => {
    // With no omitted links, order identifies even duplicate labels. Otherwise only
    // a unique label can safely identify a surviving menu entry.
    const match = menu.length === resolvedMenu.length ? resolvedMenu[index] : menu.filter(entry => entry.label === item.label).length === 1 && resolvedMenu.filter(entry => entry.label === item.label).length === 1 ? resolvedMenu.find(entry => entry.label === item.label) : undefined;
    if (match?.label === item.label) add(item.target, match.href);
  });
  add(document.globalConfig.announcement.target, saved.design?.globalConfig.announcement.href);
  document.sections.forEach(section => {
    const hydrated = saved.sections.find(item => item.id === section.id && item.type === section.type);
    if (!hydrated) return;
    if ("button" in section.config && "button" in hydrated.config) add(section.config.button?.target ?? null, hydrated.config.button?.href);
    if (section.type === "FEATURED_PRODUCTS" && section.config.source.type === "COLLECTION") add({ type: "COLLECTION", id: section.config.source.collectionId }, hydrated.showAllHref);
  });
  return links;
}
/** Local preview uses actual saved catalog projections; unknown product data is never fabricated. */
export function localPreview(design: StoreDesign, store: Storefront<CatalogCard>["store"], saved: StorefrontPreview<CatalogCard> | null, collections: PublicCollection[], savedDesign: StoreDesign | null = null): Storefront<CatalogCard> {
  const resolvedCollections = savedCollectionLinks(saved, savedDesign);
  const resolveTarget = (target: StoreTarget | null) => targetHref(target, store.slug, collections, resolvedCollections);
  const image = (value: StoreImageInput | null) => value ? { url: `/api/v1/store-media/${value.mediaId}/private`, altText: value.altText } : null;
  const button = (value: StoreButtonInput | null) => { const destination = resolveTarget(value?.target ?? null); return value && destination ? { label: value.label, href: destination } : null; };
  const { logoMediaId, header, announcement, ...global } = design.globalConfig;
  const savedMenu = saved?.design?.globalConfig.header.menu;
  // A filtered menu can contain duplicate labels with no remaining ID association.
  // When its input is unchanged, preserve the authoritative resolved list itself.
  const menu = savedMenu && savedDesign && JSON.stringify(header.menu) === JSON.stringify(savedDesign.globalConfig.header.menu)
    ? savedMenu.map(item => ({ ...item }))
    : header.menu.flatMap(item => { const href = resolveTarget(item.target); return href ? [{ label: item.label, href }] : []; });
  const sections = design.sections.filter(section => section.isVisible).map(section => {
    const existing = saved?.sections.find(item => item.id === section.id && item.type === section.type);
    const savedSection = savedDesign?.sections.find(item => item.id === section.id);
    const base = { id: section.id, position: section.position, products: [] as CatalogCard[], collections: [] as PublicCollection[], reviews: { rating: null, reviewCount: 0, items: [] }, showAllHref: null };
    switch (section.type) {
      case "HERO": case "PROMO_BANNER": case "IMAGE_WITH_TEXT": return { ...base, type: section.type, config: { ...section.config, image: image(section.config.image), button: button(section.config.button) } } as HydratedStoreSection<CatalogCard>;
      case "COLLECTION_LIST": { const { collectionIds, ...config } = section.config; return { ...base, type: section.type, config, collections: collectionIds.flatMap(id => { const value = collections.find(item => item.id === id); return value ? [value] : []; }) } as HydratedStoreSection<CatalogCard>; }
      case "FEATURED_PRODUCTS": { const { source, ...config } = section.config; const products = source.type === "MANUAL" ? source.productIds.flatMap(id => { const card = saved?.sections.flatMap(item => item.products).find(item => item.id === id); return card ? [card] : []; }).slice(0, config.limit) : savedSection?.type === "FEATURED_PRODUCTS" && JSON.stringify(savedSection.config.source) === JSON.stringify(source) ? existing?.products.slice(0, config.limit) ?? [] : []; return { ...base, type: section.type, config, products, showAllHref: config.showAll ? source.type === "COLLECTION" ? resolveTarget({ type: "COLLECTION", id: source.collectionId }) : resolveTarget({ type: "STORE_PAGE", page: "CATALOG" }) : null } as HydratedStoreSection<CatalogCard>; }
      case "NEW_PRODUCTS": return { ...base, type: section.type, config: section.config, products: existing?.products.slice(0, section.config.limit) ?? [], showAllHref: section.config.showAll ? resolveTarget({ type: "STORE_PAGE", page: "CATALOG" }) : null } as HydratedStoreSection<CatalogCard>;
      case "STORE_REVIEWS": return { ...base, type: section.type, config: section.config, showAllHref: section.config.showAll ? resolveTarget({ type: "STORE_PAGE", page: "REVIEWS" }) : null } as HydratedStoreSection<CatalogCard>;
      case "TEXT_BLOCK": return { ...base, type: section.type, config: section.config } as HydratedStoreSection<CatalogCard>;
    }
  });
  return { store, design: { id: design.id, versionNumber: design.versionNumber, template: design.template, globalConfig: { ...global, logo: logoMediaId ? image({ mediaId: logoMediaId, altText: global.displayName }) : null, header: { showSearch: header.showSearch, menu }, announcement: { enabled: announcement.enabled, text: announcement.text, href: resolveTarget(announcement.target) } } }, sections };
}


