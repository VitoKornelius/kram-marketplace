import { useEffect, useState } from "react";
import { ApiError, errorMessage } from "../auth";
import { Notice } from "../components";
import { AddToCart } from "../cart";
import { ComparisonButton } from "../comparison";
import { confirmedCartVariant, type ConfirmedCartVariant } from "../cart/variant";
import { confirmVariantSelection } from "./client";
import { formatMoney } from "./money";
import { changeSelection, selectedCombination, valueCanFollow, variantLabel } from "./variant-logic";
import type { PublicProductDetail, Variant, VariantSummary } from "./types";

export function VariantPrice({ variant }: { variant: Pick<Variant, "regularPriceMinor" | "effectivePriceMinor" | "discountPercent"> }) {
  return <><div className="product-price"><strong>{formatMoney(variant.effectivePriceMinor)}</strong>{BigInt(variant.effectivePriceMinor) < BigInt(variant.regularPriceMinor) && <del>{formatMoney(variant.regularPriceMinor)}</del>}</div>{variant.discountPercent !== null && <span className="product-discount">−{variant.discountPercent}%</span>}</>;
}
export function VariantRange({ summary }: { summary: VariantSummary }) {
  return summary.minEffectivePriceMinor === null ? <p className="form-note">Активних варіантів ще немає.</p> : <div className="product-price"><strong>{summary.minEffectivePriceMinor !== summary.maxEffectivePriceMinor && "від "}{formatMoney(summary.minEffectivePriceMinor)}</strong></div>;
}
export function PublicVariantSelection({ detail }: { detail: PublicProductDetail }) {
  const { options, variants, product, variantSummary } = detail;
  const [selection, setSelection] = useState<Record<string, string>>({}); const [confirmation, setConfirmed] = useState<ConfirmedCartVariant | null>(null);
  const confirmed = confirmedCartVariant(detail, selection, confirmation);
  const [pending, setPending] = useState(false); const [error, setError] = useState<unknown>(null); const [retry, setRetry] = useState(0);
  const candidate = selectedCombination(options, variants, selection); const signature = options.map(option => selection[option.id] || "").join("|");
  useEffect(() => {
    let active = true; setConfirmed(null); setError(null);
    if (!candidate) { setPending(false); return; }
    setPending(true);
    confirmVariantSelection(product.id, options.map(option => selection[option.id]!)).then(({ variant }) => {
      if (variant.productId !== product.id || variant.id !== candidate.id || !variant.isActive || variant.optionValueIds.length !== options.length || !options.every(option => variant.optionValueIds.includes(selection[option.id]!))) throw new ApiError(404, "VARIANT_UNAVAILABLE", "Обрана комбінація більше недоступна.");
      if (active) setConfirmed({ productId: product.id, signature, variant });
    }).catch(failure => { if (active) setError(failure); }).finally(() => { if (active) setPending(false); });
    return () => { active = false; };
  }, [product.id, candidate?.id, signature, retry]);
  return <div className="product-variant-selection">{confirmed ? <VariantPrice variant={confirmed} /> : <VariantRange summary={variantSummary} />}<div className="product-variant-selectors">{options.map((option, index) => <div className="field" key={option.id}><label htmlFor={`public-option-${option.id}`}>{option.name}</label><select id={`public-option-${option.id}`} value={selection[option.id] || ""} disabled={options.slice(0, index).some(previous => !selection[previous.id])} onChange={event => { setConfirmed(null); setError(null); setSelection(current => changeSelection(options, current, option.id, event.target.value)); }}><option value="">Оберіть: {option.name.toLowerCase()}</option>{option.values.map(value => <option key={value.id} value={value.id} disabled={!valueCanFollow(options, variants, selection, index, value.id)}>{value.label}{!valueCanFollow(options, variants, selection, index, value.id) && " — немає такої комбінації"}</option>)}</select></div>)}</div>
    {pending && <p role="status">Перевіряємо ціну та наявність обраного варіанта…</p>}{!!error && <Notice kind="warning"><p>{errorMessage(error)}</p><p>Ціну та наявність цього варіанта не підтверджено.</p><button className="button button-secondary" onClick={() => setRetry(value => value + 1)}>Перевірити ще раз</button></Notice>}
    {confirmed ? <div aria-live="polite"><p><strong>{variantLabel(options, confirmed.optionValueIds)}</strong></p><p className={confirmed.availability === "IN_STOCK" ? "product-in-stock" : "product-out-of-stock"}>{confirmed.availability === "IN_STOCK" ? "Є в наявності" : "Немає в наявності"}</p><dl className="product-facts"><div><dt>Артикул варіанта</dt><dd>{confirmed.sku}</dd></div><div><dt>Доступна кількість</dt><dd>{confirmed.stockQuantity} шт.</dd></div></dl></div> : !pending && !error && <p role="status" className="form-note">Оберіть усі опції, щоб побачити точну ціну й наявність. Зміна попередньої опції очищає наступний вибір.</p>}
    {!!Object.keys(selection).length && <button className="text-link product-selection-clear" onClick={() => { setConfirmed(null); setSelection({}); }}>Очистити вибір</button>}
    {confirmed && <AddToCart key={confirmed.id} productId={product.id} variantId={confirmed.id} available={confirmed.availability === "IN_STOCK" && confirmed.stockQuantity > 0} availableQuantity={confirmed.stockQuantity} />}
    <ComparisonButton productId={product.id} categoryId={detail.category.id} hasVariants selectedVariantId={confirmed?.id} disabled={pending} />
  </div>;
}
