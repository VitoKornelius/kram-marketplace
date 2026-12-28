import { db } from "../db.js";
import { ApiError } from "../errors.js";
import { runIdempotentOperation } from "../common/idempotency.js";
import type { Prisma, Store, StoreStatus } from "../generated/prisma/client.js";
import { historyDTO, ownerSelect, storeDTO } from "./dto.js";
import { createStoreInput, type CreateStoreInput, type ModerationAction, type ModerateStoreInput,
  type PatchStoreInput, type StoreListInput, type SubmitStoreInput } from "./validation.js";

const historyOrder = [{ createdAt: "asc" }, { id: "asc" }] satisfies Prisma.StoreStatusHistoryOrderByWithRelationInput[];
const missingStore = () => new ApiError(404, "RESOURCE_NOT_FOUND", "Магазин не знайдено.");
const accountBlocked = () => new ApiError(403, "ACCOUNT_BLOCKED", "Обліковий запис заблоковано. Нова діяльність недоступна.");
const duplicateOwner = () => new ApiError(409, "STORE_ALREADY_EXISTS", "Для цього облікового запису магазин уже створено.");
const duplicateSlug = () => new ApiError(409, "SLUG_ALREADY_EXISTS", "Ця адреса магазину вже зайнята. Оберіть іншу.");

function isUniqueViolation(error: unknown) {
  return typeof error === "object" && error !== null && "code" in error && error.code === "P2002";
}

