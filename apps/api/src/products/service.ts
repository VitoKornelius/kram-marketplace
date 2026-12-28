import { db } from "../db.js";
import { writeStockNotifications } from "../notifications/stock.js";
import { readProductReviewSummary, readStoreReviewSummary } from "../reviews/aggregates.js";
import { ApiError } from "../errors.js";
import { runIdempotentOperation } from "../common/idempotency.js";
import { Prisma, type Product, type ProductPublicationStatus } from "../generated/prisma/client.js";
import { validateCategoryValues, type ValidatedCategoryValue } from "../categories/values.js";
import { attributeValue, detailDTO, detailInclude, imageDTO, productDTO, publicDTO, optionDTO, variantDTO, variantSummary, modeTransition, type DetailedProduct } from "./dto.js";
import { combinationKey, validVariantPrices } from "./pricing.js";
import { productVisibilityReason } from "./visibility.js";
import { hasDescriptionText } from "./rich-text.js";
import { moneyInput, type ActionInput, type AdjustmentInput, type AttachInput, type CreateInput,
  type ImagePatchInput, type ListInput, type ModerationInput, type OrderInput, type PaginationInput, type PatchInput,
  type OptionsInput, type VariantCreateInput, type VariantPatchInput, type ModeInput, type InventoryHistoryInput, type InventoryListInput } from "./validation.js";

type Tx = Prisma.TransactionClient;
export type OperationContext = { actorId: string; key: string; requestId: string };
const missing = () => new ApiError(404, "RESOURCE_NOT_FOUND", "Товар або його ресурс не знайдено.");
function conflict(code: string, message: string): never { throw new ApiError(409, code, message); }
function version(product: Product, expectedVersion: number) {
  if (product.version !== expectedVersion) conflict("VERSION_CONFLICT", "Товар уже змінено. Оновіть сторінку.");
}
function state(product: Product, allowed: ProductPublicationStatus[]) {
  if (!allowed.includes(product.publicationStatus)) conflict("STATUS_CONFLICT", "Ця дія недоступна в поточному стані товару.");
}

async function load(tx: Tx, productId: string): Promise<DetailedProduct> {
  const product = await tx.product.findUnique({ where: { id: productId }, include: detailInclude });
  if (!product) throw missing();
  return product;
}
async function response(tx: Tx, productId: string, admin = false) {
  return detailDTO(await load(tx, productId), await tx.category.findMany(), admin);
}

