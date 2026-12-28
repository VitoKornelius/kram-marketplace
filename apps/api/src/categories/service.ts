import { Prisma } from "../generated/prisma/client.js";
import { db } from "../db.js";
import { ApiError } from "../errors.js";
import { runIdempotentOperation } from "../common/idempotency.js";
import { activeAncestors, conflict, missingCategory, requireVisibleLeaf, subtree } from "./tree.js";
import { adminAttributeDTO, adminCategoryDTO, adminOptionDTO, attributeInclude, attributeOrder,
  categoryInclude, categoryTree, publicAttributeDTO, publicCategoryDTO, type CategoryWithUsage } from "./dto.js";
import type { ActionInput, CreateAttributeInput, CreateCategoryInput, CreateOptionInput, PatchAttributeInput,
  PatchCategoryInput, PatchOptionInput, StatusAction } from "./validation.js";

export type MutationContext = { actorId: string; key: string; requestId: string };
type Tx = Prisma.TransactionClient;
type Result = { status: number; body: unknown };
const duplicateCategory = () => conflict("CATEGORY_SLUG_EXISTS", "Ця адреса категорії вже зайнята серед сусідніх категорій.");
const duplicateAttribute = () => conflict("ATTRIBUTE_SLUG_EXISTS", "Така адреса характеристики вже існує в категорії.");
const duplicateOption = () => conflict("OPTION_VALUE_EXISTS", "Таке значення вже існує у характеристиці.");

async function prepareMutation(tx: Tx, actorId: string) {
  await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${actorId}::uuid FOR NO KEY UPDATE`;
  const actor = await tx.user.findUnique({ where: { id: actorId }, select: { status: true, role: true } });
  if (!actor) throw new ApiError(401, "AUTH_REQUIRED", "Увійдіть до облікового запису.");
  if (actor.status !== "ACTIVE") throw new ApiError(403, "ACCOUNT_BLOCKED", "Обліковий запис заблоковано.");
  if (actor.role !== "ADMIN") throw new ApiError(403, "FORBIDDEN", "Недостатньо прав для цієї дії.");
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(42004, 1)`;
  // The bounded V1 catalog uses one global write order. Future Product writers
  // must lock their Category before checking its leaf/status/schema state.
  await tx.$queryRaw`SELECT "id" FROM "Category" ORDER BY "id" FOR UPDATE`;
  return tx.category.findMany({ include: categoryInclude });
}

function mutation(context: MutationContext, action: string, payload: object,
  execute: (tx: Tx, rows: CategoryWithUsage[]) => Promise<Result>,
  unique?: () => never, inUseCode?: string) {
  return runIdempotentOperation({ actorUserId: context.actorId, scope: action, key: context.key,
    payload, requestId: context.requestId, execute: async tx => {
      const rows = await prepareMutation(tx, context.actorId);
      try { return await execute(tx, rows); }
      catch (error) {
        // The shared helper rolls back its business savepoint before persisting
        // this refusal, including when PostgreSQL has aborted the statement.
        if (error instanceof Prisma.PrismaClientKnownRequestError) {
          if (error.code === "P2002" && unique) unique();
          if (error.code === "P2003" && inUseCode) conflict(inUseCode, "Цей елемент уже використовується. Його можна деактивувати.");
        }
        throw error;
      }
    } });
}

