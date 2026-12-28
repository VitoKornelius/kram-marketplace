import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { errorMessage, useAuth } from "../auth";
import { Notice } from "../components";
import { getProduct, getProductOperation, type ProductRequest } from "./client";
import { formatMoney, parseMoney } from "./money";
import type { ProductList } from "./types";

type Item = ProductList["items"][number];
type Plan = { id: string; name: string; request: ProductRequest; summary: string };
export function ProductBulk({ items, disabled, reload, clear }: { items: Item[]; disabled: boolean; reload: () => Promise<unknown>; clear: () => void }) {
  const auth = useAuth(); const [mode, setMode] = useState("discount"); const [value, setValue] = useState(""); const [plan, setPlan] = useState<Plan[] | null>(null);
  const [error, setError] = useState(""); const [busy, setBusy] = useState(false); const [results, setResults] = useState<{ id: string; name: string; text: string }[]>([]);
  const actor = useRef(auth.user); actor.current = auth.user; const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => { setPlan(null); }, [items.map(i => `${i.id}:${i.version}`).join(",")]);
  const prepare = () => { setError(""); setResults([]); try {
    if (!items.length) throw new Error("Оберіть товари у таблиці.");
    const amount = mode === "price" ? parseMoney(value) : null;
    if (mode === "discount" && (!/^\d{1,2}$/.test(value) || Number(value) < 1 || Number(value) > 90)) throw new Error("Знижка має бути цілим числом від 1 до 90%.");
    setPlan(items.map(p => {
      if (mode !== "archive" && p.hasVariants) throw new Error(`«${p.name}» має варіанти. Змініть їхні ціни окремо або зніміть вибір цього товару.`);
      if (mode === "archive" && !["ACTIVE", "DRAFT"].includes(p.publicationStatus)) throw new Error(`«${p.name}» не можна архівувати в поточному стані.`);
      const sale = mode === "discount" ? (BigInt(p.priceMinor) * (100n - BigInt(value)) / 100n).toString() : null;
      if (sale !== null && BigInt(sale) >= BigInt(p.priceMinor)) throw new Error(`«${p.name}»: ціна не дозволяє застосувати знижку.`);
      return { id: p.id, name: p.name, summary: mode === "archive" ? "Перемістити в архів" : mode === "price" ? `${formatMoney(p.effectivePriceMinor)} → ${formatMoney(amount!)}; прибрати попередню знижку` : `${formatMoney(p.effectivePriceMinor)} → ${formatMoney(sale!)} (−${value}% від звичайної ціни)`, request: mode === "archive" ? { path: `/seller/products/${p.id}/archive`, method: "POST", body: { expectedVersion: p.version }, label: "Архівування товару" } : { path: `/seller/products/${p.id}`, method: "PATCH", body: { expectedVersion: p.version, ...(mode === "price" ? { priceMinor: amount, salePriceMinor: null } : { salePriceMinor: sale }) }, label: "Масове оновлення ціни" } };
    }));
  } catch (failure) { setError(failure instanceof Error ? failure.message : errorMessage(failure)); } };
  const apply = async () => {
    if (busy || disabled || !plan || !auth.user) return;
    const owner = auth.user.id; const commands = plan; setBusy(true); setResults([]); setError("");
    for (const entry of commands) {
      if (!mounted.current || actor.current?.id !== owner || actor.current.status !== "ACTIVE") break;
      const operation = getProductOperation(`${owner}:${entry.id}`);
      try {
        await operation.run(entry.request); await getProduct(entry.id); operation.reconcile();
        if (mounted.current && actor.current?.id === owner) setResults(r => [...r, { id: entry.id, name: entry.name, text: "Збережено" }]);
      } catch (failure) {
        if (mounted.current && actor.current?.id === owner) setResults(r => [...r, { id: entry.id, name: entry.name, text: `${errorMessage(failure)} Подальші дії зупинено. Відкрийте товар, щоб перевірити результат або повторити збережений запит.` }]);
        break;
      }
    }
    if (mounted.current && actor.current?.id === owner) { setBusy(false); setPlan(null); clear(); await reload().catch(() => setError("Оновіть список, щоб побачити актуальні дані.")); }
  };
  return <section className="seller-bulk" aria-label="Масові дії"><strong>Обрано товарів: {items.length}</strong><div className="seller-bulk-controls"><label>Дія<select aria-label="Дія" disabled={busy || disabled} value={mode} onChange={e => { setMode(e.target.value); setPlan(null); }}><option value="discount">Знижка, %</option><option value="price">Однакова ціна, грн</option><option value="archive">Перемістити в архів</option></select></label>{mode !== "archive" && <label>{mode === "price" ? "Нова ціна, грн" : "Знижка, %"}<input value={value} inputMode="decimal" disabled={busy || disabled} onChange={e => { setValue(e.target.value); setPlan(null); }} /></label>}<button className="button button-secondary" disabled={busy || disabled || !items.length} onClick={prepare}>Переглянути зміни</button></div>{error && <Notice kind="error">{error}</Notice>}{plan && <div><h3>Підтвердіть зміни</h3><ul>{plan.map(p => <li key={p.id}><strong>{p.name}</strong>: {p.summary}</li>)}</ul><p>Зміни застосовуються послідовно. У разі помилки зупинимося; уже збережені зміни залишаться.</p><button className="button button-primary" disabled={busy || disabled} onClick={() => void apply()}>{busy ? "Зберігаємо…" : `Підтвердити для ${plan.length} товарів`}</button></div>}{results.length > 0 && <ul aria-live="polite">{results.map(r => <li key={r.id}><Link to={`/seller/products/${r.id}`}>{r.name}</Link> — {r.text}</li>)}</ul>}</section>;
}
