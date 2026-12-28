export type AdminUserStatus = "ACTIVE" | "BLOCKED";
export type AdminUserCounts = { buyerOrders: number; sellerOrders: number; reviews: number; reports: number; disputes: number };
export type AdminUserSummary = {
  id: string; name: string; firstName: string; lastName: string; displayName: string | null;
  email: string; role: "USER" | "ADMIN"; status: AdminUserStatus; version: number; createdAt: string;
  store: { id: string; name: string; slug: string; status: string } | null; counts: AdminUserCounts;
};
export type AdminUserDetail = AdminUserSummary & {
  phone: string | null; blockedAt: string | null; blockedReason: string | null;
  blockedBy: { id: string; name: string } | null;
};
export type AdminUserPage = { items: AdminUserSummary[]; page: number; pageSize: number; total: number; asOf: string };
export type AdminUserModerationInput = { expectedVersion: number; reason: string };
export type AdminUserMutationReceipt = {
  id: string; status: AdminUserStatus; version: number; action: "BLOCK" | "UNBLOCK"; changed: true; occurredAt: string;
};