function target(rows: CategoryWithUsage[], id: string) {
  const row = rows.find(item => item.id === id);
  if (!row) throw missingCategory();
  return row;
}
function checkVersion(row: CategoryWithUsage, expectedVersion: number) {
  if (row.version !== expectedVersion) conflict("VERSION_CONFLICT", "Категорію або її характеристики вже змінено. Оновіть сторінку.");
}
function activeCategory(row: CategoryWithUsage, rows: CategoryWithUsage[]) {
  if (row.status !== "ACTIVE" || !activeAncestors(row, rows)) conflict("CATEGORY_INACTIVE", "Спершу активуйте категорію та її батьківські категорії.");
}
function activeLeaf(row: CategoryWithUsage, rows: CategoryWithUsage[]) {
  activeCategory(row, rows);
  if (row._count.children) conflict("CATEGORY_NOT_LEAF", "Характеристики можна додавати лише до кінцевої категорії без підкатегорій.");
}
function acceptsChild(row: CategoryWithUsage) {
  if (row._count.products || row._count.attributes) conflict("CATEGORY_HAS_SCHEMA", "Категорія з товарами або характеристиками не може отримати підкатегорію.");
}
async function categoryDTO(tx: Tx, id: string) {
  const row = await tx.category.findUnique({ where: { id }, include: categoryInclude });
  if (!row) throw missingCategory();
  return adminCategoryDTO(row);
}
async function bump(tx: Tx, ids: (string | null)[]) {
  const unique = [...new Set(ids.filter((id): id is string => id !== null))];
  if (unique.length) await tx.category.updateMany({ where: { id: { in: unique } }, data: { version: { increment: 1 } } });
}
async function audit(tx: Tx, context: MutationContext, action: string, entityType: string, entityId: string,
  reason: string, categoryId: string, before: unknown, after: unknown, affectedIds: string[], extras: object = {}) {
  const metadata = JSON.parse(JSON.stringify({ before, after, categoryId, affectedIds: [...new Set(affectedIds)], ...extras })) as Prisma.InputJsonValue;
  await tx.adminAuditLog.create({ data: { adminId: context.actorId, action, entityType, entityId,
    reason, requestId: context.requestId, metadata } });
}
async function requireNoPublishedProducts(tx: Tx, categoryId: string) {
  if (await tx.product.count({ where: { categoryId, publicationStatus: "ACTIVE" } })) {
    conflict("SCHEMA_REQUIRES_MIGRATION", "У категорії є опубліковані товари. Обов’язкову характеристику можна додати після окремого узгодженого оновлення їхніх даних.");
  }
}
async function attribute(tx: Tx, categoryId: string, attributeId: string) {
  await tx.$queryRaw`SELECT "id" FROM "CategoryAttribute" WHERE "id" = ${attributeId}::uuid AND "categoryId" = ${categoryId}::uuid FOR UPDATE`;
  const row = await tx.categoryAttribute.findFirst({ where: { id: attributeId, categoryId }, include: attributeInclude });
  if (!row) throw missingCategory();
  return row;
}
async function option(tx: Tx, attributeId: string, optionId: string) {
  await tx.$queryRaw`SELECT "id" FROM "CategoryAttributeOption" WHERE "id" = ${optionId}::uuid AND "attributeId" = ${attributeId}::uuid FOR UPDATE`;
  const row = await tx.categoryAttributeOption.findFirst({ where: { id: optionId, attributeId }, include: {
    _count: { select: { productSelections: true, productOptionValues: true } },
  } });
  if (!row) throw missingCategory();
  return row;
}
function selectable(type: string) {
  if (type !== "SELECT" && type !== "MULTISELECT") conflict("ATTRIBUTE_NOT_SELECTABLE", "Ця характеристика не підтримує список значень.");
}
function validFlags(type: string, filterable: boolean, variantable: boolean) {
  if (variantable && type !== "SELECT" && type !== "MULTISELECT") {
    throw new ApiError(400, "VALIDATION_ERROR", "Варіанти доступні лише для характеристик зі списком значень.");
  }
}

export async function getPublicTree() {
  return db.$transaction(async tx => ({ items: categoryTree(await tx.category.findMany({ include: categoryInclude }), false) }),
    { isolationLevel: "RepeatableRead" });
}
export async function getAdminTree() {
  return db.$transaction(async tx => ({ items: categoryTree(await tx.category.findMany({ include: categoryInclude }), true) }),
    { isolationLevel: "RepeatableRead" });
}
export async function getPublicSchema(categoryId: string) {
  return db.$transaction(async tx => {
    const rows = await tx.category.findMany({ include: categoryInclude });
    const category = requireVisibleLeaf(categoryId, rows);
    const attributes = await tx.categoryAttribute.findMany({ where: { categoryId, status: "ACTIVE" }, include: attributeInclude, orderBy: attributeOrder });
    return { category: publicCategoryDTO(category), attributes: attributes.map(publicAttributeDTO) };
  }, { isolationLevel: "RepeatableRead" });
}
export async function getAdminAttributes(categoryId: string) {
  return db.$transaction(async tx => {
    const category = await categoryDTO(tx, categoryId);
    const attributes = await tx.categoryAttribute.findMany({ where: { categoryId }, include: attributeInclude, orderBy: attributeOrder });
    return { category, attributes: attributes.map(adminAttributeDTO) };
  }, { isolationLevel: "RepeatableRead" });
}

