import { useCallback } from "react";
import { getProductSchema } from "./client";
import { useProductResource } from "./shared";
import type { ProductDetail } from "./types";

export function ProductQuality({ detail }: { detail: ProductDetail }) {
  const loader = useCallback(() => getProductSchema(detail.product.categoryId), [detail.product.categoryId]);
  const schema = useProductResource(loader);
  const description = detail.product.description.replace(/<[^>]*>/g, " ").replace(/&nbsp;/g, " ").trim();
  const missing = schema.data?.attributes.filter(a => a.required && !detail.options.some(o => o.categoryAttributeId === a.id) && !detail.attributes.some(v => v.attributeId === a.id && v.value !== "" && (!Array.isArray(v.value) || v.value.length > 0))) ?? [];
  const checks = [
    { ok: detail.images.length > 0, title: "Фотографії", note: detail.images.length ? `${detail.images.length} фото додано` : "Додайте хоча б одне фото", href: "#product-photos" },
    { ok: description.length >= 60, title: "Змістовний опис", note: description.length >= 60 ? "Опис заповнено" : "Радимо описати матеріали, розміри та призначення — хоча б 60 символів", href: "#product-information" },
    { ok: !!schema.data && !missing.length, title: "Обов’язкові характеристики", note: schema.error ? "Не вдалося перевірити характеристики — оновіть сторінку" : schema.pending ? "Перевіряємо…" : missing.length ? missing.map(a => a.name).join(", ") : "Заповнено", href: "#product-information" },
    { ok: detail.product.hasVariants ? detail.variantSummary.inStockVariantCount > 0 : (detail.product.stockQuantity ?? 0) > 0, title: "Наявність", note: detail.product.hasVariants ? `${detail.variantSummary.inStockVariantCount} варіантів у наявності` : `${detail.product.stockQuantity ?? 0} шт. у наявності`, href: "#product-stock" },
  ];
  return <section className="panel product-quality" aria-label="Якість картки товару"><h2>Готовність картки</h2><p>Виконано {checks.filter(c => c.ok).length} з {checks.length} рекомендацій. Остаточну можливість публікації перевіряємо під час збереження.</p><div className="product-quality-grid">{checks.map(c => <a href={c.href} key={c.title} className={c.ok ? "quality-ok" : "quality-todo"}><strong>{c.ok ? "✓" : "○"} {c.title}</strong><span>{c.note}</span></a>)}</div></section>;
}
