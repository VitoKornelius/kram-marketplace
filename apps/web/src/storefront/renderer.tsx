import { useEffect, useState, type CSSProperties, type ReactNode } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import type { HydratedStoreSection, PublicStoreGlobalConfig, Storefront } from "@marketplace/shared";
import { ProductCatalogCard } from "../catalog/pages";
import type { CatalogCard } from "../catalog/types";
import { StoreMedia } from "./media";
import { PublicReviewCard, RatingLabel } from "../reviews/common";
import "./storefront.css";
const fonts = { SYSTEM: 'system-ui, -apple-system, "Segoe UI", sans-serif', SERIF: 'Georgia, "Times New Roman", serif', MONO: 'ui-monospace, "Cascadia Code", monospace' };
function ink(color: string) { const parts = color.slice(1).match(/../g)?.map(item => parseInt(item, 16) / 255) ?? [0, 0, 0]; const luminance = parts.map(value => value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4).reduce((sum, value, index) => sum + value * [.2126, .7152, .0722][index]!, 0); return luminance > .179 ? "#000000" : "#ffffff"; }
export function StoreShell({ storefront, children, preview = false }: { storefront: Storefront<CatalogCard>; children: ReactNode; preview?: boolean }) {
  const config = storefront.design.globalConfig; const location = useLocation(); const navigate = useNavigate();
  const [q, setQ] = useState(() => preview ? "" : new URLSearchParams(location.search).get("q") ?? "");
  useEffect(() => { setQ(preview ? "" : new URLSearchParams(location.search).get("q") ?? ""); }, [location.pathname, location.search, preview]);
  const style = { "--sf-primary": config.primaryColor, "--sf-secondary": config.secondaryColor, "--sf-on-primary": ink(config.primaryColor), "--sf-on-secondary": ink(config.secondaryColor), "--sf-radius": config.buttonStyle === "ROUNDED" ? "999px" : "3px", fontFamily: fonts[config.font] } as CSSProperties;
  return <div className={`sf-store sf-${storefront.design.template.toLowerCase()}${preview ? " sf-preview" : ""}`} style={style}>
    {config.announcement.enabled && <div className="sf-announcement">{config.announcement.href ? <Link to={config.announcement.href}>{config.announcement.text}</Link> : <span>{config.announcement.text}</span>}</div>}
    <header className="sf-store-header"><div className="sf-store-brand"><Link to={`/store/${encodeURIComponent(storefront.store.slug)}`} aria-label={`${config.displayName} — головна`}>{config.logo && <StoreMedia image={config.logo} className="sf-logo" />}<span>{config.displayName}</span></Link><p>{config.shortDescription}</p><Link to={`/store/${encodeURIComponent(storefront.store.slug)}/reviews`}><RatingLabel rating={storefront.store.rating} count={storefront.store.reviewCount} /></Link></div><nav aria-label="Навігація магазину">{config.header.menu.map((item, index) => <Link key={`${item.href}-${index}`} to={item.href}>{item.label}</Link>)}</nav>{config.header.showSearch && <form className="sf-store-search" role="search" aria-label="Пошук у цьому магазині" onSubmit={event => { event.preventDefault(); navigate(`/store/${encodeURIComponent(storefront.store.slug)}/catalog${q.trim() ? `?${new URLSearchParams({ q: q.trim() })}` : ""}`); }}><label><span className="catalog-sr-only">Пошук у магазині {config.displayName}</span><input type="search" placeholder="Пошук у цьому магазині" maxLength={200} value={q} onChange={event => setQ(event.target.value)} /></label><button type="submit" className="sf-button">Знайти</button></form>}</header>
    <div className="sf-store-content">{children}</div><footer className="sf-store-footer"><p>{config.footer.text || config.displayName}</p><Link to={`/store/${encodeURIComponent(storefront.store.slug)}/catalog`}>Каталог магазину</Link></footer>
  </div>;
}
function SectionBody({ section, local }: { section: HydratedStoreSection<CatalogCard>; local: boolean }) {
  switch (section.type) {
    case "HERO": case "PROMO_BANNER": { const config = section.config; return <div className={`sf-banner sf-align-${config.align.toLowerCase()} ${section.type === "HERO" ? `sf-hero sf-size-${section.config.size.toLowerCase()}${section.config.overlay ? " sf-overlay" : ""}` : "sf-promo"}`}><StoreMedia image={config.image} className="sf-banner-image" /><div className="sf-banner-copy">{config.title && <h2>{config.title}</h2>}{config.subtitle && <p>{config.subtitle}</p>}{config.button && <Link className="sf-button" to={config.button.href}>{config.button.label}</Link>}</div></div>; }
    case "COLLECTION_LIST": return null;
    case "FEATURED_PRODUCTS": case "NEW_PRODUCTS": return <><div className="sf-section-title"><h2>{section.config.title}</h2>{section.showAllHref && <Link to={section.showAllHref}>Дивитися всі →</Link>}</div>{section.products.length ? <div className="sf-products-grid" data-columns={section.config.itemsPerRow} style={{ "--sf-columns": section.config.itemsPerRow } as CSSProperties}>{section.products.map(item => <ProductCatalogCard key={item.id} item={item} />)}</div> : local ? <p className="sf-preview-note">Після збереження тут з’являться актуальні доступні товари з обраного джерела.</p> : null}</>;
    case "IMAGE_WITH_TEXT": return <div className={`sf-image-text sf-image-${section.config.imageSide.toLowerCase()}`}><StoreMedia image={section.config.image} /><div><h2>{section.config.title}</h2><p className="sf-plain-text">{section.config.body}</p>{section.config.button && <Link className="sf-button" to={section.config.button.href}>{section.config.button.label}</Link>}</div></div>;
    case "TEXT_BLOCK": return <div className={`sf-text sf-align-${section.config.align.toLowerCase()}`}><h2>{section.config.title}</h2><p className="sf-plain-text">{section.config.body}</p></div>;
    case "STORE_REVIEWS": return <><div className="sf-section-title"><h2>{section.config.title}</h2>{section.showAllHref && <Link to={section.showAllHref}>Усі відгуки →</Link>}</div><p><RatingLabel rating={section.reviews.rating} count={section.reviews.reviewCount} /></p>{section.reviews.items.length ? <div className="review-list">{section.reviews.items.slice(0, section.config.limit).map(review => <PublicReviewCard key={review.id} review={review} />)}</div> : <div className="sf-empty-reviews"><span aria-hidden="true">✦</span><h3>У цього магазину ще немає відгуків</h3><p>Коли покупці поділяться враженнями, вони з’являться тут. Рейтинг ще не сформовано.</p></div>}</>;
  }
}
export function StoreSections({ storefront, local = false }: { storefront: Storefront<CatalogCard>; local?: boolean }) {
  return <div className="sf-sections">{storefront.sections.map(section => <section className={`sf-section sf-section-${section.type.toLowerCase()}`} key={section.id}>
    {section.type === "COLLECTION_LIST" ? <><h2>{section.config.title}</h2>{section.collections.length ? <div className="sf-collections-grid" style={{ "--sf-columns": section.config.itemsPerRow } as CSSProperties}>{section.collections.map(item => <Link key={item.id} className="sf-collection-card" to={`/store/${encodeURIComponent(storefront.store.slug)}/collections/${encodeURIComponent(item.slug)}`}><StoreMedia image={item.image} /><h3>{item.name}</h3><p>{item.visibleProductCount} товарів</p></Link>)}</div> : local && <p className="sf-preview-note">Після збереження тут відобразяться вибрані активні колекції з доступними товарами.</p>}</> : <SectionBody section={section} local={local} />}
  </section>)}</div>;
}
export function fallbackConfig(name: string, slug: string): PublicStoreGlobalConfig {
  const root = `/store/${encodeURIComponent(slug)}`;
  return { displayName: name, shortDescription: "", logo: null, primaryColor: "#245443", secondaryColor: "#f0f4ef", font: "SYSTEM", buttonStyle: "ROUNDED", header: { showSearch: true, menu: [{ label: "Головна", href: root }, { label: "Каталог", href: `${root}/catalog` }] }, announcement: { enabled: false, text: "", href: null }, footer: { text: name } };
}