export function createCategory(context: MutationContext, input: CreateCategoryInput) {
  return mutation(context, "CATEGORY_CREATE", input, async (tx, rows) => {
    const parent = input.parentId ? target(rows, input.parentId) : null;
    if (parent) {
      if (parent.status !== "ACTIVE" || !activeAncestors(parent, rows)) conflict("CATEGORY_PARENT_INACTIVE", "Батьківська категорія та її предки мають бути активними.");
      acceptsChild(parent);
    }
    const path = parent ? `${parent.path}/${input.slug}` : input.slug;
    if (path.split("/").length > 16) conflict("CATEGORY_DEPTH_EXCEEDED", "Дерево категорій може містити щонайбільше 16 рівнів.");
    if (rows.some(row => (row.parentId === input.parentId && row.slug === input.slug) || row.path === path)) duplicateCategory();
    const created = await tx.category.create({ data: { name: input.name, slug: input.slug, parentId: input.parentId, sortOrder: input.sortOrder, path, status: "ACTIVE" } });
    await bump(tx, [input.parentId]);
    const after = await categoryDTO(tx, created.id);
    await audit(tx, context, "CATEGORY_CREATE", "CATEGORY", created.id, input.reason, created.id, null, after,
      [created.id, ...(input.parentId ? [input.parentId] : [])]);
    return { status: 201, body: { data: { category: after } } };
  }, duplicateCategory);
}

export function patchCategory(context: MutationContext, categoryId: string, input: PatchCategoryInput) {
  return mutation(context, "CATEGORY_UPDATE", { categoryId, ...input }, async (tx, rows) => {
    const current = target(rows, categoryId);
    checkVersion(current, input.expectedVersion);
    const descendants = subtree(categoryId, rows);
    const ids = new Set(descendants.map(row => row.id));
    const parentId = input.parentId === undefined ? current.parentId : input.parentId;
    if (parentId && ids.has(parentId)) conflict("CATEGORY_CYCLE", "Категорію не можна перемістити до себе або до власної підкатегорії.");
    const parent = parentId ? target(rows, parentId) : null;
    if (parentId !== current.parentId && parent) {
      acceptsChild(parent);
      if (descendants.some(row => row.status === "ACTIVE") && (parent.status !== "ACTIVE" || !activeAncestors(parent, rows))) {
        conflict("CATEGORY_PARENT_INACTIVE", "Активне піддерево можна перемістити лише під активних предків.");
      }
    }
    const slug = input.slug ?? current.slug;
    if (rows.some(row => row.id !== categoryId && row.parentId === parentId && row.slug === slug)) duplicateCategory();
    const paths = new Map<string, string>();
    for (const row of descendants) {
      const path = row.id === categoryId ? (parent ? `${parent.path}/${slug}` : slug) : `${paths.get(row.parentId!)!}/${row.slug}`;
      if (path.split("/").length > 16) conflict("CATEGORY_DEPTH_EXCEEDED", "Після переміщення піддерево перевищило б 16 рівнів.");
      paths.set(row.id, path);
    }
    const nextPaths = new Set(paths.values());
    if (rows.some(row => !ids.has(row.id) && nextPaths.has(row.path))) duplicateCategory();
    const affected = [categoryId];
    for (const row of descendants) {
      const path = paths.get(row.id)!;
      if (row.id === categoryId) {
        await tx.category.update({ where: { id: row.id }, data: { name: input.name ?? current.name, slug, parentId,
          sortOrder: input.sortOrder ?? current.sortOrder, path, version: { increment: 1 } } });
      } else if (path !== row.path) {
        await tx.category.update({ where: { id: row.id }, data: { path, version: { increment: 1 } } });
        affected.push(row.id);
      }
    }
    if (parentId !== current.parentId) {
      const parents = [current.parentId, parentId].filter((id): id is string => id !== null);
      await bump(tx, parents);
      affected.push(...parents);
    }
    const after = await categoryDTO(tx, categoryId);
    const affectedAfter = await tx.category.findMany({ where: { id: { in: affected } }, include: categoryInclude });
    await audit(tx, context, "CATEGORY_UPDATE", "CATEGORY", categoryId, input.reason, categoryId, adminCategoryDTO(current), after, affected,
      { affectedBefore: rows.filter(row => affected.includes(row.id)).map(adminCategoryDTO), affectedAfter: affectedAfter.map(adminCategoryDTO) });
    return { status: 200, body: { data: { category: after } } };
  }, duplicateCategory);
}

