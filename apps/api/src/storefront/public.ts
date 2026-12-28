import type { EmptyStoreReviews, HydratedStoreSection, Storefront, StorefrontPreview, StoreImageInput, StoreTarget, StoreButtonInput, PublicCollection } from "@marketplace/shared";
import type { Store } from "../generated/prisma/client.js";
import type { CatalogCard, CatalogQuery, CatalogResult } from "../catalog/types.js";
import { collectionVisibilityInTx, listCatalogInTx, projectCatalogInTx, visibleProductIdsInTx } from "../catalog/service.js";
import { publicCollectionPageStatement } from "../catalog/query.js";
import { parseCatalogQuery, invalidCatalog } from "../catalog/validation.js";
import { ApiError } from "../errors.js";
import { missing, sellerStore, snapshot, type Tx } from "./access.js";
import { publicCollection } from "./collections.js";
import { loadDesign, readDocument, type DesignRow } from "./designs.js";
import { references } from "./validation.js";
import { readStoreReviewSummary, readStoreReviewsProjection } from "../reviews/aggregates.js";

const emptyReviews = (): EmptyStoreReviews => ({ rating: null, reviewCount: 0, items: [] });
function catalogQuery(storeId: string, collectionId: string | null = null): CatalogQuery {
  return { q: null, categoryId: null, storeId, collectionId, priceFromMinor: null, priceToMinor: null,
    inStock: false, sale: false, productRatingMin: null, storeRatingMin: null, sort: "newest", page: 1, attributes: [] };
}
export function scopedQuery(url: string): CatalogQuery {
  const query = parseCatalogQuery(url);
  // Even an empty supplied scope is rejected by the catalog parser. Never allow
  // caller scope fields to replace the slug route's server-resolved identity.
  if (query.storeId || query.collectionId) invalidCatalog("Магазин і добірку визначає адреса сторінки.");
  return query;
}
export async function activeStore(tx: Tx, slug: string) {
  const store = await tx.store.findFirst({ where: { slug, status: "ACTIVE", owner: { status: "ACTIVE" } } });
  if (!store) throw missing();
  return store;
}
async function hydrate(tx: Tx, store: Store, row: DesignRow, privatePreview: boolean): Promise<StorefrontPreview<CatalogCard>> {
  const document = readDocument(row), refs = references(document);
  const reviewLimit = Math.max(0, ...document.sections.flatMap(section =>
    section.isVisible && section.type === "STORE_REVIEWS" ? [section.config.limit] : []));
  // Repeated sections share one bounded projection within this same snapshot.
  const reviews = reviewLimit ? await readStoreReviewsProjection(tx, store.id, reviewLimit) : null;
  const summary = reviews ? { averageOverallRating: reviews.rating, reviewCount: reviews.reviewCount }
    : await readStoreReviewSummary(tx, store.id);
  const collectionRows = refs.collections.length ? await tx.collection.findMany({ where: { id: { in: refs.collections }, storeId: store.id }, include: { imageMedia: true } }) : [];
  const metadata = await collectionVisibilityInTx(tx, store.id, refs.collections);
  const collections = new Map(collectionRows.filter(item => item.status === "ACTIVE" && (metadata.get(item.id)?.visibleProductCount ?? 0) > 0)
    .map(item => [item.id, publicCollection(item, metadata, privatePreview)]));
  const visibleProducts = await visibleProductIdsInTx(tx, store.id, refs.products);
  const assets = refs.media.size ? await tx.storefrontMedia.findMany({ where: { id: { in: [...refs.media.keys()] }, storeId: store.id, deletedAt: null }, select: { id: true } }) : [];
  const publicAssets = new Set(row.media.filter(item => item.isPublic).map(item => item.mediaId));
  const media = new Set(assets.filter(item => privatePreview || publicAssets.has(item.id)).map(item => item.id));
  const basePath = `/store/${store.slug}`;
  const href = (target: StoreTarget | null): string | null => {
    if (!target) return null;
    if (target.type === "PRODUCT") return visibleProducts.has(target.id) ? `/products/${target.id}` : null;
    if (target.type === "COLLECTION") { const collection = collections.get(target.id); return collection ? `${basePath}/collections/${collection.slug}` : null; }
    return target.page === "HOME" ? basePath : `${basePath}/${target.page.toLowerCase()}`;
  };
  const image = (value: StoreImageInput | null) => value && media.has(value.mediaId)
    ? { url: `/api/v1/store-media/${value.mediaId}${privatePreview ? "/private" : ""}`, altText: value.altText } : null;
  const button = (value: StoreButtonInput | null) => { const link = value ? href(value.target) : null; return value && link ? { label: value.label, href: link } : null; };
  // Each source is projected once at its maximum supported size. A repeated
  // section with a different visual limit only slices the shared resolved cards.
  const sources = new Map<string, Promise<CatalogCard[]>>();
  const products = (collectionId: string | null = null, ids?: string[]) => {
    const key = ids ? `manual:${ids.join(",")}` : collectionId ? `collection:${collectionId}` : "newest";
    let result = sources.get(key);
    if (!result) {
      result = projectCatalogInTx(tx, catalogQuery(store.id, collectionId), { limit: 24, ...(ids ? { productIds: ids, order: "MANUAL" as const } : {}) });
      sources.set(key, result);
    }
    return result;
  };
  const sections: HydratedStoreSection<CatalogCard>[] = [];
  for (const section of document.sections) {
    if (!section.isVisible) continue;
    const base = { id: section.id, position: section.position, products: [] as CatalogCard[], collections: [] as PublicCollection[], reviews: emptyReviews(), showAllHref: null as string | null };
    switch (section.type) {
      case "HERO": sections.push({ ...base, type: section.type, config: { ...section.config, image: image(section.config.image), button: button(section.config.button) } }); break;
      case "PROMO_BANNER": sections.push({ ...base, type: section.type, config: { ...section.config, image: image(section.config.image), button: button(section.config.button) } }); break;
      case "IMAGE_WITH_TEXT": sections.push({ ...base, type: section.type, config: { ...section.config, image: image(section.config.image), button: button(section.config.button) } }); break;
      case "TEXT_BLOCK": sections.push({ ...base, type: section.type, config: section.config }); break;
      case "STORE_REVIEWS": sections.push({ ...base, type: section.type, config: section.config,
        reviews: reviews ? { ...reviews, items: reviews.items.slice(0, section.config.limit) } : emptyReviews(),
        showAllHref: section.config.showAll ? `${basePath}/reviews` : null }); break;
      case "COLLECTION_LIST": {
        const items = section.config.collectionIds.flatMap(id => collections.has(id) ? [collections.get(id)!] : []);
        if (items.length) sections.push({ ...base, type: section.type, config: { title: section.config.title, itemsPerRow: section.config.itemsPerRow }, collections: items });
        break;
      }
      case "FEATURED_PRODUCTS": {
        const { source, ...safe } = section.config;
        if (source.type === "COLLECTION" && !collections.has(source.collectionId)) break;
        const items = (source.type === "MANUAL" ? await products(null, source.productIds) : await products(source.collectionId)).slice(0, section.config.limit);
        if (items.length) sections.push({ ...base, type: section.type, config: safe, products: items,
          showAllHref: section.config.showAll ? source.type === "COLLECTION" ? `${basePath}/collections/${collections.get(source.collectionId)!.slug}` : `${basePath}/catalog` : null });
        break;
      }
      case "NEW_PRODUCTS": {
        const items = (await products()).slice(0, section.config.limit);
        if (items.length) sections.push({ ...base, type: section.type, config: section.config, products: items, showAllHref: section.config.showAll ? `${basePath}/catalog` : null });
        break;
      }
    }
  }
  const { logoMediaId, header, announcement, ...global } = document.globalConfig;
  const menu = header.menu.flatMap(item => { const link = href(item.target); return link ? [{ label: item.label, href: link }] : []; });
  return {
    store: { id: store.id, name: store.name, slug: store.slug, shortDescription: store.shortDescription,
      rating: summary.averageOverallRating, reviewCount: summary.reviewCount },
    design: { id: row.id, versionNumber: row.versionNumber, template: document.template, globalConfig: { ...global,
      logo: logoMediaId ? image({ mediaId: logoMediaId, altText: document.globalConfig.displayName }) : null,
      header: { showSearch: header.showSearch, menu }, announcement: { enabled: announcement.enabled, text: announcement.text, href: announcement.enabled ? href(announcement.target) : null } } },
    sections, warnings: [
      ...refs.products.filter(id => !visibleProducts.has(id)).map(id => `Товар ${id} недоступний у публічному каталозі.`),
      ...refs.collections.filter(id => !collections.has(id)).map(id => `Добірка ${id} неактивна або не має доступних товарів.`),
      ...[...refs.media.keys()].filter(id => !media.has(id)).map(id => `Зображення ${id} недоступне.`),
    ],
  };
}
export function publicStorefront(slug: string): Promise<Storefront<CatalogCard>> {
  return snapshot(async tx => {
    const store = await activeStore(tx, slug);
    if (!store.activePublishedDesignId) throw new ApiError(404, "STOREFRONT_UNAVAILABLE", "Вітрину магазину ще не опубліковано.");
    const row = await loadDesign(tx, store.id, store.activePublishedDesignId);
    if (row.status !== "PUBLISHED") throw new ApiError(404, "STOREFRONT_UNAVAILABLE", "Вітрина недоступна.");
    const { warnings: _, ...result } = await hydrate(tx, store, row, false);
    return result;
  });
}
export function previewDesign(actorId: string, id: string): Promise<StorefrontPreview<CatalogCard>> {
  return snapshot(async tx => {
    const store = await sellerStore(tx, actorId), row = await loadDesign(tx, store.id, id);
    if (row.status !== "DRAFT") throw new ApiError(409, "STATUS_CONFLICT", "Попередній перегляд доступний лише для чернетки.");
    return hydrate(tx, store, row, true);
  });
}
export function storeCatalog(slug: string, query: CatalogQuery): Promise<CatalogResult> {
  return snapshot(async tx => { const store = await activeStore(tx, slug); return listCatalogInTx(tx, { ...query, storeId: store.id, collectionId: null }); });
}
export function publicCollections(slug: string, input: { page: number; pageSize: number }) {
  return snapshot(async tx => {
    const store = await activeStore(tx, slug);
    const [scope] = await tx.$queryRaw<{ ids: string[]; total: bigint }[]>(publicCollectionPageStatement(store.id, input.page, input.pageSize));
    const ids = scope?.ids ?? [], total = Number(scope?.total ?? 0);
    const rows = ids.length ? await tx.collection.findMany({ where: { storeId: store.id, id: { in: ids }, status: "ACTIVE" }, include: { imageMedia: true } }) : [];
    const metadata = await collectionVisibilityInTx(tx, store.id, ids), byId = new Map(rows.map(row => [row.id, row]));
    return { items: ids.flatMap(id => byId.has(id) ? [publicCollection(byId.get(id)!, metadata)] : []),
      pagination: { ...input, total, totalPages: Math.ceil(total / input.pageSize) } };
  });
}
export function publicCollectionDetail(slug: string, collectionSlug: string, query: CatalogQuery) {
  return snapshot(async tx => {
    const store = await activeStore(tx, slug);
    const row = await tx.collection.findFirst({ where: { storeId: store.id, slug: collectionSlug, status: "ACTIVE" }, include: { imageMedia: true } });
    if (!row) throw missing();
    const metadata = await collectionVisibilityInTx(tx, store.id, [row.id]);
    if (!(metadata.get(row.id)?.visibleProductCount ?? 0)) throw missing();
    const catalog = await listCatalogInTx(tx, { ...query, storeId: store.id, collectionId: row.id });
    return { collection: publicCollection(row, metadata), catalog };
  });
}