async function lockUsers(tx: Prisma.TransactionClient, actorId: string, ownerId: string, admin = false) {
  const ids = [...new Set([actorId, ownerId])].sort();
  // Serialize status/role changes without conflicting with notification FK reads.
  // User moderation must use this same order, before acquiring any Store lock.
  for (const id of ids) {
    await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${id}::uuid FOR NO KEY UPDATE`;
  }
  const users = await tx.user.findMany({ where: { id: { in: ids } }, select: { id: true, role: true, status: true } });
  const actor = users.find(user => user.id === actorId);
  if (!actor) throw new ApiError(401, "AUTH_REQUIRED", "Увійдіть до облікового запису.");
  if (actor.status !== "ACTIVE") throw accountBlocked();
  if (admin && actor.role !== "ADMIN") throw new ApiError(403, "FORBIDDEN", "Недостатньо прав для цієї дії.");
  const owner = users.find(user => user.id === ownerId);
  if (!owner) throw missingStore();
  return owner;
}

async function lockStore(tx: Prisma.TransactionClient, storeId: string) {
  await tx.$queryRaw`SELECT "id" FROM "Store" WHERE "id" = ${storeId}::uuid FOR UPDATE`;
  const store = await tx.store.findUnique({ where: { id: storeId } });
  if (!store) throw missingStore();
  return store;
}

async function requireCategory(tx: Prisma.TransactionClient, categoryId: string | null) {
  if (categoryId === null) return;
  await tx.$queryRaw`SELECT "id" FROM "Category" WHERE "id" = ${categoryId}::uuid FOR SHARE`;
  const category = await tx.category.findUnique({ where: { id: categoryId }, select: { status: true } });
  if (!category || category.status !== "ACTIVE") {
    throw new ApiError(400, "CATEGORY_UNAVAILABLE", "Оберіть доступну категорію або залиште це поле порожнім.");
  }
}

function requireState(store: Store, allowed: readonly StoreStatus[], expectedVersion: number) {
  if (!allowed.includes(store.status)) {
    throw new ApiError(409, "STATUS_CONFLICT", "Стан магазину вже змінився. Оновіть сторінку.");
  }
  if (store.version !== expectedVersion) {
    throw new ApiError(409, "VERSION_CONFLICT", "Заявку було змінено. Оновіть сторінку перед повторною дією.");
  }
}

async function ownStoreId(actorId: string) {
  const store = await db.store.findUnique({ where: { ownerId: actorId }, select: { id: true } });
  if (!store) throw missingStore();
  return store.id;
}

export async function getSellerStore(ownerId: string) {
  const store = await db.store.findUnique({
    where: { ownerId }, include: { statusHistory: { orderBy: historyOrder } },
  });
  return { store: store ? storeDTO(store) : null, history: store?.statusHistory.map(historyDTO) ?? [] };
}

export async function getAdminStore(storeId: string) {
  const store = await db.store.findUnique({
    where: { id: storeId },
    include: { owner: { select: ownerSelect }, statusHistory: { orderBy: historyOrder } },
  });
  if (!store) throw missingStore();
  return { store: storeDTO(store), owner: store.owner, history: store.statusHistory.map(historyDTO) };
}

export async function listAdminStores(input: StoreListInput) {
  const where: Prisma.StoreWhereInput = {
    ...(input.status ? { status: input.status } : {}),
    ...(input.search ? { OR: [
      { name: { contains: input.search, mode: "insensitive" } },
      { slug: { contains: input.search, mode: "insensitive" } },
    ] } : {}),
  };
  const [stores, totalItems] = await db.$transaction([
    db.store.findMany({ where, include: { owner: { select: ownerSelect } },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }], skip: (input.page - 1) * input.pageSize, take: input.pageSize }),
    db.store.count({ where }),
  ], { isolationLevel: "RepeatableRead" });
  return {
    items: stores.map(store => ({ ...storeDTO(store), owner: store.owner })),
    pagination: { page: input.page, pageSize: input.pageSize, totalItems, totalPages: Math.ceil(totalItems / input.pageSize) },
  };
}

export async function createStore(actorId: string, input: CreateStoreInput, requestId: string) {
  try {
    return await db.$transaction(async tx => {
      await lockUsers(tx, actorId, actorId);
      if (await tx.store.findUnique({ where: { ownerId: actorId }, select: { id: true } })) throw duplicateOwner();
      await requireCategory(tx, input.primaryCategoryId);
      const store = await tx.store.create({ data: { ...input, ownerId: actorId, status: "DRAFT" } });
      await tx.storeStatusHistory.create({ data: {
        storeId: store.id, fromStatus: null, toStatus: "DRAFT", actorUserId: actorId, actorType: "OWNER", requestId,
      } });
      return storeDTO(store);
    });
  } catch (error) {
    if (isUniqueViolation(error)) {
      // Read only after rollback; PostgreSQL aborts the transaction on a unique violation.
      if (await db.store.findUnique({ where: { ownerId: actorId }, select: { id: true } })) throw duplicateOwner();
      if (await db.store.findUnique({ where: { slug: input.slug }, select: { id: true } })) throw duplicateSlug();
    }
    throw error;
  }
}

export async function patchStore(actorId: string, input: PatchStoreInput) {
  try {
    return await db.$transaction(async tx => {
      await lockUsers(tx, actorId, actorId);
      const target = await tx.store.findUnique({ where: { ownerId: actorId }, select: { id: true } });
      if (!target) throw missingStore();
      const store = await lockStore(tx, target.id);
      requireState(store, ["DRAFT", "REJECTED"], input.expectedVersion);
      if (input.primaryCategoryId !== undefined) await requireCategory(tx, input.primaryCategoryId);
      const { expectedVersion: _expectedVersion, ...fields } = input;
      const updated = await tx.store.update({ where: { id: store.id }, data: { ...fields, version: { increment: 1 } } });
      return storeDTO(updated);
    });
  } catch (error) {
    if (isUniqueViolation(error) && input.slug && await db.store.findFirst({
      where: { slug: input.slug, ownerId: { not: actorId } }, select: { id: true },
    })) throw duplicateSlug();
    throw error;
  }
}

export async function submitStore(actorId: string, input: SubmitStoreInput, key: string, requestId: string) {
  const storeId = await ownStoreId(actorId);
  return runIdempotentOperation({
    actorUserId: actorId, scope: "STORE_SUBMIT", key, payload: { storeId, ...input }, requestId,
    execute: async tx => {
      await lockUsers(tx, actorId, actorId);
      const store = await lockStore(tx, storeId);
      if (store.ownerId !== actorId) throw missingStore();
      requireState(store, ["DRAFT", "REJECTED"], input.expectedVersion);
      const valid = createStoreInput.safeParse({ name: store.name, slug: store.slug,
        shortDescription: store.shortDescription, description: store.description, primaryCategoryId: store.primaryCategoryId });
      if (!valid.success || valid.data.slug !== store.slug) {
        throw new ApiError(400, "APPLICATION_INCOMPLETE", "Заповніть дані магазину перед поданням заявки.");
      }
      await requireCategory(tx, store.primaryCategoryId);
      const updated = await tx.store.update({ where: { id: storeId }, data: {
        status: "PENDING_REVIEW", version: { increment: 1 }, submittedAt: new Date(),
        reviewedAt: null, reviewedByAdminId: null, moderationReason: null,
      } });
      const transition = await tx.storeStatusHistory.create({ data: {
        storeId, fromStatus: store.status, toStatus: updated.status, actorUserId: actorId, actorType: "OWNER", requestId,
      } });
      const recipients = await tx.user.findMany({ where: { role: "ADMIN", status: "ACTIVE" }, select: { id: true } });
      if (recipients.length) await tx.notification.createMany({ data: recipients.map((recipient): Prisma.NotificationCreateManyInput => ({
        recipientUserId: recipient.id, type: "STORE_SUBMITTED", context: "ADMIN", entityType: "STORE", entityId: storeId,
        title: "Магазин очікує перевірки", body: `Магазин «${updated.name}» подав заявку на розгляд.`,
        actionUrl: `/admin/stores/${storeId}`, metadata: { storeId, transitionId: transition.id, status: updated.status },
        deduplicationKey: `STORE:${storeId}:${transition.id}:${recipient.id}`,
      })) });
      return { status: 200, body: { data: { store: storeDTO(updated) } } };
    },
  });
}

const transitions: Record<ModerationAction, { from: StoreStatus; to: StoreStatus; title: string }> = {
  approve: { from: "PENDING_REVIEW", to: "ACTIVE", title: "Магазин схвалено" },
  reject: { from: "PENDING_REVIEW", to: "REJECTED", title: "Заявку магазину відхилено" },
  block: { from: "ACTIVE", to: "BLOCKED", title: "Магазин заблоковано" },
  unblock: { from: "BLOCKED", to: "ACTIVE", title: "Магазин розблоковано" },
};

/** All locks precede the report lock when used by report resolution. */
export async function lockStoreModeration(tx: Prisma.TransactionClient, actorId: string, storeId: string) {
  // Ownership is immutable; reading its ID does not take a Store lock ahead of User locks.
  const target = await tx.store.findUnique({ where: { id: storeId }, select: { ownerId: true } });
  if (!target) throw missingStore();
  const owner = await lockUsers(tx, actorId, target.ownerId, true);
  const store = await lockStore(tx, storeId);
  return { store, owner };
}

/** No additional target locks: caller must have completed lockStoreModeration. */
export async function applyStoreModeration(tx: Prisma.TransactionClient, actorId: string,
  locked: Awaited<ReturnType<typeof lockStoreModeration>>, action: ModerationAction, input: ModerateStoreInput, requestId: string) {
  const { store, owner } = locked, storeId = store.id;
  const transition = transitions[action];
  requireState(store, [transition.from], input.expectedVersion);
  if (action === "approve" && owner.status !== "ACTIVE") {
    throw new ApiError(409, "OWNER_BLOCKED", "Обліковий запис власника заблоковано. Схвалення магазину недоступне.");
  }
  const data: Prisma.StoreUncheckedUpdateInput = { status: transition.to, version: { increment: 1 } };
  if (action === "approve" || action === "reject") {
    data.reviewedAt = new Date();
    data.reviewedByAdminId = actorId;
    data.moderationReason = action === "reject" ? input.reason : null;
  } else if (action === "block") {
    data.blockedAt = new Date();
    data.moderationReason = input.reason;
  } else {
    data.blockedAt = null;
    data.moderationReason = null;
  }
  const updated = await tx.store.update({ where: { id: storeId }, data });
  const history = await tx.storeStatusHistory.create({ data: {
    storeId, fromStatus: store.status, toStatus: updated.status, actorUserId: actorId,
    actorType: "ADMIN", reason: input.reason, requestId,
  } });
  const audit = await tx.adminAuditLog.create({ data: {
    adminId: actorId, action: `STORE_${action.toUpperCase()}`, entityType: "STORE", entityId: storeId,
    reason: input.reason, requestId, metadata: { before: storeDTO(store), after: storeDTO(updated), transitionId: history.id },
  } });
  await tx.notification.create({ data: {
    recipientUserId: store.ownerId, type: `STORE_${action === "approve" ? "APPROVED" : action === "reject" ? "REJECTED" : action === "block" ? "BLOCKED" : "UNBLOCKED"}`,
    context: "SELLER", title: transition.title, body: `Магазин «${updated.name}»: ${input.reason}`,
    entityType: "STORE", entityId: storeId, actionUrl: "/seller/application",
    metadata: { storeId, transitionId: history.id, status: updated.status },
    deduplicationKey: `STORE:${storeId}:${history.id}:${store.ownerId}`,
  } });
  return { auditId: audit.id, version: updated.version, result: { status: 200, body: { data: { store: storeDTO(updated) } } } };
}

export async function moderateStore(actorId: string, storeId: string, action: ModerationAction,
  input: ModerateStoreInput, key: string, requestId: string) {
  return runIdempotentOperation({
    actorUserId: actorId, scope: `STORE_${action.toUpperCase()}`, key, payload: { storeId, ...input }, requestId,
    execute: async tx => {
      const locked = await lockStoreModeration(tx, actorId, storeId);
      return (await applyStoreModeration(tx, actorId, locked, action, input, requestId)).result;
    },
  });
}