export function setCategoryStatus(context: MutationContext, categoryId: string, action: StatusAction, input: ActionInput) {
  const actionName = `CATEGORY_${action.toUpperCase()}`;
  return mutation(context, actionName, { categoryId, ...input }, async (tx, rows) => {
    const current = target(rows, categoryId);
    checkVersion(current, input.expectedVersion);
    const status = action === "activate" ? "ACTIVE" : "INACTIVE";
    if (current.status === status) conflict("STATUS_CONFLICT", "Категорія вже має цей стан. Оновіть сторінку.");
    if (action === "activate" && !activeAncestors(current, rows)) conflict("CATEGORY_PARENT_INACTIVE", "Спершу активуйте всі батьківські категорії.");
    const affected = (action === "activate" ? [current] : subtree(categoryId, rows)).filter(row => row.status !== status);
    await tx.category.updateMany({ where: { id: { in: affected.map(row => row.id) } }, data: { status, version: { increment: 1 } } });
    const after = await categoryDTO(tx, categoryId);
    await audit(tx, context, actionName, "CATEGORY", categoryId, input.reason, categoryId, adminCategoryDTO(current), after,
      affected.map(row => row.id), { affectedBefore: affected.map(adminCategoryDTO),
        affectedAfter: (await tx.category.findMany({ where: { id: { in: affected.map(row => row.id) } }, include: categoryInclude })).map(adminCategoryDTO) });
    return { status: 200, body: { data: { category: after } } };
  });
}

export function deleteCategory(context: MutationContext, categoryId: string, input: ActionInput) {
  return mutation(context, "CATEGORY_DELETE", { categoryId, ...input }, async (tx, rows) => {
    const current = target(rows, categoryId);
    checkVersion(current, input.expectedVersion);
    if (Object.values(current._count).some(count => count > 0)) conflict("CATEGORY_IN_USE", "Категорія містить підкатегорії, характеристики або пов’язані дані. Її можна деактивувати.");
    await tx.category.delete({ where: { id: categoryId } });
    await bump(tx, [current.parentId]);
    await audit(tx, context, "CATEGORY_DELETE", "CATEGORY", categoryId, input.reason, categoryId, adminCategoryDTO(current), null,
      [categoryId, ...(current.parentId ? [current.parentId] : [])]);
    return { status: 204, body: null };
  }, undefined, "CATEGORY_IN_USE");
}

export function createAttribute(context: MutationContext, categoryId: string, input: CreateAttributeInput) {
  return mutation(context, "ATTRIBUTE_CREATE", { categoryId, ...input }, async (tx, rows) => {
    const category = target(rows, categoryId);
    checkVersion(category, input.expectedVersion);
    activeLeaf(category, rows);
    validFlags(input.type, input.filterable, input.variantable);
    if (await tx.categoryAttribute.findFirst({ where: { categoryId, slug: input.slug } })) duplicateAttribute();
    if (input.required) await requireNoPublishedProducts(tx, categoryId);
    const { expectedVersion: _version, reason: _reason, ...fields } = input;
    const created = await tx.categoryAttribute.create({ data: { categoryId, ...fields, status: "ACTIVE" }, include: attributeInclude });
    await bump(tx, [categoryId]);
    const after = adminAttributeDTO(created);
    await audit(tx, context, "ATTRIBUTE_CREATE", "CATEGORY_ATTRIBUTE", created.id, input.reason, categoryId, null, after, [categoryId]);
    return { status: 201, body: { data: { category: await categoryDTO(tx, categoryId), attribute: after } } };
  }, duplicateAttribute);
}

