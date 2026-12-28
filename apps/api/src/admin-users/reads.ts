import type { AdminUserDetail, AdminUserPage, AdminUserSummary } from "@marketplace/shared";
import { Prisma } from "../generated/prisma/client.js";
import { ApiError } from "../errors.js";
import { dbNow, type IdentityContext } from "../checkout/locks.js";
import { adminSnapshot } from "./context.js";
import type { UserListInput } from "./validation.js";

const selection = { id: true, firstName: true, lastName: true, displayName: true, email: true, role: true, status: true,
  moderationVersion: true, createdAt: true,
  ownedStore: { select: { id: true, name: true, slug: true, status: true, _count: { select: { orders: true } } } },
  _count: { select: { storeOrders: true, productReviews: true, storeReviews: true, moderationReports: true, disputes: true } },
} satisfies Prisma.UserSelect;
type Row = Prisma.UserGetPayload<{ select: typeof selection }>;
export const userName = (user: { displayName: string | null; firstName: string; lastName: string }) =>
  user.displayName || `${user.firstName} ${user.lastName}`.trim();
function summary(user: Row): AdminUserSummary {
  const { ownedStore: store, _count: counts } = user;
  return { id: user.id, name: userName(user), firstName: user.firstName, lastName: user.lastName, displayName: user.displayName,
    email: user.email, role: user.role, status: user.status, version: user.moderationVersion, createdAt: user.createdAt.toISOString(),
    store: store ? { id: store.id, name: store.name, slug: store.slug, status: store.status } : null,
    counts: { buyerOrders: counts.storeOrders, sellerOrders: store?._count.orders ?? 0,
      reviews: counts.productReviews + counts.storeReviews, reports: counts.moderationReports, disputes: counts.disputes } };
}
export function getAdminUsers(context: IdentityContext, input: UserListInput): Promise<AdminUserPage> {
  return adminSnapshot(context, async tx => {
    // Prisma contains still uses LIKE: escape wildcard characters for literal substring semantics.
    const search = input.search?.replace(/[\\%_]/g, value => `\\${value}`);
    const where: Prisma.UserWhereInput = { ...(input.status ? { status: input.status } : {}), ...(input.userId ? { id: input.userId } : {}),
      ...(search ? { OR: ["email", "firstName", "lastName", "displayName"].map(field => ({ [field]: { contains: search, mode: "insensitive" } })) } : {}) };
    const asOf = await dbNow(tx);
    const users = await tx.user.findMany({ where, select: selection, orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      skip: (input.page - 1) * input.pageSize, take: input.pageSize });
    return { items: users.map(summary), page: input.page, pageSize: input.pageSize, total: await tx.user.count({ where }), asOf: asOf.toISOString() };
  });
}
export function getAdminUser(context: IdentityContext, id: string): Promise<AdminUserDetail> {
  return adminSnapshot(context, async tx => {
    const user = await tx.user.findUnique({ where: { id }, select: { ...selection, phone: true, blockedAt: true, blockedReason: true,
      blockedByAdmin: { select: { id: true, firstName: true, lastName: true, displayName: true } } } });
    if (!user) throw new ApiError(404, "RESOURCE_NOT_FOUND", "Користувача не знайдено.");
    return { ...summary(user), phone: user.phone, blockedAt: user.blockedAt?.toISOString() ?? null, blockedReason: user.blockedReason,
      blockedBy: user.blockedByAdmin ? { id: user.blockedByAdmin.id, name: userName(user.blockedByAdmin) } : null };
  });
}
