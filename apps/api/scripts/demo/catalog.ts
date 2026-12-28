import { z } from "zod";
import { db } from "../../src/db.js";
import { hashPassword, randomToken, tokenHash, sessionLifetimeMs } from "../../src/auth/crypto.js";
import { createCategory, createAttribute, createOption } from "../../src/categories/service.js";
import { createCategoryInput, createAttributeInput, createOptionInput } from "../../src/categories/validation.js";
import { createStore, submitStore, moderateStore } from "../../src/stores/service.js";
import { createStoreInput } from "../../src/stores/validation.js";
import { createProduct, putOptions, createVariant, attachImage, productAction } from "../../src/products/service.js";
import { createInput, optionsInput, variantCreateInput } from "../../src/products/validation.js";
import { STORE_SEEDS } from "./manifest.js";
import type { DemoActor, DemoCatalog, DemoProduct, DemoStore } from "./types.js";
import { checkedData, operationContext, productIllustration } from "./media.js";
import { buildStorefront } from "./storefront.js";

const identity = z.object({ id: z.string().uuid(), version: z.number().int() });
const categoryResult = z.object({ category: identity });
const attributeResult = z.object({ category: identity, attribute: z.object({ id: z.string().uuid() }) });
const optionResult = z.object({ category: identity, option: z.object({ id: z.string().uuid() }) });
const storeResult = z.object({ store: identity });
const productResult = z.object({ product: identity,
  options: z.array(z.object({ id: z.string().uuid(), categoryAttributeId: z.string().nullable(),
    values: z.array(z.object({ id: z.string().uuid(), value: z.string() })) })),
  variants: z.array(z.object({ id: z.string().uuid() })),
});
const reason = "Початкове наповнення ізольованої навчальної демонстрації";
const families = [
  { name: "Кераміка для дому", material: "Кераміка", products: [
    "Горнятко «Тихий ранок»", "Чашка «Теплий пісок»", "Горнятко «Перший промінь»", "Кухоль «Осіння тераса»",
    "Чашка «Медовий вечір»", "Горнятко «Туман»", "Кухоль «Лісова стежка»", "Чашка «Пелюстка»",
    "Горнятко «Какао»", "Кухоль «Сонячний день»", "Чашка «Крапля»", "Горнятко «Місячне сяйво»",
    "Кухоль «Теракота»", "Чашка «Ваніль»", "Горнятко «Дощ»", "Чашка «Нова лінія»",
    "Горнятко «Палітра»", "Кухоль «Ритм»", "Чашка «Обриси»", "Горнятко «Коло»",
  ] },
  { name: "Сумки для міста", material: "Бавовна", products: [
    "Шопер «Міський ранок»", "Торбинка «М'ята»", "Шопер «Щодня»", "Сумка «Прогулянка»",
    "Шопер «Лінія»", "Торбинка «Легкість»", "Сумка «Вихідний»", "Шопер «Морський бриз»",
    "Торбинка «Квіти»", "Сумка «Велике місто»", "Шопер «Промінь»", "Торбинка «Каштани»",
    "Сумка «Після дощу»", "Шопер «Тиха вулиця»", "Торбинка «Ринок»", "Сумка «Ескіз»",
    "Шопер «Форма»", "Сумка «Модуль»", "Торбинка «Контур»", "Шопер «Силует»",
  ] },
  { name: "Блокноти та щоденники", material: "Папір", products: [
    "Блокнот «Натхнення»", "Щоденник «Лаванда»", "Блокнот «Чиста сторінка»", "Планер «Новий тиждень»",
    "Блокнот «Олівець»", "Щоденник «Думки»", "Планер «Справи»", "Блокнот «Нотатки мандрівника»",
    "Щоденник «Сни»", "Блокнот «Крапки»", "Планер «Баланс»", "Блокнот «Тиха година»",
    "Щоденник «Ідея»", "Блокнот «Етюд»", "Планер «Малі кроки»", "Блокнот «Чернетка серії»",
    "Блокнот «Палітра думок»", "Щоденник «Ритм дня»", "Планер «Простір»", "Блокнот «Альбом»",
  ] },
  { name: "Органайзери для подорожей", material: "Перероблений поліестер", products: [
    "Органайзер «Стежка»", "Сумочка «Ліс»", "Органайзер «Порядок»", "Дорожня сумочка «Вітер»",
    "Органайзер «Світанок»", "Сумочка «Пікнік»", "Органайзер «Кемпінг»", "Дорожня сумочка «Олива»",
    "Органайзер «Вільний день»", "Сумочка «Долина»", "Органайзер «Мандрівка»", "Дорожня сумочка «Полонина»",
    "Органайзер «Карпати»", "Сумочка «Горизонт»", "Органайзер «В дорогу»", "Сумочка «Наступний маршрут»",
    "Органайзер «Обрій»", "Сумочка «Компас»", "Органайзер «Маршрут»", "Дорожня сумочка «Простір»",
  ] },
] as const;
type Axis = { id: string; name: string; values: { id: string; label: string; value: string }[] };
type Schema = { id: string; materialId: string; axes: Axis[] };

