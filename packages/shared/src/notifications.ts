export type NotificationContext = "BUYER" | "SELLER" | "ADMIN" | "SYSTEM";
export type NotificationFilterContext = "ALL" | "BUYER" | "SELLER" | "SYSTEM";
export type NotificationItem = {
  id: string; type: string; context: NotificationContext; title: string; body: string;
  actionUrl: string | null; createdAt: string; readAt: string | null;
};
export type NotificationListInput = { context: NotificationFilterContext; unreadOnly: boolean; page: number; pageSize: number };
export type NotificationPage = { items: NotificationItem[]; page: number; pageSize: number; total: number; asOf: string };
export type NotificationUnread = { total: number; contexts: Record<NotificationContext, number> };
export type NotificationReadReceipt = { id: string; readAt: string };
export type NotificationReadAllReceipt = { markedCount: number; readAt: string; context: NotificationContext | "ALL" };
export type NotificationEmailFlags = {
  emailOrderUpdates: boolean; emailDisputeReturnUpdates: boolean; emailStoreModeration: boolean;
  emailReviewUpdates: boolean; emailLowStock: boolean; marketingEmail: boolean;
};
export type NotificationPreferences = NotificationEmailFlags & { version: number; inAppAlwaysEnabled: true; emailDeliveryEnabled: false };
export type UpdateNotificationPreferencesInput = NotificationEmailFlags & { expectedVersion: number };
