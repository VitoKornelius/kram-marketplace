import { randomUUID } from "node:crypto";
import { z } from "zod";
import { createCollection, replaceCollectionProducts, collectionAction } from "../../src/storefront/collections.js";
import { createDraft, saveDesign, publishDesign } from "../../src/storefront/designs.js";
import { saveInput } from "../../src/storefront/validation.js";
import { STORE_SEEDS } from "./manifest.js";
import type { DemoStore } from "./types.js";
import { checkedData, operationContext, storefrontIllustration } from "./media.js";

const collectionResult = z.object({ id: z.string().uuid(), version: z.number().int() });
const designResult = z.object({ id: z.string().uuid(), revision: z.number().int() });

export async function buildStorefront(store: DemoStore, family: number): Promise<void> {
  const seed = STORE_SEEDS[family]!;
  const context = (action: string) => operationContext(store.owner.actorId, `${seed.key}:storefront:${action}`);
  const logo = await storefrontIllustration(store.owner.actorId, seed.color, family, `${seed.key}:logo`, false);
  const hero = await storefrontIllustration(store.owner.actorId, seed.color, family, `${seed.key}:hero`, true);
  const collections: string[] = [];
  for (const [index, name] of ["Щоденні улюбленці", "Колір і настрій"].entries()) {
    let collection = collectionResult.parse(checkedData(await createCollection(context(`collection-${index}`), {
      name, slug: `demo-selection-${index + 1}`, description: index === 0
        ? "Практичні речі для звичних ритуалів. Обирайте свій маленький щоденний комфорт."
        : "Виразні відтінки та варіанти розміру для особистого простору.", imageMediaId: logo,
    })));
    collection = collectionResult.parse(checkedData(await replaceCollectionProducts(context(`members-${index}`), collection.id, {
      expectedVersion: collection.version, productIds: store.products.filter(product => index === 0
        ? product.index >= 2 && product.index < 10 : product.index >= 16).map(product => product.id),
    })));
    checkedData(await collectionAction(context(`activate-${index}`), collection.id, true, { expectedVersion: collection.version }));
    collections.push(collection.id);
  }
  let design = designResult.parse(checkedData(await createDraft(context("draft"), { expectedPublishedDesignId: null })));
  const section = (type: string, config: unknown) => ({ id: randomUUID(), type, isVisible: true, config });
  const catalogButton = { label: "Переглянути каталог", target: { type: "STORE_PAGE", page: "CATALOG" } };
  const image = { mediaId: hero, altText: `Авторська демонстраційна ілюстрація магазину «${store.name}»` };
  const input = saveInput.parse({ expectedRevision: design.revision, configVersion: 1, template: store.template,
    globalConfig: {
      displayName: store.name, shortDescription: "Продумані речі для простих щоденних радощів.", logoMediaId: logo,
      primaryColor: seed.color, secondaryColor: "#F3EEE5", font: store.template === "CLASSIC" ? "SERIF" : "SYSTEM",
      buttonStyle: store.template === "CLASSIC" ? "ROUNDED" : "SQUARE",
      header: { showSearch: true, menu: [
        { label: "Головна", target: { type: "STORE_PAGE", page: "HOME" } },
        { label: "Каталог", target: { type: "STORE_PAGE", page: "CATALOG" } },
        { label: "Добірка", target: { type: "COLLECTION", id: collections[0] } },
        { label: "Про нас", target: { type: "STORE_PAGE", page: "ABOUT" } },
        { label: "Відгуки", target: { type: "STORE_PAGE", page: "REVIEWS" } },
      ] },
      announcement: { enabled: true, text: "Демонстраційний магазин KRAM: досліджуйте каталог і варіанти товарів.", target: { type: "STORE_PAGE", page: "CATALOG" } },
      footer: { text: `${store.name} · Навчальна вітрина. Усі товари, профілі та ілюстрації створені для локальної демонстрації.` },
    },
    sections: [
      section("HERO", { title: store.name, subtitle: "Речі, з якими приємно починати день", image, button: catalogButton, align: "LEFT", size: "LARGE", overlay: false }),
      section("COLLECTION_LIST", { title: "Знайдіть своє", collectionIds: collections, itemsPerRow: 3 }),
      section("FEATURED_PRODUCTS", { title: "Вибір майстерні", source: { type: "COLLECTION", collectionId: collections[0] }, limit: 4, itemsPerRow: 4, showAll: true }),
      section("NEW_PRODUCTS", { title: "Нові надходження", limit: 4, itemsPerRow: 4, showAll: true }),
      section("PROMO_BANNER", { title: "Маленький подарунок собі", subtitle: "Вибрані товари мають спеціальну ціну", image, button: { label: "Обрати подарунок", target: { type: "PRODUCT", id: store.products[2]!.id } }, align: "CENTER" }),
      section("IMAGE_WITH_TEXT", { title: "Увага до деталей", body: "Наша демонстраційна майстерня досліджує прості форми, спокійні кольори й практичні рішення. Порівнюйте характеристики та знаходьте свій варіант.", image: { mediaId: logo, altText: "Геометричний натюрморт у кольорах майстерні" }, imageSide: family % 2 ? "RIGHT" : "LEFT", button: { label: "Про майстерню", target: { type: "STORE_PAGE", page: "ABOUT" } } }),
      section("STORE_REVIEWS", { title: "Досвід покупців", limit: 3, showAll: true }),
      section("TEXT_BLOCK", { title: "Як обирати", body: "Перегляньте опис, характеристики та залишок. Для товарів із варіантами оберіть колір і формат: доступні лише поєднання, які є в каталозі. Цей магазин є частиною навчальної демонстрації маркетплейсу.", align: "LEFT" }),
    ],
  });
  design = designResult.parse(checkedData(await saveDesign(context("save"), design.id, input)));
  checkedData(await publishDesign(context("publish"), design.id, {
    expectedRevision: design.revision, expectedPublishedDesignId: null, configVersion: 1,
  }));
}