/** Authentication is the sole bootstrap exception; no fabricated business rows. */
async function actor(email: string, firstName: string, role: "ADMIN" | "USER", password: string): Promise<DemoActor> {
  // Derive outside the DB transaction; each account receives its own random salt.
  const passwordHash = await hashPassword(password);
  return db.$transaction(async tx => {
    const user = await tx.user.create({ data: { email, firstName, lastName: "Демонстраційний",
      displayName: firstName, role, status: "ACTIVE", passwordHash, emailVerifiedAt: new Date() } });
    await tx.notificationPreference.create({ data: { userId: user.id } });
    const session = await tx.authSession.create({ data: { userId: user.id,
      refreshTokenHash: tokenHash(randomToken()), expiresAt: new Date(Date.now() + sessionLifetimeMs),
      userAgent: "KRAM isolated demo seed" } });
    return { actorId: user.id, sessionId: session.id, email: user.email };
  });
}

async function categorySchema(admin: DemoActor, parentId: string, family: number): Promise<Schema> {
  const key = STORE_SEEDS[family]!.key;
  const context = (action: string) => operationContext(admin.actorId, `category:${key}:${action}`);
  let category = categoryResult.parse(checkedData(await createCategory(context("create"), createCategoryInput.parse({
    name: families[family]!.name, slug: `demo-${key}`, parentId, sortOrder: family, reason,
  })))).category;
  const axes: Axis[] = [];
  for (const [axisIndex, definition] of [
    { name: "Колір", slug: "color", values: [{ label: "Натуральний", value: "natural" }, { label: "Глибокий", value: "deep" }] },
    { name: "Формат", slug: "format", values: [{ label: "Компактний", value: "compact" }, { label: "Стандартний", value: "standard" }] },
  ].entries()) {
    const result = attributeResult.parse(checkedData(await createAttribute(context(`axis-${axisIndex}`), category.id,
      createAttributeInput.parse({ expectedVersion: category.version, reason, name: definition.name, slug: definition.slug,
        type: "SELECT", required: true, filterable: true, comparable: true, variantable: true, displayOrder: axisIndex }))));
    category = result.category;
    const axis: Axis = { id: result.attribute.id, name: definition.name, values: [] };
    for (const [valueIndex, value] of definition.values.entries()) {
      const result = optionResult.parse(checkedData(await createOption(context(`value-${axisIndex}-${valueIndex}`), category.id, axis.id,
        createOptionInput.parse({ expectedVersion: category.version, reason, ...value, sortOrder: valueIndex }))));
      category = result.category;
      axis.values.push({ id: result.option.id, ...value });
    }
    axes.push(axis);
  }
  const material = attributeResult.parse(checkedData(await createAttribute(context("material"), category.id,
    createAttributeInput.parse({ expectedVersion: category.version, reason, name: "Матеріал", slug: "material",
      type: "TEXT", required: true, comparable: true, displayOrder: 2 }))));
  return { id: category.id, materialId: material.attribute.id, axes };
}

