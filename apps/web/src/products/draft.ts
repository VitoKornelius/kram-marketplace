export type DraftValues = { name: string; slug: string; sku: string; price: string; sale: string; stock: string; description: string };
export type DraftAttributes = Record<string, string | boolean | string[]>;
export type ProductDraft = { version: 1; revision: string; updatedAt: number; seed: string; step: number; mode: "SIMPLE" | "VARIANTS"; categoryId: string; values: DraftValues; attributes: DraftAttributes; manualSlug: boolean; manualSku: boolean };
export const draftPrefix = "kram.product-draft.v1:";
export function productDraftKey(userId: string, storeId: string, sourceId?: string | null) { return `${draftPrefix}${userId}:${storeId}:${sourceId || "new"}`; }
const letters: Record<string, string> = { а:"a",б:"b",в:"v",г:"h",ґ:"g",д:"d",е:"e",є:"ye",ж:"zh",з:"z",и:"y",і:"i",ї:"yi",й:"y",к:"k",л:"l",м:"m",н:"n",о:"o",п:"p",р:"r",с:"s",т:"t",у:"u",ф:"f",х:"kh",ц:"ts",ч:"ch",ш:"sh",щ:"shch",ь:"",ю:"yu",я:"ya",ы:"y",э:"e",ё:"yo",ъ:"" };
export function automaticSlug(name: string, seed: string): string {
  const base = [...name.toLowerCase()].map(char => letters[char] ?? char).join("").normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[’'ʼ]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 100).replace(/-$/g, "");
  return `${base || "tovar"}-${seed}`;
}
export const automaticSku = (seed: string) => `KR-${seed.toUpperCase()}`;
export function parseProductDraft(raw: string | null, now = Date.now()): ProductDraft | null {
  if (!raw || raw.length > 500000) return null;
  try {
    const d = JSON.parse(raw);
    if (!d || d.version !== 1 || typeof d.revision !== "string" || !/^[a-f0-9-]{8,40}$/.test(d.revision) || !Number.isFinite(d.updatedAt) || d.updatedAt > now + 60000 || now - d.updatedAt > 30 * 86400000 || !/^[a-f0-9]{8,32}$/.test(d.seed) || !["SIMPLE", "VARIANTS"].includes(d.mode) || !Number.isInteger(d.step) || d.step < 0 || d.step > 3 || typeof d.categoryId !== "string" || d.categoryId.length > 100 || typeof d.manualSlug !== "boolean" || typeof d.manualSku !== "boolean" || !d.values || !d.attributes || Array.isArray(d.attributes)) return null;
    const limits = { name: 200, slug: 120, sku: 100, price: 200, sale: 200, stock: 200, description: 200000 };
    const values = {} as DraftValues;
    for (const [key, max] of Object.entries(limits)) { const value = d.values[key]; if (typeof value !== "string" || value.length > max) return null; values[key as keyof DraftValues] = value; }
    const entries = Object.entries(d.attributes); if (entries.length > 256) return null;
    for (const [key, value] of entries) if (!/^[a-f0-9-]{36}$/i.test(key) || !(typeof value === "boolean" || typeof value === "string" && value.length <= 5000 || Array.isArray(value) && value.length <= 256 && value.every(v => typeof v === "string" && v.length <= 5000))) return null;
    return { version: 1, revision: d.revision, updatedAt: d.updatedAt, seed: d.seed, step: d.step, mode: d.mode, categoryId: d.categoryId, values, attributes: Object.fromEntries(entries) as DraftAttributes, manualSlug: d.manualSlug, manualSku: d.manualSku };
  } catch { return null; }
}
export function readProductDraft(key: string | undefined): { draft: ProductDraft | null; unavailable: boolean; revision: string | null } {
  if (!key) return { draft: null, unavailable: false, revision: null };
  try { const raw = localStorage.getItem(key); const draft = parseProductDraft(raw); return { draft, unavailable: false, revision: draft?.revision ?? null }; }
  catch { return { draft: null, unavailable: true, revision: null }; }
}
export function writeProductDraft(key: string, draft: ProductDraft, expectedRevision: string | null): "saved" | "conflict" | "unavailable" {
  try {
    const current = parseProductDraft(localStorage.getItem(key));
    if ((current?.revision ?? null) !== expectedRevision) return "conflict";
    localStorage.setItem(key, JSON.stringify(draft)); return "saved";
  } catch { return "unavailable"; }
}
export function clearCreatedProductDraft(userId: string, storeId: string, slug: string) {
  try {
    const prefix = `${draftPrefix}${userId}:${storeId}:`;
    for (let index = localStorage.length - 1; index >= 0; index--) {
      const key = localStorage.key(index); if (!key?.startsWith(prefix)) continue;
      const draft = parseProductDraft(localStorage.getItem(key));
      if (draft?.values.slug === slug) localStorage.removeItem(key);
    }
  } catch { /* Storage may be disabled; the confirmed server product remains authoritative. */ }
}
