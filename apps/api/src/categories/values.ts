import { z } from "zod";
import { Prisma } from "../generated/prisma/client.js";
import { ApiError } from "../errors.js";
import { requireVisibleLeaf } from "./tree.js";
import { uuidInput } from "./validation.js";

const valuesInput = z.array(z.object({ attributeId: uuidInput, value: z.unknown() }).strict()).max(256);
const decimalPattern = /^-?\d{1,20}(?:\.\d{1,10})?$/;
export type ValidatedCategoryValue = {
  attributeId: string;
  textValue: string | null;
  numberValue: string | null;
  booleanValue: boolean | null;
  optionIds: string[];
};
function invalid(message: string): never { throw new ApiError(400, "VALIDATION_ERROR", message); }

/** Validates complete new/published values; the caller keeps this write transaction. */
export async function validateCategoryValues(tx: Prisma.TransactionClient, categoryId: string, input: unknown,
  options: { requireComplete?: boolean; allowUnavailableCategory?: boolean; allowInactiveOptions?: boolean;
    /** Internal caller only: canonical axes validated against complete active variants. */
    satisfiedAttributeIds?: readonly string[] } = {}): Promise<ValidatedCategoryValue[]> {
  const parsedCategory = uuidInput.safeParse(categoryId);
  if (!parsedCategory.success) invalid("Некоректний ідентифікатор категорії.");
  const parsed = valuesInput.safeParse(input);
  if (!parsed.success) invalid("Передайте список щонайбільше 256 характеристик із полями attributeId і value.");
  categoryId = parsedCategory.data;
  await tx.$queryRaw`SELECT "id" FROM "Category" WHERE "id" = ${categoryId}::uuid FOR SHARE`;
  const categories = await tx.category.findMany({ select: { id: true, parentId: true, status: true } });
  if (options.allowUnavailableCategory) {
    if (!categories.some(row => row.id === categoryId)) throw new ApiError(404, "RESOURCE_NOT_FOUND", "Категорію не знайдено.");
    if (categories.some(row => row.parentId === categoryId)) throw new ApiError(409, "CATEGORY_NOT_LEAF", "Оберіть кінцеву категорію.");
  } else requireVisibleLeaf(categoryId, categories);
  const attributes = await tx.categoryAttribute.findMany({ where: { categoryId, status: "ACTIVE" },
    include: { options: { where: options.allowInactiveOptions ? {} : { isActive: true } } }, orderBy: [{ displayOrder: "asc" }, { id: "asc" }] });
  const byId = new Map(attributes.map(attribute => [attribute.id, attribute]));
  const supplied = new Set<string>();
  const result: ValidatedCategoryValue[] = [];
  for (const item of parsed.data) {
    if (supplied.has(item.attributeId)) invalid("Одну характеристику не можна передавати кілька разів.");
    supplied.add(item.attributeId);
    const attribute = byId.get(item.attributeId);
    if (!attribute) invalid("Характеристика недоступна або належить іншій категорії.");
    const value: ValidatedCategoryValue = { attributeId: attribute.id, textValue: null, numberValue: null, booleanValue: null, optionIds: [] };
    switch (attribute.type) {
      case "TEXT": {
        if (typeof item.value !== "string" || !item.value.trim() || item.value.trim().length > 5000) {
          invalid(`«${attribute.name}»: введіть непорожній текст до 5000 символів.`);
        }
        value.textValue = item.value.trim();
        break;
      }
      case "NUMBER": {
        if (typeof item.value !== "string" || !decimalPattern.test(item.value)) {
          invalid(`«${attribute.name}»: передайте десятковий рядок без експоненти, до 20 цілих і 10 дробових цифр.`);
        }
        value.numberValue = new Prisma.Decimal(item.value).toFixed();
        break;
      }
      case "BOOLEAN": {
        if (typeof item.value !== "boolean") invalid(`«${attribute.name}»: передайте true або false.`);
        value.booleanValue = item.value;
        break;
      }
      case "SELECT": {
        const selected = uuidInput.safeParse(item.value);
        if (!selected.success) invalid(`«${attribute.name}»: оберіть рівно одну опцію.`);
        if (!attribute.options.some(option => option.id === selected.data)) invalid(`«${attribute.name}»: обрана опція недоступна або належить іншій характеристиці.`);
        value.optionIds = [selected.data];
        break;
      }
      case "MULTISELECT": {
        const selected = z.array(uuidInput).nonempty().safeParse(item.value);
        if (!selected.success) invalid(`«${attribute.name}»: оберіть щонайменше одну опцію зі списку.`);
        if (new Set(selected.data).size !== selected.data.length) invalid(`«${attribute.name}»: опції не можуть повторюватися.`);
        const allowed = new Set(attribute.options.map(option => option.id));
        if (selected.data.some(id => !allowed.has(id))) invalid(`«${attribute.name}»: одна з опцій недоступна або належить іншій характеристиці.`);
        value.optionIds = selected.data;
        break;
      }
    }
    result.push(value);
  }
  const satisfied = new Set(options.satisfiedAttributeIds ?? []);
  const missing = attributes.find(attribute => attribute.required && !supplied.has(attribute.id) && !satisfied.has(attribute.id));
  if (missing && options.requireComplete !== false) invalid(`Заповніть обов’язкову характеристику «${missing.name}».`);
  return result;
}