async function product(store: DemoStore, schema: Schema, family: number, index: number): Promise<DemoProduct> {
  const seed = STORE_SEEDS[family]!, details = families[family]!;
  const key = `${seed.key}-${String(index + 1).padStart(2, "0")}`;
  const context = (action: string) => operationContext(store.owner.actorId, `product:${key}:${action}`);
  const hasVariants = index >= 16;
  const price = index === 2 ? 12000 : 16000 + index * 750;
  const input = createInput.parse({ categoryId: schema.id, name: details.products[index], slug: `demo-${key}`,
    description: `<p>${details.products[index]} — річ для щоденних ритуалів із колекції «${store.name}».</p><p>Матеріал: ${details.material}. Спокійна палітра, практичний формат і продумані деталі. Оберіть доступний варіант та ознайомтеся з характеристиками.</p><p>Навчальний демонстраційний товар. Ілюстрація є авторським геометричним ескізом.</p>`,
    priceMinor: String(price), salePriceMinor: index === 2 ? "10000" : !hasVariants && index % 4 === 0 ? String(price - 2000) : null,
    attributes: [{ attributeId: schema.materialId, value: details.material }, ...(!hasVariants ? schema.axes.map(axis => ({ attributeId: axis.id, value: axis.values[index % 2]!.id })) : [])],
    ...(hasVariants ? { mode: "VARIANTS" } : { mode: "SIMPLE", sku: `DEMO-${key}`.toUpperCase(), initialStockQuantity: index === 0 ? 0 : index === 1 ? 2 : 20 }),
  });
  let current = productResult.parse(checkedData(await createProduct(context("create"), input)));
  const id = current.product.id;
  const variantIds: string[] = [];
  if (hasVariants) {
    current = productResult.parse(checkedData(await putOptions(context("options"), id, optionsInput.parse({
      expectedVersion: current.product.version, options: schema.axes.map(axis => ({ name: axis.name, categoryAttributeId: axis.id,
        values: axis.values.map(value => ({ label: value.label, value: value.value, categoryAttributeOptionId: value.id })) })),
    }))));
    const values = schema.axes.map(axis => {
      const option = current.options.find(option => option.categoryAttributeId === axis.id)!;
      return axis.values.map(value => option.values.find(candidate => candidate.value === value.value)!.id);
    });
    // The deep/standard fourth combination deliberately does not exist.
    for (const [combinationIndex, [a, b]] of [[0, 0], [0, 1], [1, 0]].entries()) {
      const before = new Set(current.variants.map(variant => variant.id));
      current = productResult.parse(checkedData(await createVariant(context(`variant-${combinationIndex}`), id, variantCreateInput.parse({
        expectedVersion: current.product.version, optionValueIds: [values[0]![a!]!, values[1]![b!]!],
        sku: `DEMO-${key}-V${combinationIndex + 1}`.toUpperCase(), initialStockQuantity: 20,
        priceOverrideMinor: index === 16 && combinationIndex === 0 ? "12000" : String(price + combinationIndex * 1500),
        salePriceOverrideMinor: index === 16 && combinationIndex === 0 ? "10000" : null,
      }))));
      const created = current.variants.find(variant => !before.has(variant.id));
      if (!created) throw new Error(`Demo variant missing for ${key}.`);
      variantIds.push(created.id);
    }
  }
  const uploadId = await productIllustration(store.owner.actorId, id, seed.color, family, index, key);
  current = productResult.parse(checkedData(await attachImage(context("image-attach"), id, {
    expectedVersion: current.product.version, uploadId, altText: `Геометрична ілюстрація: ${details.products[index]}`,
  })));
  if (index !== 15) checkedData(await productAction(context("publish"), id, "publish", { expectedVersion: current.product.version }));
  return { id, key, index, variantIds, defaultVariantId: variantIds[0] ?? null };
}

/** Caller must finish isolated-target/empty-state checks before importing this module. */
export async function buildCatalog(password: string): Promise<DemoCatalog> {
  if (password.length < 12) throw new Error("Demo password must contain at least 12 characters.");
  const admin = await actor("admin@demo.kram.test", "Адміністратор демо", "ADMIN", password);
  const buyers: DemoActor[] = [];
  for (const [index, name] of ["Олена", "Тарас", "Софія", "Андрій", "Марта", "Новий покупець"].entries()) {
    buyers.push(await actor(`buyer-${index + 1}@demo.kram.test`, name, "USER", password));
  }
  const root = categoryResult.parse(checkedData(await createCategory(operationContext(admin.actorId, "category:root"),
    createCategoryInput.parse({ name: "Речі для щоденного життя", slug: "demo-everyday", parentId: null, reason })))).category;
  const stores: DemoStore[] = [];
  for (const [family, seed] of STORE_SEEDS.entries()) {
    const schema = await categorySchema(admin, root.id, family);
    const owner = await actor(`owner-${seed.key}@demo.kram.test`, `Майстерня «${seed.name}»`, "USER", password);
    const context = (action: string) => operationContext(owner.actorId, `store:${seed.key}:${action}`);
    let created = await createStore(owner.actorId, createStoreInput.parse({ name: seed.name, slug: seed.slug,
      shortDescription: `${families[family]!.name}: увага до форми, кольору та щоденних звичок.`,
      description: `«${seed.name}» — вигадана майстерня навчального маркетплейсу KRAM. Ми зібрали колекцію речей, які допомагають створювати простір для себе. Каталог та ілюстрації підготовлені спеціально для локальної демонстрації.`,
      primaryCategoryId: schema.id,
    }), context("create").requestId);
    const submit = context("submit");
    const submitted = storeResult.parse(checkedData(await submitStore(owner.actorId, { expectedVersion: created.version }, submit.key, submit.requestId))).store;
    const approve = operationContext(admin.actorId, `store:${seed.key}:approve`);
    checkedData(await moderateStore(admin.actorId, created.id, "approve", { expectedVersion: submitted.version, reason }, approve.key, approve.requestId));
    const store: DemoStore = { id: created.id, slug: seed.slug, name: seed.name, owner, products: [], template: seed.template };
    for (let index = 0; index < 20; index++) store.products.push(await product(store, schema, family, index));
    await buildStorefront(store, family);
    stores.push(store);
  }
  return { admin, buyers, stores };
}
