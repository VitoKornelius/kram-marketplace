import { REPORT_REASONS, REPORT_REASONS_BY_TARGET, REPORT_STATUSES, REPORT_TARGET_TYPES, type CreateReportInput, type ReportActionInput, type ReportMutationReceipt, type ReportReceipt, type ReportReason, type ReportStatus, type ReportTargetType, type ResolveReportInput } from "@marketplace/shared";
import { ApiError, apiRequest } from "../auth";

export type ReportCommand = { action: "CREATE"; body: CreateReportInput }
  | { action: "TAKE" | "REJECT"; reportId: string; body: ReportActionInput }
  | { action: "RESOLVE"; reportId: string; body: ResolveReportInput };
export type ReportState = { userId: string | null; active: boolean; admin: boolean; denied: boolean; phase: "idle" | "pending" | "uncertain" | "confirmed" | "error"; command: ReportCommand | null; error: unknown; result: ReportReceipt | ReportMutationReceipt | null };
export const emptyReportState: ReportState = { userId: null, active: false, admin: false, denied: false, phase: "idle", command: null, error: null, result: null };
export const reportLocked = (state: ReportState) => !state.active || state.denied || ["pending", "uncertain", "confirmed"].includes(state.phase);
export function reportRequest(command: ReportCommand) {
  return { path: command.action === "CREATE" ? "/reports" : `/admin/reports/${encodeURIComponent(command.reportId)}/${command.action.toLowerCase()}`, method: "POST" };
}
const definitiveConflicts = new Set(["REPORT_ALREADY_OPEN", "VERSION_CONFLICT", "STATUS_CONFLICT", "VERSION_LIMIT_REACHED"]);
type Intent = { owner: string; key: string; command: ReportCommand; phase: ReportState["phase"]; error: unknown; result: ReportState["result"]; serial: number; uncertain: boolean };
export function createReportStore() {
  let state = emptyReportState; let current: Intent | null = null; let generation = 0;
  const retained = new Map<string, Intent>(); const listeners = new Set<() => void>();
  const emit = (patch: Partial<ReportState>) => { state = { ...state, ...patch }; listeners.forEach(listener => listener()); };
  const publish = (intent: Intent) => {
    if (current === intent && state.userId === intent.owner && (intent.command.action === "CREATE" || state.admin && state.active))
      emit({ phase: intent.phase, command: intent.command, error: intent.error, result: intent.result });
  };
  const permitted = (command: ReportCommand) => !!state.userId && state.active && !state.denied && (command.action === "CREATE" || state.admin);
  const send = async (intent: Intent) => {
    const epoch = generation; const serial = ++intent.serial; intent.phase = "pending"; intent.error = null; publish(intent);
    try {
      const request = reportRequest(intent.command);
      const result = await apiRequest<ReportReceipt | ReportMutationReceipt>(request.path, request.method, intent.command.body, { "Idempotency-Key": intent.key });
      if (epoch !== generation || serial !== intent.serial || current !== intent) return false;
      intent.phase = "confirmed"; intent.result = result; intent.error = null; publish(intent); return true;
    } catch (error) {
      if (epoch !== generation || serial !== intent.serial || current !== intent) return false;
      const api = error instanceof ApiError ? error : null;
      const definitive = api?.status === 409 && definitiveConflicts.has(api.code);
      const uncertain = !api || [0, 401, 408].includes(api.status) || api.status >= 500 || api.code === "IDEMPOTENCY_IN_PROGRESS" || intent.uncertain && !definitive;
      intent.phase = uncertain ? "uncertain" : "error"; intent.error = error; intent.uncertain = uncertain; publish(intent);
      if (api?.status === 401) emit({ denied: true });
      return false;
    }
  };
  return {
    snapshot: () => state,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    setActor(userId: string | null, active = true, admin = false) {
      if (state.userId === userId && state.active === active && state.admin === admin && !state.denied) return;
      generation += 1;
      if (current && ["pending", "uncertain", "confirmed"].includes(current.phase)) {
        if (current.phase === "pending") { current.serial += 1; current.phase = "uncertain"; current.uncertain = true; }
        retained.set(current.owner, current);
      } else if (current) retained.delete(current.owner);
      current = userId ? retained.get(userId) ?? null : null;
      state = { ...emptyReportState, userId, active, admin };
      if (current) publish(current);
      emit({});
    },
    run(command: ReportCommand) {
      if (!permitted(command) || reportLocked(state) || current && ["pending", "uncertain", "confirmed"].includes(current.phase)) return Promise.resolve(false);
      const copy = Object.freeze({ ...command, body: Object.freeze({ ...command.body }) }) as ReportCommand;
      current = { owner: state.userId!, key: crypto.randomUUID(), command: copy, phase: "idle", error: null, result: null, serial: 0, uncertain: false };
      return send(current);
    },
    retry() { return current && current.phase === "uncertain" && current.owner === state.userId && permitted(current.command) ? send(current) : Promise.resolve(false); },
    acknowledge() {
      if (!current || ["pending", "uncertain"].includes(current.phase)) return false;
      retained.delete(current.owner); current = null; emit({ command: null, phase: "idle", result: null, error: null }); return true;
    },
    hasUnresolved() { return [current, ...retained.values()].some(intent => intent && ["pending", "uncertain"].includes(intent.phase)); },
  };
}
export const validReportId = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
export function existingReportId(error: unknown) {
  if (!(error instanceof ApiError) || error.status !== 409 || error.code !== "REPORT_ALREADY_OPEN") return null;
  const details: unknown = error.businessDetails;
  if (!details || typeof details !== "object" || !("reportId" in details) || !validReportId(details.reportId)) return null;
  return details.reportId.toLowerCase();
}
export function validReportText(value: string) {
  const length = Array.from(value.trim()).length;
  return length >= 1 && length <= 2000 && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u.test(value);
}
export type ReportFilters = { page: number; pageSize: number; status: ReportStatus | ""; targetType: ReportTargetType | ""; reason: ReportReason | ""; reporterUserId: string; assignedAdminId: string; targetId: string; publicNumber: string };
export function parseReportFilters(search: string, admin = false): ReportFilters {
  const params = new URLSearchParams(search); const keys = ["page", "pageSize", "status", "targetType", ...(admin ? ["reason", "reporterUserId", "assignedAdminId", "targetId", "publicNumber"] : [])];
  for (const key of params.keys()) if (!keys.includes(key) || params.getAll(key).length !== 1 || params.get(key) === "") throw new Error("Некоректні параметри списку скарг.");
  const page = params.get("page") ?? "1"; const pageSize = params.get("pageSize") ?? "20";
  if (!/^[1-9][0-9]*$/.test(page) || Number(page) > 100000 || !/^[1-9][0-9]*$/.test(pageSize) || Number(pageSize) > 100) throw new Error("Некоректний номер або розмір сторінки.");
  const status = params.get("status") ?? ""; const targetType = params.get("targetType") ?? ""; const reason = params.get("reason") ?? "";
  if (status && !(REPORT_STATUSES as readonly string[]).includes(status) || targetType && !(REPORT_TARGET_TYPES as readonly string[]).includes(targetType) || reason && !(REPORT_REASONS as readonly string[]).includes(reason)) throw new Error("Перевірте стан, тип об’єкта та причину скарги.");
  if (reason && targetType && !REPORT_REASONS_BY_TARGET[targetType as ReportTargetType].includes(reason as ReportReason)) throw new Error("Причина не відповідає типу скарги.");
  const ids = { reporterUserId: params.get("reporterUserId") ?? "", assignedAdminId: params.get("assignedAdminId") ?? "", targetId: params.get("targetId") ?? "" };
  if (Object.values(ids).some(value => value && !validReportId(value)) || ids.targetId && !targetType) throw new Error("Вкажіть коректні ідентифікатори та тип об’єкта для пошуку за його ID.");
  const publicNumber = params.get("publicNumber") ?? "";
  if (publicNumber && !/^R-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(publicNumber)) throw new Error("Вкажіть повний номер скарги у форматі R-UUID.");
  return { page: Number(page), pageSize: Number(pageSize), status: status as ReportStatus | "", targetType: targetType as ReportTargetType | "", reason: reason as ReportReason | "", ...ids, publicNumber };
}
export function reportQuery(filters: ReportFilters, admin = false) {
  const params = new URLSearchParams({ page: String(filters.page), pageSize: String(filters.pageSize) });
  const keys = ["status", "targetType", ...(admin ? ["reason", "reporterUserId", "assignedAdminId", "targetId", "publicNumber"] : [])] as const;
  for (const key of keys) { const value = filters[key as keyof ReportFilters]; if (value) params.set(key, String(value)); }
  return params.toString();
}
export function reportListPath(filters: ReportFilters, admin = false) { return `${admin ? "/admin/reports" : "/reports/mine"}?${reportQuery(filters, admin)}`; }
