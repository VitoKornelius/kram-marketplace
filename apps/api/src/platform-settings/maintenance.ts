import { ApiError } from "../errors.js";
import type { Tx } from "../checkout/locks.js";
import { valueInputs } from "./validation.js";

export const MAINTENANCE_LOCK_NAMESPACE = 15482026;
export const MAINTENANCE_LOCK_ID = 6;

/** Missing configuration allows commerce; a malformed saved value fails closed. */
export function maintenanceModeValue(row: { value: unknown } | null | undefined): boolean {
  if (!row) return false;
  const parsed = valueInputs.maintenanceMode.safeParse(row.value);
  return parsed.success ? parsed.data : true;
}

/**
 * Call only after acquiring the complete sorted User set, before any domain locks.
 * ReadCommitted rereads the value after this wait, including an initially absent row.
 * The shared lock lasts through commit; the settings writer takes its exclusive peer.
 * Return the decision so payment callers can commit due expiry before rejecting.
 */
export async function lockCommerceAdmission(tx: Tx): Promise<boolean> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(${MAINTENANCE_LOCK_NAMESPACE}::integer, ${MAINTENANCE_LOCK_ID}::integer)`;
  return maintenanceModeValue(await tx.platformSetting.findUnique({ where: { key: "maintenanceMode" }, select: { value: true } }));
}

export function assertCommerceAvailable(maintenanceMode: boolean): void {
  if (maintenanceMode) throw new ApiError(503, "MAINTENANCE_MODE", "Нові покупки тимчасово призупинено. Спробуйте ще раз після технічного обслуговування.");
}
