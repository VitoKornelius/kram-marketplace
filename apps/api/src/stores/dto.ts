import type { Prisma, Store, StoreStatusHistory } from "../generated/prisma/client.js";

export const ownerSelect = {
  id: true, firstName: true, lastName: true, email: true, phone: true, status: true,
} satisfies Prisma.UserSelect;

export function storeDTO(store: Store) {
  return {
    id: store.id,
    ownerId: store.ownerId,
    name: store.name,
    slug: store.slug,
    shortDescription: store.shortDescription,
    description: store.description,
    logoUrl: store.logoUrl,
    primaryCategoryId: store.primaryCategoryId,
    status: store.status,
    version: store.version,
    submittedAt: store.submittedAt?.toISOString() ?? null,
    reviewedAt: store.reviewedAt?.toISOString() ?? null,
    moderationReason: store.moderationReason,
    blockedAt: store.blockedAt?.toISOString() ?? null,
    createdAt: store.createdAt.toISOString(),
    updatedAt: store.updatedAt.toISOString(),
  };
}

export function historyDTO(history: StoreStatusHistory) {
  return {
    id: history.id,
    fromStatus: history.fromStatus,
    toStatus: history.toStatus,
    actorType: history.actorType,
    reason: history.reason,
    createdAt: history.createdAt.toISOString(),
  };
}
