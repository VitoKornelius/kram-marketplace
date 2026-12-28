import { ChatStartButton } from "../chat";
import { usePublicView } from "../analytics-events";
import { useEffect, useState } from "react";
import { Link, useLocation, useParams } from "react-router-dom";
import type { Storefront, StoreReviewPage } from "@marketplace/shared";
import { ApiError, errorMessage } from "../auth";
import { Notice } from "../components";
import { CatalogPage } from "../catalog/pages";
import type { CatalogCard } from "../catalog/types";
import { getStorefrontSource, type StorefrontSource } from "./client";
import { fallbackConfig, StoreSections, StoreShell } from "./renderer";
import { StoreReviewsPage } from "../reviews/public";
import { ReportButton } from "../reports/button";
import { usePlatformInfo } from "../platform-info";
export function PublicStorePage() {
  const location = useLocation();
  if (location.pathname.split("/").filter(Boolean)[2] === "reviews") return <StoreReviewsPage />;
  return <StorefrontPage />;
}
export function catalogFallbackStorefront(reviewPage: StoreReviewPage): Storefront<CatalogCard> {
  return { store: { ...reviewPage.store, shortDescription: null, rating: reviewPage.summary.averageOverallRating, reviewCount: reviewPage.summary.reviewCount },
    design: { id: "", versionNumber: 0, template: "CLASSIC", globalConfig: fallbackConfig(reviewPage.store.name, reviewPage.store.slug) }, sections: [] };
}
function StorefrontPage() {
  const { slug = "", collectionSlug } = useParams(); const location = useLocation(); const { marketplaceName } = usePlatformInfo();
  const routePage = location.pathname.split("/").filter(Boolean)[2];
  const page = collectionSlug || routePage === "catalog" ? "catalog" : routePage === "about" ? "about" : "home";
  const [result, setResult] = useState<{ key: string; source: StorefrontSource | null; error?: unknown } | null>(null); const [reload, setReload] = useState(0);
  const key = `${slug}:${page}:${reload}`;
  useEffect(() => {
    let active = true;
    void getStorefrontSource(slug, page === "catalog").then(source => { if (active) setResult({ key, source }); }).catch(error => { if (active) setResult({ key, source: null, error }); });
    return () => { active = false; };
  }, [slug, page, key]);
  const current = result?.key === key ? result : null;
  const storefront = current?.source ? current.source.data ?? catalogFallbackStorefront(current.source.reviewPage!) : null;
  usePublicView(storefront && !current?.error && page !== "catalog" ? { eventType: "STORE_VIEW", storeId: storefront.store.id } : null);
  useEffect(() => { if (storefront) document.title = `${storefront.design.globalConfig.displayName} — ${marketplaceName}`; }, [storefront, marketplaceName]);
  if (!current) return <main className="sf-admin"><p role="status">Завантажуємо магазин…</p></main>;
  if (!storefront) return <main className="sf-admin"><p className="kicker">МАГАЗИН</p><h1>Вітрина недоступна</h1><Notice kind="warning">{current.error instanceof ApiError && current.error.status === 404 ? "Магазин не має опублікованої вітрини або більше недоступний." : errorMessage(current.error)}</Notice><div className="sf-toolbar"><button className="button button-secondary" onClick={() => setReload(value => value + 1)}>Повторити</button><Link className="button button-primary" to={`/store/${encodeURIComponent(slug)}/catalog`}>Каталог цього магазину</Link></div></main>;
  const ownerId = "ownerId" in storefront.store && typeof storefront.store.ownerId === "string" ? storefront.store.ownerId : undefined;
  return <StoreShell storefront={storefront}><div className="store-report-control"><ChatStartButton storeId={storefront.store.id} /><ReportButton targetType="STORE" targetId={storefront.store.id} {...(ownerId ? { authorId: ownerId } : {})} /></div>{page === "catalog" ? <CatalogPage routeScope={{ storeSlug: slug, ...(collectionSlug ? { collectionSlug } : {}) }} /> : <main>{page === "home" ? <><h1 className="catalog-sr-only">{storefront.design.globalConfig.displayName}</h1><StoreSections storefront={storefront} /></> : <section className="sf-section"><h1>Про {storefront.design.globalConfig.displayName}</h1><p className="sf-plain-text">{storefront.design.globalConfig.shortDescription || storefront.store.shortDescription || "Магазин ще не додав опис."}</p><StoreSections storefront={{ ...storefront, sections: storefront.sections.filter(section => section.type === "TEXT_BLOCK" || section.type === "IMAGE_WITH_TEXT") }} /></section>}</main>}</StoreShell>;
}
