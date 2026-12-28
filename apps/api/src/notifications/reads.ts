import type { NotificationContext, NotificationFilterContext, NotificationItem, NotificationPage, NotificationPreferences,
  NotificationUnread, NotificationListInput } from "@marketplace/shared";
import { Prisma } from "../generated/prisma/client.js";
import { db } from "../db.js";
import { identity, dbNow, type IdentityContext, type Tx } from "../checkout/locks.js";
import { adminIdentity } from "../admin-users/context.js";

export const notificationIdentity = (tx: Pick<Tx, "user" | "authSession" | "$queryRaw">, context: IdentityContext, admin = false) =>
  admin ? adminIdentity(tx, context) : identity(tx, context, false);
export const preferenceSelection = { version: true, emailOrderUpdates: true, emailDisputeReturnUpdates: true,
  emailStoreModeration: true, emailReviewUpdates: true, emailLowStock: true, marketingEmail: true } as const;
export const preferenceDefaults = { version: 0, emailOrderUpdates: true, emailDisputeReturnUpdates: true,
  emailStoreModeration: true, emailReviewUpdates: true, emailLowStock: true, marketingEmail: false };
export function preferencesDTO(row: typeof preferenceDefaults | null): NotificationPreferences {
  return { ...(row ?? preferenceDefaults), inAppAlwaysEnabled: true, emailDeliveryEnabled: false };
}
export function notificationScope(context: IdentityContext, admin: boolean, filter: NotificationFilterContext = "ALL"): Prisma.NotificationWhereInput {
  return { recipientUserId: context.actorId, context: admin ? "ADMIN" : filter === "ALL" ? { in: ["BUYER", "SELLER", "SYSTEM"] } : filter };
}

const uuid = "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}";
const resourceRoute = new RegExp(`^/(?:checkout|orders|disputes|returns|seller/(?:products|orders|disputes|returns)|admin/(?:stores|orders|reports|disputes|returns)|account/reports)/${uuid}$`);
const reviewRoute = new RegExp(`^/(?:account|seller)/reviews\\?type=(?:PRODUCT_REVIEW|STORE_REVIEW)&reviewId=${uuid}$`);
/** Stored links are untrusted, including legacy rows. Never decode or normalize them into authority. */
export function safeNotificationUrl(value: string): string | null {
  if (/[\\%\u0000-\u0020\u007f-\u009f]/u.test(value) || value.startsWith("//")) return null;
  if (value === "/account") return "/profile";
  if (["/profile", "/seller/application"].includes(value) || resourceRoute.test(value) || reviewRoute.test(value)) return value;
  return null;
}
const notificationSelection = { id: true, type: true, context: true, title: true, body: true,
  actionUrl: true, createdAt: true, readAt: true } as const;
type NotificationRow = Prisma.NotificationGetPayload<{ select: typeof notificationSelection }>;
function notificationDTO(row: NotificationRow): NotificationItem {
  return { ...row, actionUrl: safeNotificationUrl(row.actionUrl), createdAt: row.createdAt.toISOString(), readAt: row.readAt?.toISOString() ?? null };
}
function snapshot<T>(context: IdentityContext, admin: boolean, read: (tx: Tx) => Promise<T>) {
  return db.$transaction(async tx => {
    await tx.$executeRaw`SET TRANSACTION READ ONLY`;
    await notificationIdentity(tx, context, admin);
    return read(tx);
  }, { isolationLevel: "RepeatableRead", maxWait: 2000, timeout: 10000 });
}
export function listNotifications(context: IdentityContext, input: NotificationListInput, admin = false): Promise<NotificationPage> {
  return snapshot(context, admin, async tx => {
    const asOf = (await dbNow(tx)).toISOString();
    const where = { ...notificationScope(context, admin, input.context), ...(input.unreadOnly ? { readAt: null } : {}) };
    const total = await tx.notification.count({ where });
    const rows = await tx.notification.findMany({ where, select: notificationSelection,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }], skip: (input.page - 1) * input.pageSize, take: input.pageSize });
    return { items: rows.map(notificationDTO), page: input.page, pageSize: input.pageSize, total, asOf };
  });
}
export function unreadNotifications(context: IdentityContext, admin = false): Promise<NotificationUnread> {
  return snapshot(context, admin, async tx => {
    const counts = await tx.notification.groupBy({ by: ["context"], where: { ...notificationScope(context, admin), readAt: null }, _count: true });
    const contexts: Record<NotificationContext, number> = { BUYER: 0, SELLER: 0, ADMIN: 0, SYSTEM: 0 };
    for (const row of counts) contexts[row.context] = row._count;
    return { total: Object.values(contexts).reduce((sum, value) => sum + value, 0), contexts };
  });
}
export function getNotificationPreferences(context: IdentityContext): Promise<NotificationPreferences> {
  return snapshot(context, false, async tx => preferencesDTO(await tx.notificationPreference.findUnique({ where: { userId: context.actorId }, select: preferenceSelection })));
}
