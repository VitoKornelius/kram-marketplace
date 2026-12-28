import type { ChatUnread } from "@marketplace/shared";

/** Unknown or inconsistent sources must never become an apparent zero. */
export function inboxUnreadCount(chat: ChatUnread | null, notifications: number | null): number | null {
  const valid = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
  if (!chat || !valid(chat.buyer) || !valid(chat.store) || !valid(chat.total) || !valid(notifications)) return null;
  if (chat.buyer + chat.store !== chat.total) return null;
  const total = chat.total + notifications;
  return Number.isSafeInteger(total) ? total : null;
}
