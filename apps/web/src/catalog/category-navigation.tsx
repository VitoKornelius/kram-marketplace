import { Link } from "react-router-dom";
import { ArrowRight, Check, Folder, Grid2X2, Laptop, ShoppingBag, Dumbbell, PawPrint, Sprout, House, Palette, Mouse } from "lucide-react";
import type { PublicCategoryNode } from "../category-client";
import type { CatalogResult } from "./types";

const icons = { electronics: Laptop, bags: ShoppingBag, sport: Dumbbell, pets: PawPrint, plants: Sprout, home: House, art: Palette, accessories: Mouse };

export function CategoryNavigation({ tree, context, selectedId, href, allStoresHref }: {
  tree: PublicCategoryNode[]; context: CatalogResult["context"]; selectedId: string | null;
  href: (path: string | null) => string; allStoresHref: string;
}) {
  const counts = new Map((context.categoryNavigation ?? []).map(item => [item.id, item.count]));
  const available = (nodes: PublicCategoryNode[]) => nodes.filter(node => (counts.get(node.id) ?? 0) > 0);
  const roots = available(tree);
  const trail: PublicCategoryNode[] = [];
  const find = (nodes: PublicCategoryNode[], parents: PublicCategoryNode[]): boolean => nodes.some(node => {
    if (node.id === selectedId) { trail.push(...parents, node); return true; }
    return find(node.children, [...parents, node]);
  });
  find(tree, []);
  const branches = trail.length ? trail : context.store ? roots : [];
  const total = roots.reduce((sum, node) => sum + (counts.get(node.id) ?? 0), 0);
  return <section className="category-browser" aria-label={context.store ? "Категорії цього магазину" : "Категорії маркетплейсу"}>
    <div className="category-browser-heading"><div><h2>{context.store ? "Категорії цього магазину" : "Знайдіть своє"}</h2><p>{context.store ? "Тільки товари цього продавця. Шукаєте щось інше? Перегляньте весь маркетплейс." : "Оберіть напрям, а потім уточніть категорію та характеристики."}</p></div>
      {context.store && <Link className="button button-secondary category-marketplace-link" to={allStoresHref}>Шукати в усіх магазинах<ArrowRight size={17} aria-hidden="true" /></Link>}
    </div>
    <nav className="category-tile-grid" aria-label="Основні категорії">
      <Link className="category-tile category-tile-all" to={href(null)} aria-current={!selectedId ? "page" : undefined}><span className="category-tile-icon"><Grid2X2 size={22} aria-hidden="true" /></span><span><strong>{context.store ? "Усі товари магазину" : "Усі товари"}</strong><small>{total} товарів</small></span>{!selectedId && <Check className="category-check" size={16} aria-hidden="true" />}</Link>
      {roots.map(node => { const Icon = icons[node.slug as keyof typeof icons] ?? Folder; const active = trail.some(ancestor => ancestor.id === node.id);
        return <Link key={node.id} className={`category-tile${active ? " category-branch-active" : ""}`} to={href(node.path)} aria-current={node.id === selectedId ? "page" : undefined}><span className="category-tile-icon"><Icon size={23} aria-hidden="true" /></span><span><strong>{node.name}</strong><small>{counts.get(node.id)} товарів{available(node.children).length ? " · підкатегорії" : ""}</small></span>{active && <Check className="category-check" size={16} aria-hidden="true" />}</Link>;
      })}
    </nav>
    {branches.filter(node => available(node.children).length).map(parent => <nav key={parent.id} className="category-subnav" aria-label={`Підкатегорії: ${parent.name}`}><span>{parent.name}<ArrowRight size={14} aria-hidden="true" /></span>{available(parent.children).map(child => <Link key={child.id} to={href(child.path)} aria-current={child.id === selectedId ? "page" : undefined}>{child.name}<small>{counts.get(child.id)}</small></Link>)}</nav>)}
    {selectedId && <div className="category-selection"><span>Обрано: <strong>{trail.at(-1)?.name ?? context.category?.name}</strong></span><Link to={href(null)}>Скинути категорію</Link></div>}
  </section>;
}
