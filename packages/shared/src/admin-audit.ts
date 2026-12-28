export type SafeAuditValue = string | number | boolean | null;
/** Explicit action-specific scalar allowlist; this is never persisted raw metadata. */
export type AdminAuditChange = {
  available: boolean; before: Record<string, SafeAuditValue> | null;
  after: Record<string, SafeAuditValue> | null; references: Record<string, string>;
};
export type AdminAuditEntry = {
  id: string; author: { id: string; name: string }; action: string; entityType: string;
  entityId: string; reason: string; requestId: string; createdAt: string; change: AdminAuditChange;
};
export type AdminAuditPage = { items: AdminAuditEntry[]; page: number; pageSize: number; total: number; asOf: string };