async function lockStore(tx: Tx, actorId: string, productId?: string, admin = false) {
  const target = productId ? await tx.product.findUnique({ where: { id: productId }, select: { store: { select: { id: true, ownerId: true } } } }) : null;
  const storeRef = productId ? target?.store : await tx.store.findUnique({ where: { ownerId: actorId }, select: { id: true, ownerId: true } });
  if (!storeRef || (!admin && storeRef.ownerId !== actorId)) throw missing();
  const ids = [...new Set([actorId, storeRef.ownerId])].sort();
  for (const id of ids) await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${id}::uuid FOR NO KEY UPDATE`;
  const users = await tx.user.findMany({ where: { id: { in: ids } }, select: { id: true, role: true, status: true } });
  const actor = users.find(user => user.id === actorId);
  if (!actor) throw new ApiError(401, "AUTH_REQUIRED", "Увійдіть до облікового запису.");
  if (actor.status !== "ACTIVE") throw new ApiError(403, "ACCOUNT_BLOCKED", "Обліковий запис заблоковано.");
  if (admin && actor.role !== "ADMIN") throw new ApiError(403, "FORBIDDEN", "Потрібні права адміністратора.");
  await tx.$queryRaw`SELECT "id" FROM "Store" WHERE "id" = ${storeRef.id}::uuid FOR UPDATE`;
  const store = await tx.store.findUnique({ where: { id: storeRef.id } });
  if (!store || store.ownerId !== storeRef.ownerId) throw missing();
  if (!admin && store.status !== "ACTIVE") throw new ApiError(403, "STORE_NOT_ACTIVE", "Зміни товарів доступні активному магазину.");
  return store;
}

async function lockCategories(tx: Tx, ids: string[]) {
  const categoryIds = [...new Set(ids)].sort();
  for (const id of categoryIds) await tx.$queryRaw`SELECT "id" FROM "Category" WHERE "id" = ${id}::uuid FOR SHARE`;
  // First use sets an attribute marker; take write-compatible locks before Product.
  const attributes = await tx.categoryAttribute.findMany({ where: { categoryId: { in: categoryIds } }, select: { id: true }, orderBy: { id: "asc" } });
  for (const { id } of attributes) await tx.$queryRaw`SELECT "id" FROM "CategoryAttribute" WHERE "id" = ${id}::uuid FOR NO KEY UPDATE`;
}

async function lockProduct(tx: Tx, context: OperationContext, productId: string, newCategoryId?: string, admin = false) {
  const store = await lockStore(tx, context.actorId, productId, admin);
  // Store serializes all product writers: reread the current category after that lock.
  const current = await tx.product.findUnique({ where: { id: productId } });
  if (!current || current.storeId !== store.id) throw missing();
  await lockCategories(tx, [current.categoryId, ...(newCategoryId ? [newCategoryId] : [])]);
  await tx.$queryRaw`SELECT "id" FROM "Product" WHERE "id" = ${productId}::uuid FOR UPDATE`;
  // Every product writer uses this same order, including media and base-price edits.
  const variants = await tx.productVariant.findMany({ where: { productId }, select: { id: true }, orderBy: { id: "asc" } });
  for (const variant of variants) await tx.$queryRaw`SELECT "id" FROM "ProductVariant" WHERE "id" = ${variant.id}::uuid FOR UPDATE`;
  const product = await load(tx, productId);
  if (product.storeId !== store.id || product.categoryId !== current.categoryId) throw new ApiError(409, "VERSION_CONFLICT", "Товар змінено. Оновіть сторінку.");
  return product;
}

function operation(context: OperationContext, action: string, productId: string | null, input: unknown,
  execute: (tx: Tx, recordId: string) => Promise<unknown>, status = 200) {
  return runIdempotentOperation({ actorUserId: context.actorId, scope: `PRODUCT_${action}`, key: context.key,
    requestId: context.requestId, payload: { action, productId, input }, execute: async (tx, claim) => {
      try { return { status, body: { data: await execute(tx, claim.recordId) } }; }
      catch (error) {
        if (typeof error === "object" && error !== null && "code" in error && error.code === "P2002") {
          const target = JSON.stringify("meta" in error ? error.meta : {});
          if (/sku|SkuRegistry/i.test(target)) conflict("SKU_ALREADY_EXISTS", "Цей SKU вже використовується в магазині.");
          if (/combinationKey/i.test(target)) conflict("VARIANT_COMBINATION_EXISTS", "Такий варіант уже існує, навіть якщо його вимкнено.");
          if (/ProductImage|uploadedFileId/i.test(target)) conflict("IMAGE_ALREADY_ATTACHED", "Це зображення вже прикріплене.");
          conflict("PRODUCT_SLUG_EXISTS", "Ця адреса товару вже зайнята в магазині.");
        }
        throw error;
      }
    } });
}

async function uniqueFields(tx: Tx, storeId: string, productId: string | null, slug?: string, sku?: string) {
  if (slug && await tx.product.findFirst({ where: { storeId, slug, ...(productId ? { id: { not: productId } } : {}) }, select: { id: true } })) {
    conflict("PRODUCT_SLUG_EXISTS", "Ця адреса товару вже зайнята в магазині.");
  }
  if (sku) {
    const used = await tx.skuRegistry.findUnique({ where: { storeId_sku: { storeId, sku } }, select: { productId: true } });
    if (used && (!productId || used.productId !== productId)) conflict("SKU_ALREADY_EXISTS", "Цей SKU вже використовується в магазині.");
  }
}

async function writeValues(tx: Tx, productId: string, values: ValidatedCategoryValue[], replaceAll: boolean) {
  await tx.productAttributeValue.deleteMany({ where: { productId, ...(replaceAll ? {} : { attribute: { status: "ACTIVE" } }) } });
  for (const value of values) {
    const row = await tx.productAttributeValue.create({ data: { productId, attributeId: value.attributeId,
      textValue: value.textValue, numberValue: value.numberValue, booleanValue: value.booleanValue } });
    if (value.optionIds.length) await tx.productAttributeOptionSelection.createMany({ data: value.optionIds.map(optionId => ({ productAttributeValueId: row.id, optionId })) });
  }
}

function validPrices(price: bigint, sale: bigint | null) {
  return moneyInput.safeParse(price.toString()).success && (sale === null ||
    (moneyInput.safeParse(sale.toString()).success && sale < price));
}

function requireVariantMode(product: Product) {
  if (!product.hasVariants) conflict("PRODUCT_MODE_CHANGE_NOT_ALLOWED", "Спочатку переведіть чернетку в режим варіантів.");
}

function rejectAttributeOverlap(product: DetailedProduct, attributeIds: readonly string[]) {
  if (attributeIds.some(id => product.options.some(option => option.categoryAttributeId === id))) {
    conflict("ATTRIBUTE_VALUE_OVERLAP", "Характеристика вже є віссю варіантів і не може одночасно мати звичайне значення.");
  }
}

/** Historical canonical selections stay commercially valid after schema retirement. */
function validatedAxisAttributes(product: DetailedProduct, requireActive: boolean) {
  if (!product.hasVariants) return [];
  const active = product.variants.filter(variant => variant.isActive);
  const complete = product.options.length >= 1 && product.options.length <= 3 && active.length > 0 && active.every(variant =>
    variant.optionValues.length === product.options.length && product.options.every(option =>
      variant.optionValues.some(selection => selection.productOptionId === option.id && option.values.some(value => value.id === selection.optionValueId))) &&
    variant.combinationKey === combinationKey(variant.optionValues.map(selection => selection.optionValueId)) &&
    variant.skuRegistration !== null && validVariantPrices(product, variant));
  if (!complete) {
    if (requireActive) conflict("VARIANT_OPTIONS_INCOMPLETE", "Потрібен щонайменше один активний варіант із повною реальною комбінацією, SKU та коректною ціною.");
    return [];
  }
  return product.options.flatMap(option => option.categoryAttributeId ? [option.categoryAttributeId] : []);
}

function selectedValues(product: DetailedProduct, optionValueIds: readonly string[], forCreation: boolean) {
  if (!product.hasVariants || !product.options.length || optionValueIds.length !== product.options.length ||
    new Set(optionValueIds).size !== optionValueIds.length) {
    throw new ApiError(400, "VALIDATION_ERROR", "Оберіть рівно одне значення кожної осі варіантів.");
  }
  const values = product.options.flatMap(option => option.values.filter(value => optionValueIds.includes(value.id)).map(value => ({ option, value })));
  if (values.length !== optionValueIds.length || new Set(values.map(item => item.option.id)).size !== product.options.length) {
    throw new ApiError(400, "VALIDATION_ERROR", "Вибрані значення мають належати різним осям цього товару.");
  }
  if (forCreation && values.some(({ option, value }) => option.categoryAttributeId !== null &&
    (option.categoryAttribute?.status !== "ACTIVE" || !option.categoryAttribute.variantable ||
      !["SELECT", "MULTISELECT"].includes(option.categoryAttribute.type) || !value.categoryAttributeOption?.isActive))) {
    throw new ApiError(400, "VALIDATION_ERROR", "Новий варіант не може використовувати неактивні канонічні характеристики або значення.");
  }
  return values;
}

async function completeContent(tx: Tx, productId: string, options: { allowUnavailableCategory?: boolean; allowInactiveOptions?: boolean } = {}) {
  const product = await load(tx, productId);
  if (!hasDescriptionText(product.description) || !product.images.some(image => image.uploadedFile && !image.uploadedFile.deletedAt)
    || !validPrices(product.priceMinor, product.salePriceMinor)
    || (!product.hasVariants && (!product.skuRegistration?.sku || product.stockQuantity === null || product.stockQuantity < 0))) {
    conflict("PRODUCT_INCOMPLETE", "Для публікації потрібні опис, перевірене фото, коректні ціни, SKU та залишок.");
  }
  const satisfiedAttributeIds = validatedAxisAttributes(product, true);
  rejectAttributeOverlap(product, product.attributeValues.map(value => value.attributeId));
  try {
    await validateCategoryValues(tx, product.categoryId, product.attributeValues.filter(value => value.attribute.status === "ACTIVE")
      .map(value => ({ attributeId: value.attributeId, value: attributeValue(value) })), { ...options, satisfiedAttributeIds });
  } catch (error) {
    if (error instanceof ApiError && error.code === "VALIDATION_ERROR") conflict("PRODUCT_INCOMPLETE", error.message);
    throw error;
  }
}

export async function getProduct(productId: string, actorId?: string, admin = false) {
  return db.$transaction(async tx => {
    const product = await load(tx, productId);
    const categories = await tx.category.findMany();
    if (actorId && !admin && product.store.ownerId !== actorId) throw missing();
    if (!actorId) {
      if (productVisibilityReason(product, categories)) throw missing();
      const result = publicDTO(product, categories);
      const reviewSummary = await readProductReviewSummary(tx, product.id);
      const storeSummary = await readStoreReviewSummary(tx, product.storeId);
      return { ...result,
        product: { ...result.product, rating: reviewSummary.averageRating, reviewCount: reviewSummary.reviewCount, reviewSummary },
        store: { ...result.store, rating: storeSummary.averageOverallRating, reviewCount: storeSummary.reviewCount } };
    }
    return detailDTO(product, categories, admin);
  }, { isolationLevel: "RepeatableRead" });
}

export async function listProducts(actorId: string, input: ListInput, admin = false) {
  return db.$transaction(async tx => {
    const where: Prisma.ProductWhereInput = {
      ...(admin ? (input.storeId ? { storeId: input.storeId } : {}) : { store: { ownerId: actorId } }),
      ...(input.status ? { publicationStatus: input.status } : {}),
      ...(input.search ? { OR: [{ name: { contains: input.search, mode: "insensitive" } },
        { slug: { contains: input.search, mode: "insensitive" } }, { skuRegistration: { sku: { contains: input.search.toUpperCase() } } },
        { variants: { some: { skuRegistration: { sku: { contains: input.search.toUpperCase() } } } } }] } : {}) };
    const products = await tx.product.findMany({ where, include: detailInclude, orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      skip: (input.page - 1) * input.pageSize, take: input.pageSize });
    const total = await tx.product.count({ where });
    const categories = await tx.category.findMany();
    return { items: products.map(product => ({ ...productDTO(product, categories), variantSummary: variantSummary(product),
      categoryName: categories.find(row => row.id === product.categoryId)?.name ?? "", primaryImage: product.images.length
        ? imageDTO(product.images.find(image => image.isPrimary) ?? product.images[0]!) : null })),
      pagination: { ...inputPagination(input), total, totalPages: Math.ceil(total / input.pageSize) } };
  }, { isolationLevel: "RepeatableRead" });
}
function inputPagination(input: PaginationInput) { return { page: input.page, pageSize: input.pageSize }; }

export function createProduct(context: OperationContext, input: CreateInput) {
  return operation(context, "CREATE", null, input, async (tx, recordId) => {
    const store = await lockStore(tx, context.actorId);
    await lockCategories(tx, [input.categoryId]);
    const values = await validateCategoryValues(tx, input.categoryId, input.attributes, { requireComplete: false });
    const hasVariants = input.mode === "VARIANTS";
    await uniqueFields(tx, store.id, null, input.slug, input.mode === "VARIANTS" ? undefined : input.sku);
    const product = await tx.product.create({ data: { storeId: store.id, categoryId: input.categoryId, name: input.name,
      slug: input.slug, description: input.description, priceMinor: BigInt(input.priceMinor),
      salePriceMinor: input.salePriceMinor === null ? null : BigInt(input.salePriceMinor),
      stockQuantity: input.mode === "VARIANTS" ? null : input.initialStockQuantity,
      hasVariants, currency: "UAH", publicationStatus: "DRAFT" } });
    if (input.mode !== "VARIANTS") await tx.skuRegistry.create({ data: { storeId: store.id, productId: product.id, sku: input.sku } });
    await writeValues(tx, product.id, values, true);
    if (input.mode !== "VARIANTS") await tx.inventoryMovement.create({ data: { storeId: store.id, productId: product.id, reason: "INITIAL_STOCK",
      quantityBefore: 0, quantityDelta: input.initialStockQuantity, quantityAfter: input.initialStockQuantity,
      actorUserId: context.actorId, operationKey: `product-initial:${recordId}`, metadata: { reasonText: "Початковий залишок", requestId: context.requestId, skuSnapshot: input.sku } } });
    await tx.productStatusHistory.create({ data: { productId: product.id, fromStatus: null, toStatus: "DRAFT",
      actorUserId: context.actorId, actorType: "OWNER", requestId: context.requestId } });
    return response(tx, product.id);
  }, 201);
}

export function patchProduct(context: OperationContext, productId: string, input: PatchInput) {
  return operation(context, "PATCH", productId, input, async tx => {
    const product = await lockProduct(tx, context, productId, input.categoryId);
    version(product, input.expectedVersion);
    if (product.hasVariants && input.sku !== undefined) throw new ApiError(400, "VALIDATION_ERROR", "SKU варіантного товару задається для кожного варіанта.");
    const categoryChanged = input.categoryId !== undefined && input.categoryId !== product.categoryId;
    if (categoryChanged) {
      if (input.attributes === undefined) throw new ApiError(400, "VALIDATION_ERROR", "Для нової категорії передайте її характеристики.");
      if (await tx.productOption.count({ where: { productId } }) || await tx.productVariant.count({ where: { productId } })
        || await tx.comparisonItem.count({ where: { productId } })) {
        conflict("PRODUCT_CATEGORY_MIGRATION_REQUIRED", "Зміна категорії потребує міграції пов’язаних варіантів або порівнянь.");
      }
    }
    const price = input.priceMinor === undefined ? product.priceMinor : BigInt(input.priceMinor);
    const sale = input.salePriceMinor === undefined ? product.salePriceMinor : input.salePriceMinor === null ? null : BigInt(input.salePriceMinor);
    if (!validPrices(price, sale)) throw new ApiError(400, "VALIDATION_ERROR", "Акційна ціна має бути нижчою за звичайну.");
    if (product.variants.some(variant => !validVariantPrices({ priceMinor: price, salePriceMinor: sale }, variant))) {
      conflict("VARIANT_PRICE_CONFLICT", "Ця базова ціна робить акційну ціну одного з варіантів некоректною, включно з вимкненими.");
    }
    await uniqueFields(tx, product.storeId, productId, input.slug, input.sku);
    let values: ValidatedCategoryValue[] | undefined;
    if (input.attributes !== undefined) {
      rejectAttributeOverlap(product, input.attributes.map(value => value.attributeId));
      values = await validateCategoryValues(tx, input.categoryId ?? product.categoryId, input.attributes,
        { requireComplete: product.publicationStatus === "ACTIVE", allowUnavailableCategory: !categoryChanged,
          satisfiedAttributeIds: validatedAxisAttributes(product, false) });
    }
    const { expectedVersion: _version, attributes: _attributes, sku: _sku, priceMinor: _price, salePriceMinor: _sale, ...fields } = input;
    await tx.product.update({ where: { id: productId }, data: { ...fields, priceMinor: price, salePriceMinor: sale, version: { increment: 1 } } });
    if (input.sku !== undefined) await tx.skuRegistry.upsert({ where: { productId },
      create: { storeId: product.storeId, productId, sku: input.sku }, update: { sku: input.sku } });
    if (values) await writeValues(tx, productId, values, categoryChanged);
    if (product.publicationStatus === "ACTIVE") await completeContent(tx, productId,
      { allowUnavailableCategory: !categoryChanged, allowInactiveOptions: input.attributes === undefined });
    return response(tx, productId);
  });
}

export function productAction(context: OperationContext, productId: string, action: "publish" | "restore" | "archive", input: ActionInput) {
  return operation(context, action.toUpperCase(), productId, input, async tx => {
    const product = await lockProduct(tx, context, productId);
    state(product, action === "publish" ? ["DRAFT"] : action === "restore" ? ["ARCHIVED"] : ["DRAFT", "ACTIVE"]);
    version(product, input.expectedVersion);
    const toStatus = action === "archive" ? "ARCHIVED" : "ACTIVE";
    if (toStatus === "ACTIVE") await completeContent(tx, productId);
    await tx.product.update({ where: { id: productId }, data: { publicationStatus: toStatus, version: { increment: 1 },
      ...(toStatus === "ACTIVE" && !product.publishedAt ? { publishedAt: new Date() } : {}) } });
    await tx.productStatusHistory.create({ data: { productId, fromStatus: product.publicationStatus, toStatus,
      actorUserId: context.actorId, actorType: "OWNER", requestId: context.requestId } });
    return response(tx, productId);
  });
}

export function lockProductModeration(tx: Tx, context: OperationContext, productId: string) {
  return lockProduct(tx, context, productId, undefined, true);
}

/** Apply after all target locks have been acquired; report callers only use block. */
export async function applyProductModeration(tx: Tx, context: OperationContext, product: DetailedProduct,
  action: "block" | "unblock", input: ModerationInput) {
  const productId = product.id;
  state(product, [action === "block" ? "ACTIVE" : "BLOCKED"]);
  version(product, input.expectedVersion);
  if (action === "unblock") await completeContent(tx, productId, { allowUnavailableCategory: true });
  const toStatus = action === "block" ? "BLOCKED" : "ACTIVE";
  await tx.product.update({ where: { id: productId }, data: { publicationStatus: toStatus, version: { increment: 1 },
    blockedAt: action === "block" ? new Date() : null, blockedReason: action === "block" ? input.reason : null } });
  const event = await tx.productStatusHistory.create({ data: { productId, fromStatus: product.publicationStatus, toStatus,
    actorUserId: context.actorId, actorType: "ADMIN", reason: input.reason, requestId: context.requestId } });
  const result = await response(tx, productId, true);
  const audit = await tx.adminAuditLog.create({ data: { adminId: context.actorId, action: `PRODUCT_${action.toUpperCase()}`,
    entityType: "PRODUCT", entityId: productId, reason: input.reason, requestId: context.requestId,
    metadata: { before: productDTO(product, await tx.category.findMany()), after: result.product, transitionId: event.id } } });
  await tx.notification.create({ data: { recipientUserId: product.store.ownerId,
    type: action === "block" ? "PRODUCT_BLOCKED" : "PRODUCT_UNBLOCKED", context: "SELLER", entityType: "PRODUCT", entityId: productId,
    title: action === "block" ? "Товар заблоковано" : "Товар відновлено", body: `Товар «${product.name}»: ${input.reason}`,
    actionUrl: `/seller/products/${productId}`, metadata: { productId, transitionId: event.id, status: toStatus },
    deduplicationKey: `PRODUCT:${productId}:${event.id}:${product.store.ownerId}` } });
  return { auditId: audit.id, version: product.version + 1, result };
}

export function moderateProduct(context: OperationContext, productId: string, action: "block" | "unblock", input: ModerationInput) {
  return operation(context, action.toUpperCase(), productId, input, async tx => {
    const product = await lockProductModeration(tx, context, productId);
    return (await applyProductModeration(tx, context, product, action, input)).result;
  });
}

function temporaryText(prefix: string, id: string, reserved: Set<string>) {
  const base = `${prefix}${id}`;
  let candidate = base, suffix = 0;
  while (reserved.has(candidate)) candidate = `${base}_${++suffix}`;
  reserved.add(candidate);
  return candidate;
}

export function putOptions(context: OperationContext, productId: string, input: OptionsInput) {
  return operation(context, "OPTIONS_PUT", productId, input, async tx => {
    const product = await lockProduct(tx, context, productId);
    version(product, input.expectedVersion); requireVariantMode(product);
    const normalizedNames = input.options.map(option => option.name.normalize("NFKC").toLocaleLowerCase("uk"));
    if (new Set(normalizedNames).size !== normalizedNames.length) throw new ApiError(400, "VALIDATION_ERROR", "Назви осей не можуть повторюватися.");
    const optionIds = input.options.flatMap(option => option.id ? [option.id] : []);
    const valueIds = input.options.flatMap(option => option.values.flatMap(value => value.id ? [value.id] : []));
    const canonicalIds = input.options.flatMap(option => option.categoryAttributeId ? [option.categoryAttributeId] : []);
    if (new Set(optionIds).size !== optionIds.length || new Set(valueIds).size !== valueIds.length || new Set(canonicalIds).size !== canonicalIds.length) {
      throw new ApiError(400, "VALIDATION_ERROR", "Ідентифікатори осей, значень та канонічних характеристик не можуть повторюватися.");
    }
    if (optionIds.some(id => !product.options.some(option => option.id === id))) throw missing();
    const referenced = new Set(product.variants.flatMap(variant => variant.optionValues.map(value => value.optionValueId)));
    if (product.variants.length && (input.options.length !== product.options.length ||
      product.options.some(option => !input.options.some(next => next.id === option.id && next.categoryAttributeId === option.categoryAttributeId)))) {
      conflict("VARIANT_CONFIGURATION_LOCKED", "Після створення варіанта склад осей та їхнє канонічне зіставлення незмінні.");
    }
    const definitions = await tx.categoryAttribute.findMany({ where: { categoryId: product.categoryId }, include: { options: true } });
    for (const next of input.options) {
      const old = product.options.find(option => option.id === next.id);
      const definition = definitions.find(attribute => attribute.id === next.categoryAttributeId);
      const existingCanonical = old && old.categoryAttributeId === next.categoryAttributeId;
      if (next.categoryAttributeId && (!definition || !["SELECT", "MULTISELECT"].includes(definition.type) ||
        (!existingCanonical && (definition.status !== "ACTIVE" || !definition.variantable)))) {
        throw new ApiError(400, "VALIDATION_ERROR", "Канонічна вісь має посилатися на активну варіантну характеристику цієї категорії.");
      }
      if (new Set(next.values.map(value => value.value)).size !== next.values.length ||
        new Set(next.values.flatMap(value => value.categoryAttributeOptionId ? [value.categoryAttributeOptionId] : [])).size !==
        next.values.filter(value => value.categoryAttributeOptionId !== null).length) {
        throw new ApiError(400, "VALIDATION_ERROR", "Технічні та канонічні значення в межах осі не можуть повторюватися.");
      }
      if (old?.values.some(value => referenced.has(value.id) && !next.values.some(item => item.id === value.id))) {
        conflict("VARIANT_CONFIGURATION_LOCKED", "Не можна видалити значення, яке використовується варіантом.");
      }
      for (const value of next.values) {
        const previous = old?.values.find(row => row.id === value.id);
        if (value.id && !previous) throw missing();
        if (previous && referenced.has(previous.id) && (previous.value !== value.value ||
          previous.categoryAttributeOptionId !== value.categoryAttributeOptionId)) {
          conflict("VARIANT_CONFIGURATION_LOCKED", "Технічне значення та канонічне зіставлення використаного значення незмінні.");
        }
        if (!next.categoryAttributeId && value.categoryAttributeOptionId !== null) throw new ApiError(400, "VALIDATION_ERROR", "Власна вісь не може мати канонічних значень.");
        if (next.categoryAttributeId) {
          const canonical = definition?.options.find(option => option.id === value.categoryAttributeOptionId);
          const unchanged = existingCanonical && previous && previous.categoryAttributeOptionId === value.categoryAttributeOptionId;
          if (!canonical || (!unchanged && (!canonical.isActive || definition?.status !== "ACTIVE" || !definition.variantable))) {
            throw new ApiError(400, "VALIDATION_ERROR", "Канонічне значення має бути активною опцією відповідної характеристики.");
          }
        }
      }
    }
    const overlaps = product.attributeValues.filter(value => canonicalIds.includes(value.attributeId)).map(value => value.attributeId).sort();
    const replace = [...(input.replaceAttributeIds ?? [])].sort();
    if (new Set(replace).size !== replace.length || replace.length !== overlaps.length || replace.some((id, index) => id !== overlaps[index])) {
      conflict("ATTRIBUTE_VALUE_OVERLAP", "Явно підтвердьте видалення рівно тих звичайних характеристик, які стають осями варіантів.");
    }
    // Vacate unique metadata slots first; referenced technical identities never change.
    const reservedNames = new Set([...product.options.map(option => option.name), ...input.options.map(option => option.name)]);
    for (const old of product.options) {
      if (!optionIds.includes(old.id)) await tx.productOption.delete({ where: { id: old.id } });
      else await tx.productOption.update({ where: { id: old.id }, data: { name: temporaryText("__option_", old.id, reservedNames),
        ...(!product.variants.length ? { categoryAttributeId: null } : {}) } });
    }
    for (let position = 0; position < input.options.length; position++) {
      const next = input.options[position]!;
      const old = product.options.find(option => option.id === next.id);
      const option = old ? await tx.productOption.update({ where: { id: old.id }, data: {
        name: next.name, position, categoryAttributeId: next.categoryAttributeId } }) : await tx.productOption.create({ data: {
        productId, name: next.name, position, categoryAttributeId: next.categoryAttributeId } });
      const reservedValues = new Set([...(old?.values.map(value => value.value) ?? []), ...next.values.map(value => value.value)]);
      for (const value of old?.values ?? []) {
        if (!next.values.some(item => item.id === value.id)) await tx.productOptionValue.delete({ where: { id: value.id } });
        else if (!referenced.has(value.id)) await tx.productOptionValue.update({ where: { id: value.id }, data: {
          value: temporaryText("__value_", value.id, reservedValues), categoryAttributeOptionId: null } });
      }
      for (let valuePosition = 0; valuePosition < next.values.length; valuePosition++) {
        const value = next.values[valuePosition]!;
        const data = { label: value.label, value: value.value, categoryAttributeOptionId: value.categoryAttributeOptionId, position: valuePosition };
        if (value.id) await tx.productOptionValue.update({ where: { id: value.id }, data });
        else await tx.productOptionValue.create({ data: { ...data, productOptionId: option.id } });
      }
    }
    if (replace.length) await tx.productAttributeValue.deleteMany({ where: { productId, attributeId: { in: replace } } });
    if (product.publicationStatus === "ACTIVE") await completeContent(tx, productId, { allowUnavailableCategory: true, allowInactiveOptions: true });
    await tx.product.update({ where: { id: productId }, data: { version: { increment: 1 } } });
    return response(tx, productId);
  });
}

async function uniqueVariantSku(tx: Tx, product: Product, sku: string, variantId?: string) {
  const used = await tx.skuRegistry.findUnique({ where: { storeId_sku: { storeId: product.storeId, sku } } });
  if (used && used.variantId !== variantId) conflict("SKU_ALREADY_EXISTS", "Цей SKU вже використовується в магазині.");
}

export function createVariant(context: OperationContext, productId: string, input: VariantCreateInput) {
  return operation(context, "VARIANT_CREATE", productId, input, async (tx, recordId) => {
    const product = await lockProduct(tx, context, productId);
    version(product, input.expectedVersion); requireVariantMode(product);
    if (product.variants.length >= 100) conflict("VARIANT_LIMIT_REACHED", "Товар може мати щонайбільше 100 варіантів, включно з вимкненими.");
    const selected = selectedValues(product, input.optionValueIds, true);
    const key = combinationKey(input.optionValueIds);
    if (product.variants.some(variant => variant.combinationKey === key)) conflict("VARIANT_COMBINATION_EXISTS", "Такий варіант уже існує. Відредагуйте або активуйте його.");
    const prices = { priceOverrideMinor: input.priceOverrideMinor === null ? null : BigInt(input.priceOverrideMinor),
      salePriceOverrideMinor: input.salePriceOverrideMinor === null ? null : BigInt(input.salePriceOverrideMinor) };
    if (!validVariantPrices(product, prices)) conflict("VARIANT_PRICE_CONFLICT", "Акційна ціна варіанта має бути нижчою за його звичайну ціну.");
    await uniqueVariantSku(tx, product, input.sku);
    const variant = await tx.productVariant.create({ data: { productId, storeId: product.storeId, combinationKey: key,
      ...prices, stockQuantity: input.initialStockQuantity, isActive: true } });
    await tx.skuRegistry.create({ data: { storeId: product.storeId, variantId: variant.id, sku: input.sku } });
    await tx.productVariantOptionValue.createMany({ data: selected.map(({ option, value }) => ({ variantId: variant.id, productOptionId: option.id, optionValueId: value.id })) });
    await tx.inventoryMovement.create({ data: { storeId: product.storeId, variantId: variant.id, reason: "INITIAL_STOCK",
      quantityBefore: 0, quantityDelta: input.initialStockQuantity, quantityAfter: input.initialStockQuantity,
      actorUserId: context.actorId, operationKey: `variant-initial:${recordId}`, metadata: { reasonText: "Початковий залишок", requestId: context.requestId, skuSnapshot: input.sku } } });
    await tx.product.update({ where: { id: productId }, data: { version: { increment: 1 } } });
    return response(tx, productId);
  }, 201);
}

export function patchVariant(context: OperationContext, productId: string, variantId: string, input: VariantPatchInput) {
  return operation(context, "VARIANT_PATCH", productId, { variantId, ...input }, async tx => {
    const product = await lockProduct(tx, context, productId);
    version(product, input.expectedVersion); requireVariantMode(product);
    const variant = product.variants.find(row => row.id === variantId);
    if (!variant) throw missing();
    const prices = { priceOverrideMinor: input.priceOverrideMinor === undefined ? variant.priceOverrideMinor : input.priceOverrideMinor === null ? null : BigInt(input.priceOverrideMinor),
      salePriceOverrideMinor: input.salePriceOverrideMinor === undefined ? variant.salePriceOverrideMinor : input.salePriceOverrideMinor === null ? null : BigInt(input.salePriceOverrideMinor) };
    if (!validVariantPrices(product, prices)) conflict("VARIANT_PRICE_CONFLICT", "Акційна ціна варіанта має бути нижчою за його звичайну ціну.");
    if (input.sku !== undefined) {
      await uniqueVariantSku(tx, product, input.sku, variantId);
      await tx.skuRegistry.update({ where: { variantId }, data: { sku: input.sku } });
    }
    await tx.productVariant.update({ where: { id: variantId }, data: prices });
    await tx.product.update({ where: { id: productId }, data: { version: { increment: 1 } } });
    return response(tx, productId);
  });
}

export function variantAction(context: OperationContext, productId: string, variantId: string, activate: boolean, input: ActionInput) {
  return operation(context, activate ? "VARIANT_ACTIVATE" : "VARIANT_DEACTIVATE", productId, { variantId, ...input }, async tx => {
    const product = await lockProduct(tx, context, productId);
    version(product, input.expectedVersion); requireVariantMode(product);
    const variant = product.variants.find(row => row.id === variantId);
    if (!variant) throw missing();
    if (variant.isActive === activate) conflict("STATUS_CONFLICT", "Варіант уже має вибраний стан.");
    if (!activate && product.publicationStatus === "ACTIVE" && product.variants.filter(row => row.isActive).length === 1) {
      conflict("VARIANT_OPTIONS_INCOMPLETE", "Спочатку архівуйте товар, перш ніж вимкнути останній активний варіант.");
    }
    await tx.productVariant.update({ where: { id: variantId }, data: { isActive: activate } });
    await tx.product.update({ where: { id: productId }, data: { version: { increment: 1 } } });
    return response(tx, productId);
  });
}

export function changeMode(context: OperationContext, productId: string, input: ModeInput) {
  return operation(context, "MODE_CHANGE", productId, input, async (tx, recordId) => {
    const product = await lockProduct(tx, context, productId);
    version(product, input.expectedVersion);
    if (product.hasVariants === (input.mode === "VARIANTS")) conflict("STATUS_CONFLICT", "Товар уже має вибраний режим.");
    const transition = modeTransition(product);
    if (!transition.allowed) conflict("PRODUCT_MODE_CHANGE_NOT_ALLOWED", transition.reason!);
    if (input.mode === "VARIANTS") {
      await tx.skuRegistry.delete({ where: { productId } });
      await tx.product.update({ where: { id: productId }, data: { hasVariants: true, stockQuantity: null, version: { increment: 1 } } });
    } else {
      await uniqueFields(tx, product.storeId, null, undefined, input.sku!);
      await tx.productOption.deleteMany({ where: { productId } });
      await tx.product.update({ where: { id: productId }, data: { hasVariants: false, stockQuantity: 0, version: { increment: 1 } } });
      await tx.skuRegistry.create({ data: { storeId: product.storeId, productId, sku: input.sku! } });
      if (!product._count.inventoryMovements) await tx.inventoryMovement.create({ data: { storeId: product.storeId, productId,
        reason: "INITIAL_STOCK", quantityBefore: 0, quantityDelta: 0, quantityAfter: 0,
        actorUserId: context.actorId, operationKey: `product-mode-initial:${recordId}`, metadata: { reasonText: "Початковий залишок", requestId: context.requestId, skuSnapshot: input.sku! } } });
    }
    return response(tx, productId);
  });
}

export async function getVariantSelection(productId: string, optionValueIds: string[]) {
  return db.$transaction(async tx => {
    const product = await load(tx, productId);
    if (productVisibilityReason(product, await tx.category.findMany())) throw missing();
    selectedValues(product, optionValueIds, false);
    const variant = product.variants.find(row => row.isActive && row.combinationKey === combinationKey(optionValueIds));
    if (!variant) throw missing();
    return { variant: variantDTO(product, variant, false) };
  }, { isolationLevel: "RepeatableRead" });
}

export async function getOptions(actorId: string, productId: string) {
  return db.$transaction(async tx => {
    const product = await load(tx, productId);
    if (product.store.ownerId !== actorId) throw missing();
    return { options: product.options.map(optionDTO), version: product.version };
  }, { isolationLevel: "RepeatableRead" });
}

export async function getVariants(actorId: string, productId: string) {
  return db.$transaction(async tx => {
    const product = await load(tx, productId);
    if (product.store.ownerId !== actorId) throw missing();
    return { variants: product.variants.map(variant => variantDTO(product, variant)), version: product.version };
  }, { isolationLevel: "RepeatableRead" });
}

export function adjustStock(context: OperationContext, input: AdjustmentInput) {
  return operation(context, "STOCK_ADJUST", input.productId ?? null, input, async (tx, recordId) => {
    const target = input.variantId ? await tx.productVariant.findUnique({ where: { id: input.variantId }, select: { productId: true } }) : null;
    const productId = input.productId ?? target?.productId;
    if (!productId) throw missing();
    const product = await lockProduct(tx, context, productId);
    version(product, input.expectedVersion);
    const variant = input.variantId ? product.variants.find(row => row.id === input.variantId) : null;
    if (input.variantId && !variant) throw missing();
    if (product.hasVariants !== Boolean(variant)) throw new ApiError(400, "VALIDATION_ERROR", "Вкажіть одиницю залишку відповідно до режиму товару.");
    const before = variant ? variant.stockQuantity : product.stockQuantity!;
    const after = before + input.quantityDelta;
    if (after < 0) conflict("INSUFFICIENT_STOCK", "Залишок не може бути від’ємним.");
    if (after > 2147483647) conflict("STOCK_LIMIT_EXCEEDED", "Перевищено допустимий залишок.");
    if (variant) await tx.productVariant.update({ where: { id: variant.id }, data: { stockQuantity: after } });
    await tx.product.update({ where: { id: product.id }, data: { ...(!variant ? { stockQuantity: after } : {}), version: { increment: 1 } } });
    const movement = await tx.inventoryMovement.create({ data: { storeId: product.storeId,
      ...(variant ? { variantId: variant.id } : { productId: product.id }), reason: "SELLER_ADJUSTMENT",
      quantityBefore: before, quantityDelta: input.quantityDelta, quantityAfter: after,
      actorUserId: context.actorId, operationKey: `product-adjust:${recordId}`, metadata: { reasonText: input.reason, requestId: context.requestId,
        skuSnapshot: variant ? variant.skuRegistration!.sku : product.skuRegistration!.sku } } });
    await writeStockNotifications(tx, movement.id);
    return response(tx, product.id);
  });
}

export async function inventory(actorId: string, productId: string, input: InventoryHistoryInput) {
  return db.$transaction(async tx => {
    const product = await load(tx, productId);
    if (product.store.ownerId !== actorId) throw missing();
    if (input.variantId && !product.variants.some(variant => variant.id === input.variantId)) throw missing();
    const where: Prisma.InventoryMovementWhereInput = input.variantId ? { variantId: input.variantId } : { OR: [{ productId }, { variant: { productId } }] };
    const rows = await tx.inventoryMovement.findMany({ where, include: { actorUser: { select: { id: true, displayName: true, firstName: true, lastName: true } } },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      skip: (input.page - 1) * input.pageSize, take: input.pageSize });
    const total = await tx.inventoryMovement.count({ where });
    return { items: rows.map(row => ({ id: row.id, reason: row.reason, targetType: row.variantId ? "VARIANT" : "PRODUCT",
      productId, variantId: row.variantId,
      sku: typeof row.metadata === "object" && row.metadata !== null && !Array.isArray(row.metadata)
        && typeof row.metadata.skuSnapshot === "string" ? row.metadata.skuSnapshot : null,
      actor: row.actorUser ? { id: row.actorUser.id, displayName: row.actorUser.displayName ?? `${row.actorUser.firstName} ${row.actorUser.lastName}` } : null,
      operationKey: row.operationKey, metadata: row.metadata,
      reasonText: typeof row.metadata === "object" && row.metadata !== null && !Array.isArray(row.metadata)
        && typeof row.metadata.reasonText === "string" ? row.metadata.reasonText : null,
      quantityBefore: row.quantityBefore, quantityDelta: row.quantityDelta, quantityAfter: row.quantityAfter, createdAt: row.createdAt.toISOString() })),
      pagination: { ...inputPagination(input), total, totalPages: Math.ceil(total / input.pageSize) } };
  }, { isolationLevel: "RepeatableRead" });
}

export async function listInventory(actorId: string, input: InventoryListInput) {
  return db.$transaction(async tx => {
    const store = await tx.store.findUnique({ where: { ownerId: actorId }, select: { id: true, lowStockThreshold: true } });
    if (!store) throw missing();
    // The UNION remains in PostgreSQL; paging never loads a seller's catalog into memory.
    const units = Prisma.sql`
      SELECT p."id" AS "productId", NULL::uuid AS "variantId", p."name" AS "productName", NULL::text AS "variantLabel",
        s."sku", p."stockQuantity", true AS "isActive", p."publicationStatus"::text AS "publicationStatus"
      FROM "Product" p JOIN "SkuRegistry" s ON s."productId" = p."id"
      WHERE p."storeId" = ${store.id}::uuid AND NOT p."hasVariants"
      UNION ALL
      SELECT p."id", v."id", p."name",
        (SELECT string_agg(po."name" || ': ' || ov."label", ', ' ORDER BY po."position", po."id")
          FROM "ProductVariantOptionValue" vv JOIN "ProductOptionValue" ov ON ov."id" = vv."optionValueId"
          JOIN "ProductOption" po ON po."id" = vv."productOptionId" WHERE vv."variantId" = v."id"),
        s."sku", v."stockQuantity", v."isActive", p."publicationStatus"::text
      FROM "ProductVariant" v JOIN "Product" p ON p."id" = v."productId" JOIN "SkuRegistry" s ON s."variantId" = v."id"
      WHERE v."storeId" = ${store.id}::uuid`;
    const search = input.search ? `%${input.search.replace(/[\\%_]/g, value => `\\${value}`)}%` : null;
    const filters = Prisma.sql`WHERE (${input.includeInactive} OR u."isActive")
      AND (${search}::text IS NULL OR u."productName" ILIKE ${search} OR u."sku" ILIKE ${search})
      AND (${input.stockState} = 'ALL' OR (${input.stockState} = 'OUT' AND u."stockQuantity" = 0)
        OR (${input.stockState} = 'LOW' AND u."stockQuantity" > 0 AND u."stockQuantity" <= ${store.lowStockThreshold}))`;
    type Unit = { productId: string; variantId: string | null; productName: string; variantLabel: string | null;
      sku: string; stockQuantity: number; isActive: boolean; publicationStatus: string };
    const rows = await tx.$queryRaw<Unit[]>(Prisma.sql`SELECT u.* FROM (${units}) u ${filters}
      ORDER BY u."productName", u."productId", u."variantId" NULLS FIRST
      LIMIT ${input.pageSize} OFFSET ${(input.page - 1) * input.pageSize}`);
    const count = await tx.$queryRaw<{ total: bigint }[]>(Prisma.sql`SELECT count(*) AS total FROM (${units}) u ${filters}`);
    const total = Number(count[0]!.total);
    return { items: rows.map(row => ({ ...row, lowStockThreshold: store.lowStockThreshold })),
      pagination: { ...inputPagination(input), total, totalPages: Math.ceil(total / input.pageSize) } };
  }, { isolationLevel: "RepeatableRead" });
}

async function finishImageMutation(tx: Tx, product: DetailedProduct) {
  if (product.publicationStatus === "ACTIVE") await completeContent(tx, product.id, { allowUnavailableCategory: true, allowInactiveOptions: true });
  await tx.product.update({ where: { id: product.id }, data: { version: { increment: 1 } } });
  return response(tx, product.id);
}

export function attachImage(context: OperationContext, productId: string, input: AttachInput) {
  return operation(context, "IMAGE_ATTACH", productId, input, async tx => {
    const product = await lockProduct(tx, context, productId);
    version(product, input.expectedVersion);
    if (product.images.length >= 10) conflict("IMAGE_LIMIT_REACHED", "Товар може мати щонайбільше 10 зображень.");
    await tx.$queryRaw`SELECT "id" FROM "UploadedFile" WHERE "id" = ${input.uploadId}::uuid FOR UPDATE`;
    const file = await tx.uploadedFile.findUnique({ where: { id: input.uploadId } });
    if (!file || file.deletedAt || file.ownerUserId !== context.actorId || file.productId !== productId || file.purpose !== "PRODUCT") throw missing();
    if (product.images.some(image => image.uploadedFileId === file.id)) conflict("IMAGE_ALREADY_ATTACHED", "Це зображення вже прикріплене.");
    await tx.productImage.create({ data: { productId, uploadedFileId: file.id, storageKey: file.storageKey,
      url: `/api/v1/media/${file.id}`, altText: input.altText ?? null,
      position: product.images.length ? Math.max(...product.images.map(image => image.position)) + 1 : 0,
      isPrimary: !product.images.some(image => image.isPrimary) } });
    return finishImageMutation(tx, product);
  });
}

async function normalizeImages(tx: Tx, productId: string, imageIds: string[], primaryImageId: string | null) {
  const current = await tx.productImage.findMany({ where: { productId }, select: { id: true, position: true } });
  const used = new Set(current.map(image => image.position));
  let temporary = current.length;
  for (const id of imageIds) {
    while (used.has(temporary)) temporary++;
    await tx.productImage.update({ where: { id }, data: { position: temporary, isPrimary: false } });
    used.add(temporary++);
  }
  for (let position = 0; position < imageIds.length; position++) {
    const id = imageIds[position]!;
    await tx.productImage.update({ where: { id }, data: { position, isPrimary: id === primaryImageId } });
  }
}

export function orderImages(context: OperationContext, productId: string, input: OrderInput) {
  return operation(context, "IMAGE_ORDER", productId, input, async tx => {
    const product = await lockProduct(tx, context, productId);
    version(product, input.expectedVersion);
    if (input.imageIds.length !== product.images.length || new Set(input.imageIds).size !== input.imageIds.length
      || input.imageIds.some(id => !product.images.some(image => image.id === id))
      || (input.imageIds.length ? !input.primaryImageId || !input.imageIds.includes(input.primaryImageId) : input.primaryImageId !== null)) {
      conflict("IMAGE_ORDER_INVALID", "Передайте всі фото товару рівно один раз і виберіть головне.");
    }
    await normalizeImages(tx, productId, input.imageIds, input.primaryImageId);
    return finishImageMutation(tx, product);
  });
}

export function patchImage(context: OperationContext, productId: string, imageId: string, input: ImagePatchInput) {
  return operation(context, "IMAGE_PATCH", productId, { imageId, ...input }, async tx => {
    const product = await lockProduct(tx, context, productId);
    version(product, input.expectedVersion);
    if (!product.images.some(image => image.id === imageId)) throw missing();
    await tx.productImage.update({ where: { id: imageId }, data: { altText: input.altText } });
    return finishImageMutation(tx, product);
  });
}

export function deleteImage(context: OperationContext, productId: string, imageId: string, input: ActionInput) {
  return operation(context, "IMAGE_DELETE", productId, { imageId, ...input }, async tx => {
    const product = await lockProduct(tx, context, productId);
    version(product, input.expectedVersion);
    const image = product.images.find(row => row.id === imageId);
    if (!image) throw missing();
    if (product.publicationStatus === "ACTIVE" && product.images.length === 1) conflict("IMAGE_REQUIRED", "Активний товар повинен мати фото.");
    await tx.productImage.delete({ where: { id: imageId } });
    const remaining = product.images.filter(row => row.id !== imageId);
    await normalizeImages(tx, productId, remaining.map(row => row.id), remaining.find(row => row.isPrimary)?.id ?? remaining[0]?.id ?? null);
    return finishImageMutation(tx, product);
  });
}
