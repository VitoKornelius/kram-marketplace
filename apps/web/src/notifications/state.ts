import type { NotificationFilterContext, NotificationPage, NotificationUnread, NotificationPreferences, NotificationReadReceipt, NotificationReadAllReceipt, UpdateNotificationPreferencesInput } from "@marketplace/shared";
import { ApiError, apiRequest, errorMessage } from "../auth";

export type Filters = { context: NotificationFilterContext; unreadOnly: boolean; page: number; pageSize: number };
export const defaultFilters: Filters = { context: "ALL", unreadOnly: false, page: 1, pageSize: 20 };
type Phase = "idle" | "loading" | "ready" | "error";
type Command = { key: string; body: Record<string, unknown>; running: boolean; uncertain: boolean };
export type Surface = { data: NotificationPage | null; unread: NotificationUnread | null; filters: Filters; status: Phase; error: string | null; notice: string | null; busy: boolean; pendingAll: boolean; failures: number };
type Preferences = { data: NotificationPreferences | null; status: Phase; error: string | null; notice: string | null; busy: boolean; pending: boolean; saved: boolean };
export type NotificationState = { actor: string | null; general: Surface; admin: Surface; preferences: Preferences; denied: boolean };
const blankSurface = (): Surface => ({ data: null, unread: null, filters: { ...defaultFilters }, status: "idle", error: null, notice: null, busy: false, pendingAll: false, failures: 0 });
const blankPreferences = (): Preferences => ({ data: null, status: "idle", error: null, notice: null, busy: false, pending: false, saved: false });
const expiredNotice = "Строк повторного отримання результату попередньої дії завершився. Старий ключ більше не використовується. Перевірте актуальний стан перед новою дією; нову команду автоматично не надсилали.";
export const emptyNotifications: NotificationState = { actor: null, general: blankSurface(), admin: blankSurface(), preferences: blankPreferences(), denied: false };
export const notificationsForActor = (state: NotificationState, actor: string | null) => actor && state.actor === actor ? state : emptyNotifications;
export const notificationPollDelay = (failures: number) => Math.min(120_000, 30_000 * 2 ** Math.min(2, Math.max(0, failures)));
export function notificationActor(user: { id: string; status: string; role: string } | null | undefined) { return user ? `${user.id}:${user.status}:${user.role}` : null; }
const uuid = "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}";
const resourceRoute = new RegExp(`^/(?:checkout|orders|disputes|returns|seller/(?:products|orders|disputes|returns)|admin/(?:stores|orders|reports|disputes|returns)|account/reports)/${uuid}$`);
const reviewRoute = new RegExp(`^/(?:account|seller)/reviews\\?type=(?:PRODUCT_REVIEW|STORE_REVIEW)&reviewId=${uuid}$`);
export function safeNotificationUrl(value: string | null): string | null {
  if (!value || /[%\\\u0000-\u0020\u007f-\u009f]/.test(value) || !value.startsWith("/") || value.startsWith("//")) return null;
  if (value === "/account") return "/profile";
  return ["/profile", "/seller/application"].includes(value) || resourceRoute.test(value) || reviewRoute.test(value) ? value : null;
}
export function notificationQuery(filters: Filters, admin = false) {
  const params = new URLSearchParams({ unreadOnly: String(filters.unreadOnly), page: String(filters.page), pageSize: String(filters.pageSize) });
  if (!admin) params.set("context", filters.context);
  return params.toString();
}
export function createNotificationStore() {
  let state: NotificationState = { ...emptyNotifications }; let generation = 0; let sequence = 0;
  const revisions = { general: 0, admin: 0, preferences: 0 };
  const latest = { general: 0, admin: 0, preferences: 0 };
  const commands = new Map<string, Command>(); const listeners = new Set<() => void>();
  const watchers = { general: 0, admin: 0 };
  const emit = (next: NotificationState) => { state = next; listeners.forEach(listener => listener()); };
  const patch = (scope: "general" | "admin", change: Partial<Surface>) => emit({ ...state, [scope]: { ...state[scope], ...change } });
  const pref = (change: Partial<Preferences>) => emit({ ...state, preferences: { ...state.preferences, ...change } });
  const allowed = (admin = false) => !!state.actor && !state.denied && (!admin || state.actor.endsWith(":ACTIVE:ADMIN"));
  const path = (admin: boolean) => admin ? "/admin/notifications" : "/notifications";
  const commandId = (kind: string) => `${state.actor?.split(":")[0]}:${kind}`;
  const isCurrent = (epoch: number) => generation === epoch;
  const denial = (error: unknown) => {
    if (error instanceof ApiError && [401, 403].includes(error.status)) {
      generation += 1; emit({ ...state, general: blankSurface(), admin: blankSurface(), preferences: blankPreferences(), denied: true }); return true;
    } return false;
  };
  const retainCommand = (error: unknown, command: Command) => {
    const terminal = error instanceof ApiError && error.status === 409 && ["VERSION_CONFLICT", "VERSION_LIMIT_REACHED", "IDEMPOTENCY_CONFLICT", "IDEMPOTENCY_KEY_EXPIRED"].includes(error.code);
    const uncertain = !(error instanceof ApiError) || [0, 401, 403, 408].includes(error.status) || error.status >= 500 || error.code === "IDEMPOTENCY_IN_PROGRESS" || command.uncertain && !terminal;
    command.uncertain = uncertain; return uncertain;
  };
  const key = () => crypto.randomUUID();
  const store = {
    snapshot: () => state,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    watch(admin = false) { const scope = admin ? "admin" : "general"; watchers[scope] += 1; return () => { watchers[scope] = Math.max(0, watchers[scope] - 1); }; },
    hasAdminWatcher: () => watchers.admin > 0,
    setActor(actor: string | null) {
      if (state.actor === actor && !state.denied) return;
      generation += 1;
      for (const command of commands.values()) if (command.running) command.uncertain = true;
      const userId = actor?.split(":")[0];
      const general = blankSurface(); const admin = blankSurface(); const preferences = blankPreferences();
      general.pendingAll = !!commands.get(`${userId}:general`); admin.pendingAll = !!commands.get(`${userId}:admin`); preferences.pending = !!commands.get(`${userId}:preferences`);
      emit({ actor, general, admin, preferences, denied: false });
    },
    setFilters(filters: Filters, admin = false) {
      const scope = admin ? "admin" : "general";
      if (notificationQuery(state[scope].filters, admin) === notificationQuery(filters, admin)) return;
      latest[scope] += 1; patch(scope, { filters: { ...filters }, data: null, status: "idle" });
    },
    async refresh(admin = false, includeList = watchers[admin ? "admin" : "general"] > 0, remainingClamps = 1): Promise<void> {
      if (!allowed(admin) || state[admin ? "admin" : "general"].busy) return;
      const scope = admin ? "admin" : "general"; const epoch = generation; const revision = revisions[scope]; const request = ++latest[scope]; const filters = state[scope].filters;
      patch(scope, { status: "loading", error: null });
      try {
        const [unread, data] = await Promise.all([apiRequest<NotificationUnread>(`${path(admin)}/unread-count`), includeList ? apiRequest<NotificationPage>(`${path(admin)}?${notificationQuery(filters, admin)}`) : Promise.resolve(undefined)]);
        if (!isCurrent(epoch) || revisions[scope] !== revision || latest[scope] !== request) return;
        if (data && data.page > Math.max(1, Math.ceil(data.total / data.pageSize))) {
          patch(scope, { unread, data: null, filters: { ...filters, page: Math.max(1, Math.ceil(data.total / data.pageSize)) },
            status: remainingClamps > 0 ? "loading" : "error", error: remainingClamps > 0 ? null : "Список змінився під час оновлення. Оновіть його ще раз." });
          if (remainingClamps > 0) await store.refresh(admin, true, remainingClamps - 1);
          return;
        }
        patch(scope, { unread, ...(data ? { data } : {}), status: "ready", error: null, failures: 0 });
      } catch (error) {
        if (!isCurrent(epoch) || revisions[scope] !== revision || latest[scope] !== request || denial(error)) return;
        patch(scope, { status: "error", error: errorMessage(error), failures: state[scope].failures + 1 });
      }
    },
    async read(id: string, admin = false): Promise<boolean> {
      const scope = admin ? "admin" : "general";
      if (!allowed(admin) || state[scope].busy || state[scope].pendingAll) return false;
      const epoch = generation; revisions[scope] += 1; patch(scope, { busy: true, error: null });
      try {
        const receipt = await apiRequest<NotificationReadReceipt>(`${path(admin)}/${encodeURIComponent(id)}/read`, "POST", {});
        if (!isCurrent(epoch)) return false;
        revisions[scope] += 1;
        const data = state[scope].data;
        patch(scope, { busy: false, unread: null, data: data ? { ...data, items: data.items.map(item => item.id === receipt.id ? { ...item, readAt: receipt.readAt } : item) } : null });
        void store.refresh(admin, !!data); return true;
      } catch (error) {
        if (isCurrent(epoch) && !denial(error)) { revisions[scope] += 1; patch(scope, { busy: false, error: errorMessage(error) }); }
        return false;
      }
    },
    async readAll(admin = false): Promise<boolean> {
      const scope = admin ? "admin" : "general";
      if (!allowed(admin) || state[scope].busy || (state[scope].notice && !state[scope].data)) return false;
      const identity = commandId(scope); let command = commands.get(identity);
      if (command?.running) return false;
      if (!command) { command = { key: key(), body: admin ? {} : { context: state.general.filters.context }, running: false, uncertain: false }; commands.set(identity, command); }
      command.running = true; const epoch = generation; revisions[scope] += 1;
      patch(scope, { busy: true, pendingAll: true, error: null, notice: null });
      try {
        await apiRequest<NotificationReadAllReceipt>(`${path(admin)}/read-all`, "POST", command.body, { "Idempotency-Key": command.key });
        commands.delete(identity);
        if (!isCurrent(epoch)) return false;
        revisions[scope] += 1; patch(scope, { busy: false, pendingAll: false, data: null, unread: null });
        await store.refresh(admin, true); return true;
      } catch (error) {
        if (!retainCommand(error, command)) commands.delete(identity);
        if (isCurrent(epoch) && !denial(error)) {
          revisions[scope] += 1; patch(scope, { busy: false, pendingAll: commands.has(identity), error: errorMessage(error) });
          if (error instanceof ApiError && error.code === "IDEMPOTENCY_KEY_EXPIRED") {
            patch(scope, { data: null, unread: null, notice: expiredNotice });
            await store.refresh(admin, true);
          }
        }
        return false;
      } finally {
        command.running = false;
        if (!isCurrent(epoch) && commandId(scope) === identity) {
          patch(scope, { busy: false, pendingAll: commands.has(identity) });
          if (!commands.has(identity)) void store.refresh(admin, true);
        }
      }
    },
    async loadPreferences() {
      if (!allowed() || state.preferences.busy) return;
      const epoch = generation; const revision = revisions.preferences; const request = ++latest.preferences;
      pref({ status: "loading", error: null });
      try {
        const data = await apiRequest<NotificationPreferences>("/notification-preferences");
        if (isCurrent(epoch) && revision === revisions.preferences && request === latest.preferences) pref({ data, status: "ready" });
      } catch (error) {
        if (isCurrent(epoch) && revision === revisions.preferences && request === latest.preferences && !denial(error)) pref({ status: "error", error: errorMessage(error) });
      }
    },
    async savePreferences(input?: UpdateNotificationPreferencesInput): Promise<boolean> {
      if (!allowed() || state.preferences.busy || (state.preferences.notice && !state.preferences.data)) return false;
      const identity = commandId("preferences"); let command = commands.get(identity);
      if (command?.running) return false;
      if (!command) {
        if (!input) return false;
        command = { key: key(), body: { ...input }, running: false, uncertain: false }; commands.set(identity, command);
      }
      command.running = true; const epoch = generation; revisions.preferences += 1;
      pref({ busy: true, pending: true, saved: false, error: null, notice: null });
      try {
        const data = await apiRequest<NotificationPreferences>("/notification-preferences", "PATCH", command.body, { "Idempotency-Key": command.key });
        commands.delete(identity);
        if (!isCurrent(epoch)) return false;
        revisions.preferences += 1; pref({ data, status: "ready", busy: false, pending: false, saved: true }); return true;
      } catch (error) {
        if (!retainCommand(error, command)) commands.delete(identity);
        if (isCurrent(epoch) && !denial(error)) {
          revisions.preferences += 1;
          pref({ busy: false, pending: commands.has(identity), error: errorMessage(error) });
          if (error instanceof ApiError && error.status === 409 && error.code === "VERSION_CONFLICT") {
            pref({ data: null }); await store.loadPreferences();
            if (isCurrent(epoch)) pref({ error: state.preferences.data
              ? "Налаштування змінилися в іншій вкладці. Завантажено актуальну версію; перевірте вибір і збережіть знову."
              : "Налаштування змінилися в іншій вкладці. Актуальну версію не вдалося завантажити. Повторіть завантаження, перш ніж зберігати зміни." });
          }
          if (error instanceof ApiError && error.code === "IDEMPOTENCY_KEY_EXPIRED") {
            pref({ data: null, notice: expiredNotice }); await store.loadPreferences();
          }
        } return false;
      } finally {
        command.running = false;
        if (!isCurrent(epoch) && commandId("preferences") === identity) {
          pref({ busy: false, pending: commands.has(identity) });
          if (!commands.has(identity)) void store.loadPreferences();
        }
      }
    },
  };
  return store;
}
