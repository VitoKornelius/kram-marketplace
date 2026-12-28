export type PlatformSettingKey = "commissionRateBps" | "shippedAttentionDays" | "marketplaceName" | "supportEmail" | "chatImageMaxBytes" | "maintenanceMode";
export type PlatformSettingValueMap = { commissionRateBps: number; shippedAttentionDays: number; marketplaceName: string; supportEmail: string; chatImageMaxBytes: number; maintenanceMode: boolean };
export type PlatformSettingDescriptor = { [K in PlatformSettingKey]: {
  key: K; value: PlatformSettingValueMap[K] | null; version: number | null;
  configured: boolean; invalid: boolean; updatedAt: string | null;
  updatedBy: { id: string; name: string } | null; effect: string;
} }[PlatformSettingKey];
export type PlatformSettingsRead = { items: PlatformSettingDescriptor[]; asOf: string };
export type UpdatePlatformSettingInput<K extends PlatformSettingKey = PlatformSettingKey> = {
  value: PlatformSettingValueMap[K]; expectedVersion: number | null; reason: string;
};
export type PlatformSettingMutationReceipt = {
  setting: PlatformSettingDescriptor; changed: boolean; occurredAt: string;
};
export type PublicPlatformInfo = { marketplaceName: string; supportEmail: string | null; maintenanceMode: boolean };