export function patchAttribute(context: MutationContext, categoryId: string, attributeId: string, input: PatchAttributeInput) {
  return mutation(context, "ATTRIBUTE_UPDATE", { categoryId, attributeId, ...input }, async (tx, rows) => {
    const category = target(rows, categoryId), current = await attribute(tx, categoryId, attributeId);
    checkVersion(category, input.expectedVersion);
    const { expectedVersion: _version, reason: _reason, ...fields } = input;
    const next = { ...current, ...fields };
    if (next.type !== current.type && (current.firstUsedAt || current._count.productValues || current._count.productOptions)) {
      conflict("ATTRIBUTE_TYPE_LOCKED", "Тип характеристики після першого використання змінити не можна.");
    }
    if (next.type !== "SELECT" && next.type !== "MULTISELECT" && current.options.length) {
      conflict("ATTRIBUTE_OPTIONS_EXIST", "Спершу видаліть невикористані значення списку; скалярний тип не підтримує опції.");
    }
    if (!next.variantable && current._count.productOptions) conflict("VARIANT_ATTRIBUTE_IN_USE", "Характеристика використовується як вісь варіантів товару.");
    validFlags(next.type, next.filterable, next.variantable);
    if (!current.required && next.required) await requireNoPublishedProducts(tx, categoryId);
    const updated = await tx.categoryAttribute.update({ where: { id: attributeId }, data: fields, include: attributeInclude });
    await bump(tx, [categoryId]);
    const after = adminAttributeDTO(updated);
    await audit(tx, context, "ATTRIBUTE_UPDATE", "CATEGORY_ATTRIBUTE", attributeId, input.reason, categoryId, adminAttributeDTO(current), after, [categoryId]);
    return { status: 200, body: { data: { category: await categoryDTO(tx, categoryId), attribute: after } } };
  }, duplicateAttribute);
}

export function setAttributeStatus(context: MutationContext, categoryId: string, attributeId: string, action: StatusAction, input: ActionInput) {
  const actionName = `ATTRIBUTE_${action.toUpperCase()}`;
  return mutation(context, actionName, { categoryId, attributeId, ...input }, async (tx, rows) => {
    const category = target(rows, categoryId), current = await attribute(tx, categoryId, attributeId);
    checkVersion(category, input.expectedVersion);
    const status = action === "activate" ? "ACTIVE" : "INACTIVE";
    if (current.status === status) conflict("STATUS_CONFLICT", "Характеристика вже має цей стан. Оновіть сторінку.");
    if (action === "activate") {
      activeCategory(category, rows);
      if (current.required) await requireNoPublishedProducts(tx, categoryId);
    }
    const updated = await tx.categoryAttribute.update({ where: { id: attributeId }, data: { status }, include: attributeInclude });
    await bump(tx, [categoryId]);
    const after = adminAttributeDTO(updated);
    await audit(tx, context, actionName, "CATEGORY_ATTRIBUTE", attributeId, input.reason, categoryId, adminAttributeDTO(current), after, [categoryId]);
    return { status: 200, body: { data: { category: await categoryDTO(tx, categoryId), attribute: after } } };
  });
}

export function deleteAttribute(context: MutationContext, categoryId: string, attributeId: string, input: ActionInput) {
  return mutation(context, "ATTRIBUTE_DELETE", { categoryId, attributeId, ...input }, async (tx, rows) => {
    const category = target(rows, categoryId), current = await attribute(tx, categoryId, attributeId);
    checkVersion(category, input.expectedVersion);
    if (current.firstUsedAt || current._count.productValues || current._count.productOptions || current.options.length) {
      conflict("ATTRIBUTE_IN_USE", "Характеристика вже використовувалась або має опції. Її можна деактивувати.");
    }
    await tx.categoryAttribute.delete({ where: { id: attributeId } });
    await bump(tx, [categoryId]);
    await audit(tx, context, "ATTRIBUTE_DELETE", "CATEGORY_ATTRIBUTE", attributeId, input.reason, categoryId, adminAttributeDTO(current), null, [categoryId]);
    return { status: 204, body: null };
  }, undefined, "ATTRIBUTE_IN_USE");
}

export function createOption(context: MutationContext, categoryId: string, attributeId: string, input: CreateOptionInput) {
  return mutation(context, "ATTRIBUTE_OPTION_CREATE", { categoryId, attributeId, ...input }, async (tx, rows) => {
    const category = target(rows, categoryId), current = await attribute(tx, categoryId, attributeId);
    checkVersion(category, input.expectedVersion);
    activeLeaf(category, rows);
    if (current.status !== "ACTIVE") conflict("ATTRIBUTE_INACTIVE", "Спершу активуйте характеристику.");
    selectable(current.type);
    if (current.options.some(row => row.value === input.value)) duplicateOption();
    const created = await tx.categoryAttributeOption.create({ data: { attributeId, label: input.label, value: input.value, sortOrder: input.sortOrder, isActive: true },
      include: { _count: { select: { productSelections: true, productOptionValues: true } } } });
    await bump(tx, [categoryId]);
    const after = adminOptionDTO(created);
    await audit(tx, context, "ATTRIBUTE_OPTION_CREATE", "CATEGORY_ATTRIBUTE_OPTION", created.id, input.reason, categoryId, null, after, [categoryId], { attributeId });
    return { status: 201, body: { data: { category: await categoryDTO(tx, categoryId), attribute: adminAttributeDTO(await attribute(tx, categoryId, attributeId)), option: after } } };
  }, duplicateOption);
}

