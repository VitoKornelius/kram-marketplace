import type { AdminUserModerationInput, AdminUserMutationReceipt, PlatformSettingKey, PlatformSettingMutationReceipt, UpdatePlatformSettingInput } from "@marketplace/shared";
import { ApiError, apiRequest } from "../auth";

export type AdminCommand = { action: "BLOCK_USER" | "UNBLOCK_USER"; targetId: string; body: AdminUserModerationInput }
  | { action: "UPDATE_SETTING"; targetId: PlatformSettingKey; body: UpdatePlatformSettingInput };
export type AdminReceipt = AdminUserMutationReceipt | PlatformSettingMutationReceipt;
export type AdminState = { userId: string | null; active: boolean; admin: boolean; denied: boolean; phase: "idle" | "pending" | "uncertain" | "confirmed" | "error"; command: AdminCommand | null; result: AdminReceipt | null; error: unknown };
export const emptyAdminState: AdminState = { userId: null, active: false, admin: false, denied: false, phase: "idle", command: null, result: null, error: null };
export const adminLocked = (state: AdminState) => !state.userId || !state.active || !state.admin || state.denied || state.phase !== "idle";
export function adminRequest(command: AdminCommand) {
  return command.action === "UPDATE_SETTING" ? { path: `/admin/settings/${encodeURIComponent(command.targetId)}`, method: "PUT" }
    : { path: `/admin/users/${encodeURIComponent(command.targetId)}/${command.action === "BLOCK_USER" ? "block" : "unblock"}`, method: "POST" };
}
export const adminResource = (command: AdminCommand) => command.action === "UPDATE_SETTING" ? "/admin/settings" : `/admin/users/${encodeURIComponent(command.targetId)}`;
export const adminCommandHref = (command: AdminCommand) => adminResource(command);
const terminal = new Set(["VERSION_CONFLICT", "STATUS_CONFLICT", "VERSION_LIMIT_REACHED"]);
type Intent = { owner: string; key: string; command: AdminCommand; phase: AdminState["phase"]; result: AdminReceipt | null; error: unknown; serial: number; uncertain: boolean };
export function createAdminStore() {
  let state = emptyAdminState; let current: Intent | null = null; let generation = 0;
  const retained = new Map<string, Intent>(); const listeners = new Set<() => void>();
  const emit = (patch: Partial<AdminState>) => { state = { ...state, ...patch }; listeners.forEach(listener => listener()); };
  const permitted = () => !!state.userId && state.active && state.admin && !state.denied;
  const publish = (intent: Intent) => { if (current === intent && state.userId === intent.owner && state.active && state.admin) emit({ command: intent.command, phase: intent.phase, result: intent.result, error: intent.error }); };
  const send = async (intent: Intent) => {
    const epoch = generation; const serial = ++intent.serial; intent.phase = "pending"; intent.error = null; publish(intent);
    try {
      const request = adminRequest(intent.command);
      const result = await apiRequest<AdminReceipt>(request.path, request.method, intent.command.body, { "Idempotency-Key": intent.key });
      if (epoch !== generation || serial !== intent.serial || current !== intent) return false;
      intent.phase = "confirmed"; intent.result = result; intent.error = null; publish(intent); return true;
    } catch (error) {
      if (epoch !== generation || serial !== intent.serial || current !== intent) return false;
      const api = error instanceof ApiError ? error : null;
      const finalConflict = !!api && api.status === 409 && terminal.has(api.code);
      const unknown = !api || api.status === 0 || api.status === 401 || api.status === 408 || api.status >= 500 || api.code === "IDEMPOTENCY_IN_PROGRESS" || intent.uncertain && !finalConflict;
      intent.phase = unknown ? "uncertain" : "error"; intent.uncertain = unknown; intent.error = error; publish(intent);
      if (api?.status === 401 || api?.status === 403) emit({ denied: true });
      return false;
    }
  };
  return {
    snapshot: () => state,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    setActor(userId: string | null, active = false, admin = false) {
      if (state.userId === userId && state.active === active && state.admin === admin && !state.denied) return;
      generation += 1;
      if (current) {
        if (current.phase === "pending") { current.serial += 1; current.phase = "uncertain"; current.uncertain = true; }
        retained.set(current.owner, current);
      }
      current = userId && active && admin ? retained.get(userId) ?? null : null;
      state = { ...emptyAdminState, userId, active, admin }; if (current) publish(current); else emit({});
    },
    run(command: AdminCommand) {
      if (!permitted() || adminLocked(state)) return Promise.resolve(false);
      const copy = Object.freeze({ ...command, body: Object.freeze({ ...command.body }) }) as AdminCommand;
      current = { owner: state.userId!, key: crypto.randomUUID(), command: copy, phase: "idle", result: null, error: null, serial: 0, uncertain: false };
      return send(current);
    },
    retry() { return current?.phase === "uncertain" && current.owner === state.userId && permitted() ? send(current) : Promise.resolve(false); },
    // The hook captures this ticket before a forced fresh read. Only that read's
    // successful completion may release the next intent; a prior cache cannot.
    beginReconcile(path: string) {
      const intent = current; const epoch = generation;
      if (!intent || !permitted() || !["confirmed", "error"].includes(intent.phase) || adminResource(intent.command) !== path) return null;
      return () => {
        if (epoch !== generation || current !== intent || !permitted() || !["confirmed", "error"].includes(intent.phase)) return false;
        retained.delete(intent.owner); current = null; emit({ phase: "idle", command: null, result: null, error: null }); return true;
      };
    },
    hasUnresolved() { return [current, ...retained.values()].some(intent => intent && ["pending", "uncertain"].includes(intent.phase)); },
  };
}

export function validReason(value: string) { const trimmed = value.trim(); return [...trimmed].length >= 1 && [...trimmed].length <= 2000 && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u.test(value); }
export function settingValue(key: PlatformSettingKey, value: string): number | string | boolean {
  if (key === "maintenanceMode") {
    if (value !== "true" && value !== "false") throw new Error("Оберіть, чи призупиняти нові покупки.");
    return value === "true";
  }
  const trimmed = value.trim();
  if (key === "commissionRateBps" || key === "shippedAttentionDays" || key === "chatImageMaxBytes") {
    if (!/^(?:0|[1-9][0-9]*)$/.test(value)) throw new Error("Вкажіть ціле число без пробілів.");
    const numeric = Number(value); const minimum = key === "commissionRateBps" ? 0 : key === "chatImageMaxBytes" ? 1024 : 1; const maximum = key === "commissionRateBps" ? 10000 : key === "chatImageMaxBytes" ? 5242880 : 90;
    if (!Number.isSafeInteger(numeric) || numeric < minimum || numeric > maximum) throw new Error(`Допустиме значення: ${minimum}–${maximum}.`);
    return numeric;
  }
  if (key === "marketplaceName") {
    if (![...trimmed].length || [...trimmed].length > 80 || /[\u0000-\u001f\u007f-\u009f]/u.test(trimmed)) throw new Error("Назва має містити 1–80 символів в одному рядку.");
    return trimmed;
  }
  if (trimmed.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) throw new Error("Вкажіть коректну адресу електронної пошти.");
  return trimmed.toLowerCase();
}
