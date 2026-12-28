import type { PublicPlatformInfo } from "@marketplace/shared";

export const defaultPlatformInfo: PublicPlatformInfo = { marketplaceName: "Крам", supportEmail: null, maintenanceMode: false };

/** Explicit projection: admin descriptors, reasons and other fields never reach the public UI. */
export function publicPlatformInfo(value: unknown): PublicPlatformInfo {
  if (!value || typeof value !== "object") throw new Error("Invalid platform information");
  const data = value as Record<string, unknown>;
  if (typeof data.marketplaceName !== "string" || !data.marketplaceName.trim() || [...data.marketplaceName].length > 80 ||
    typeof data.maintenanceMode !== "boolean" ||
    !(data.supportEmail === null || typeof data.supportEmail === "string" && data.supportEmail.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(data.supportEmail)))
    throw new Error("Invalid platform information");
  return { marketplaceName: data.marketplaceName, supportEmail: data.supportEmail as string | null, maintenanceMode: data.maintenanceMode };
}