export function patchOption(context: MutationContext, categoryId: string, attributeId: string, optionId: string, input: PatchOptionInput) {
  return mutation(context, "ATTRIBUTE_OPTION_UPDATE", { categoryId, attributeId, optionId, ...input }, async (tx, rows) => {
    const category = target(rows, categoryId);
    await attribute(tx, categoryId, attributeId);
    const current = await option(tx, attributeId, optionId);
    checkVersion(category, input.expectedVersion);
    const { expectedVersion: _version, reason: _reason, ...fields } = input;
    const updated = await tx.categoryAttributeOption.update({ where: { id: optionId }, data: fields,
      include: { _count: { select: { productSelections: true, productOptionValues: true } } } });
    await bump(tx, [categoryId]);
    const after = adminOptionDTO(updated);
    await audit(tx, context, "ATTRIBUTE_OPTION_UPDATE", "CATEGORY_ATTRIBUTE_OPTION", optionId, input.reason, categoryId, adminOptionDTO(current), after, [categoryId], { attributeId });
    return { status: 200, body: { data: { category: await categoryDTO(tx, categoryId), attribute: adminAttributeDTO(await attribute(tx, categoryId, attributeId)), option: after } } };
  }, duplicateOption);
}

export function setOptionStatus(context: MutationContext, categoryId: string, attributeId: string, optionId: string, action: StatusAction, input: ActionInput) {
  const actionName = `ATTRIBUTE_OPTION_${action.toUpperCase()}`;
  return mutation(context, actionName, { categoryId, attributeId, optionId, ...input }, async (tx, rows) => {
    const category = target(rows, categoryId), parent = await attribute(tx, categoryId, attributeId), current = await option(tx, attributeId, optionId);
    checkVersion(category, input.expectedVersion);
    const isActive = action === "activate";
    if (current.isActive === isActive) conflict("STATUS_CONFLICT", "Опція вже має цей стан. Оновіть сторінку.");
    if (isActive) {
      activeCategory(category, rows);
      if (parent.status !== "ACTIVE") conflict("ATTRIBUTE_INACTIVE", "Спершу активуйте характеристику.");
      selectable(parent.type);
    }
    const updated = await tx.categoryAttributeOption.update({ where: { id: optionId }, data: { isActive },
      include: { _count: { select: { productSelections: true, productOptionValues: true } } } });
    await bump(tx, [categoryId]);
    const after = adminOptionDTO(updated);
    await audit(tx, context, actionName, "CATEGORY_ATTRIBUTE_OPTION", optionId, input.reason, categoryId, adminOptionDTO(current), after, [categoryId], { attributeId });
    return { status: 200, body: { data: { category: await categoryDTO(tx, categoryId), attribute: adminAttributeDTO(await attribute(tx, categoryId, attributeId)), option: after } } };
  });
}

export function deleteOption(context: MutationContext, categoryId: string, attributeId: string, optionId: string, input: ActionInput) {
  return mutation(context, "ATTRIBUTE_OPTION_DELETE", { categoryId, attributeId, optionId, ...input }, async (tx, rows) => {
    const category = target(rows, categoryId);
    await attribute(tx, categoryId, attributeId);
    const current = await option(tx, attributeId, optionId);
    checkVersion(category, input.expectedVersion);
    if (current._count.productSelections || current._count.productOptionValues) conflict("OPTION_IN_USE", "Опцію використовують товари. Її можна деактивувати.");
    await tx.categoryAttributeOption.delete({ where: { id: optionId } });
    await bump(tx, [categoryId]);
    await audit(tx, context, "ATTRIBUTE_OPTION_DELETE", "CATEGORY_ATTRIBUTE_OPTION", optionId, input.reason, categoryId, adminOptionDTO(current), null, [categoryId], { attributeId });
    return { status: 204, body: null };
  }, undefined, "OPTION_IN_USE");
}
