import { z } from "zod";
import type { PlatformSettingKey } from "@marketplace/shared";
import { plainText, reasonInput } from "../admin-users/validation.js";
export const settingKeys = ["commissionRateBps", "shippedAttentionDays", "marketplaceName", "supportEmail", "chatImageMaxBytes", "maintenanceMode"] as const;
export const settingKeyInput = z.enum(settingKeys);
export const valueInputs = {
  maintenanceMode: z.boolean(),
  chatImageMaxBytes: z.number().int().min(1024).max(5242880),
  commissionRateBps: z.number().int().min(0).max(10000),
  shippedAttentionDays: z.number().int().min(1).max(90),
  marketplaceName: plainText(1, 80).refine(value => !/[\r\n\t]/u.test(value)),
  supportEmail: z.string().trim().toLowerCase().max(254).email(),
};
export function settingInput(key: PlatformSettingKey) {
  return z.object({ value: valueInputs[key], expectedVersion: z.number().int().min(1).max(2147483647).nullable(), reason: reasonInput }).strict();
}
