import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { ArrowRight, Search } from "lucide-react";
import type { PublicStoreDirectoryDTO } from "@marketplace/shared";
import { flattenCategories } from "../category-client";
import { getCatalog, getCatalogTree, getStoreSuggestions } from "./client";
import { formatMoney } from "../products/money";
import { catalogHref, parseCatalogState } from "./state";
import "./catalog.css";
import "./enhancements.css";

type Suggestion = { key: string; title: string; note: string; href: string; image?: string };
export function CatalogSearch() {
  const location = useLocation(); const navigate = useNavigate(); const id = useId();
  const [value, setValue] = useState(""); const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState(false); const [active, setActive] = useState(-1);
  const [result, setResult] = useState<{ q: string; items: Suggestion[]; failed: boolean } | null>(null);
  const input = useRef<HTMLInputElement>(null); const q = value.trim().replace(/\s+/g, " ").toLowerCase();
  useEffect(() => { setValue(new URLSearchParams(location.search).get("q") || ""); setError(null); setOpen(false); setActive(-1); }, [location.search, location.pathname]);
  useEffect(() => {
    if (!open || q.length < 2) return;
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      const results = await Promise.allSettled([getCatalog(parseCatalogState(new URLSearchParams({ q }).toString()), controller.signal), getCatalogTree(controller.signal), getStoreSuggestions(q, controller.signal)]);
      if (controller.signal.aborted) return;
      const [products, tree, stores] = results; const items: Suggestion[] = [];
      if (products.status === "fulfilled") items.push(...products.value.items.slice(0, 4).map(p => ({ key: p.id, title: p.name, note: `Товар · ${p.price.minMinor ? formatMoney(p.price.minMinor) : "Ціна недоступна"} · ${p.store.name}`, href: `/products/${p.id}`, image: p.image?.url })));
      if (tree.status === "fulfilled") items.push(...flattenCategories(tree.value.items).filter(({ node }) => node.name.toLowerCase().includes(q)).slice(0, 3).map(({ node }) => ({ key: node.id, title: node.name, note: "Категорія · усі магазини", href: `/catalog/${node.path.split("/").map(encodeURIComponent).join("/")}` })));
      if (stores.status === "fulfilled") items.push(...(stores.value as PublicStoreDirectoryDTO).items.slice(0, 3).map(s => ({ key: s.id, title: s.name, note: "Магазин", href: s.href, image: s.logo?.url })));
      setResult({ q, items, failed: results.some(r => r.status === "rejected") }); setActive(-1);
    }, 280);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [q, open]);
  const items = result?.q === q ? result.items : [];
  const visible = open && q.length >= 2;
  const go = (href: string) => { setOpen(false); setActive(-1); navigate(href); };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (visible && active >= 0 && items[active]) { go(items[active].href); return; }
    try { const query = parseCatalogState(new URLSearchParams({ q: value }).toString()); go(catalogHref(query.q ? "/search" : "/catalog", query)); setError(null); }
    catch (failure) { setError(failure instanceof Error ? failure.message : "Перевірте пошуковий запит."); }
  };
  return <form className="catalog-search" role="search" aria-label="Пошук товарів" onSubmit={submit} onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false); }}>
    <label className="catalog-sr-only" htmlFor={id}>Назва товару, бренд або магазин</label>
    <div className="catalog-search-field"><Search size={18} aria-hidden="true" /><input ref={input} id={id} name="q" type="search" role="combobox" aria-autocomplete="list" aria-expanded={visible} aria-controls={visible ? `${id}-suggestions` : undefined} aria-activedescendant={visible && active >= 0 ? `${id}-option-${active}` : undefined} autoComplete="off" placeholder="Товар, категорія чи магазин…" value={value} maxLength={200} onFocus={() => setOpen(true)} onChange={event => { setValue(event.target.value); setOpen(true); setActive(-1); }} onKeyDown={event => {
      if (event.key === "Escape") { setOpen(false); setActive(-1); }
      if (event.key === "ArrowDown" || event.key === "ArrowUp") { event.preventDefault(); setOpen(true); if (items.length) setActive(index => event.key === "ArrowDown" ? (index + 1) % items.length : (index <= 0 ? items.length - 1 : index - 1)); }
    }} aria-invalid={!!error} aria-describedby={error ? `${id}-error` : undefined} /><button type="submit" aria-label="Знайти товари"><ArrowRight size={18} aria-hidden="true" /></button></div>
    {visible && <div className="search-suggestions"><p className="search-suggestions-caption">Пошук у всіх магазинах</p><div role="listbox" id={`${id}-suggestions`} aria-label="Пошукові підказки">{items.map((item, index) => <div role="option" id={`${id}-option-${index}`} key={item.key} aria-selected={index === active} className="search-suggestion" onMouseDown={event => event.preventDefault()} onClick={() => go(item.href)}>{item.image ? <img src={item.image} alt="" onError={event => { event.currentTarget.style.visibility = "hidden"; }} /> : <span className="search-suggestion-icon"><Search size={18} /></span>}<span><strong>{item.title}</strong><small>{item.note}</small></span><ArrowRight size={15} aria-hidden="true" /></div>)}</div>
      <p className="search-suggestions-status" role="status">{result?.q !== q ? "Шукаємо підказки…" : result.failed ? "Частина підказок недоступна. Можна виконати звичайний пошук." : !items.length ? "Збігів немає. Спробуйте коротшу назву або інше слово." : "↑ ↓ — обрати · Enter — відкрити · Esc — закрити"}</p>
      <button className="search-all" type="button" onClick={() => go(catalogHref("/search", parseCatalogState(new URLSearchParams({ q }).toString())))}>Усі результати за запитом «{value.trim()}» →</button>
    </div>}
    {error && <span className="field-error" id={`${id}-error`} role="alert">{error}</span>}
  </form>;
}
