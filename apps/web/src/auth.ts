import { useSyncExternalStore } from "react";
import type { AnalyticsViewInput, CheckoutBusinessErrorDetails, ReportAlreadyOpenDetails } from "@marketplace/shared";
type BusinessErrorDetails = CheckoutBusinessErrorDetails | ReportAlreadyOpenDetails;

export type User = {
  id: string; email: string; firstName: string; lastName: string;
  displayName: string | null; phone: string | null;
  role: "USER" | "ADMIN"; status: "ACTIVE" | "BLOCKED";
  blockedReason: string | null; emailVerifiedAt: string | null; createdAt: string;
};
type Session = { user: User; accessToken: string; expiresIn: number };
type AuthState = { status: "loading" | "authenticated" | "anonymous" | "unavailable"; user: User | null; message?: string };
type ErrorDetail = { field: string; message: string };

export class ApiError extends Error {
  constructor(public status: number, public code: string, message: string, public details: ErrorDetail[] = [], public businessDetails?: BusinessErrorDetails) { super(message); }
}

// Access credentials live only in this module. The refresh cookie is managed by the server.
let accessToken: string | null = null;
let expiresAt = 0;
let generation = 0;
let state: AuthState = { status: "loading", user: null };
let initialized = false;
let refreshFlight: Promise<void> | null = null;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
const emit = (next: AuthState) => { state = next; listeners.forEach(listener => listener()); };
export const useAuth = () => useSyncExternalStore(subscribe, () => state);

function clearSession(message?: string) {
  generation += 1;
  accessToken = null;
  expiresAt = 0;
  emit({ status: "anonymous", user: null, message });
}

const sessionChannel = typeof BroadcastChannel !== "undefined" ? new BroadcastChannel("kram-session") : null;
sessionChannel?.addEventListener("message", event => {
  if (event.data === "signed-out") clearSession("Сесію завершено в іншій вкладці. Увійдіть знову.");
});

async function requestApi<T>(path: string, method: string, body?: unknown, bearer?: string | null, headers?: Record<string, string>, responseType: "json" | "blob" = "json"): Promise<T> {
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), 20_000);
  try {
    const binary = typeof Blob !== "undefined" && body instanceof Blob;
    const response = await fetch(`/api/v1${path}`, {
      method, credentials: "same-origin", cache: "no-store", signal: controller.signal,
      headers: { ...(body === undefined ? {} : { "Content-Type": binary ? (body as Blob).type : "application/json" }), ...headers, ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}) },
      ...(body === undefined ? {} : { body: binary ? body as Blob : JSON.stringify(body) }),
    });
    if (response.ok && responseType === "blob") return await response.blob() as T;
    const payload = response.status === 204 ? undefined : await response.json().catch(() => undefined);
    if (!response.ok) {
      const error = payload?.error;
      throw new ApiError(response.status, typeof error?.code === "string" ? error.code : "REQUEST_FAILED",
        typeof error?.message === "string" ? error.message : "Сервіс тимчасово недоступний. Спробуйте ще раз.",
        Array.isArray(error?.details) ? error.details.filter((item: ErrorDetail) => typeof item?.field === "string" && typeof item?.message === "string") : [],
        error?.details && typeof error.details === "object" && !Array.isArray(error.details) ? error.details as BusinessErrorDetails : undefined);
    }
    if (response.status !== 204 && !payload?.data) throw new ApiError(502, "INVALID_RESPONSE", "Не вдалося отримати відповідь сервісу. Спробуйте ще раз.");
    return payload?.data as T;
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(0, "NETWORK_ERROR", "Немає з’єднання із сервісом. Перевірте інтернет і спробуйте ще раз.");
  } finally { window.clearTimeout(timeout); }
}

// Auth endpoints keep their existing prefix; business APIs share the same session machinery.
const request = <T,>(path: string, method: string, body?: unknown, bearer?: string | null) => requestApi<T>(`/auth${path}`, method, body, bearer);

function acceptSession(session: Session) {
  // A shared refresh cookie can now belong to a different account in another tab.
  // Invalidate requests started with the previous identity before publishing it.
  if (state.user && state.user.id !== session.user.id) generation += 1;
  accessToken = session.accessToken;
  expiresAt = Date.now() + session.expiresIn * 1000;
  emit({ status: "authenticated", user: session.user });
}

export function refreshSession(): Promise<void> {
  if (refreshFlight) return refreshFlight;
  const currentGeneration = generation;
  const refresh = async () => {
    const session = await request<Session>("/refresh", "POST");
    if (generation === currentGeneration) acceptSession(session);
  };
  // Shared cookies rotate across tabs too; Web Locks serializes their refreshes where supported.
  const performRefresh = async (): Promise<void> => {
    if (navigator.locks) await navigator.locks.request("kram-refresh", refresh);
    else await refresh();
  };
  const flight: Promise<void> = performRefresh()
    .catch(error => {
      if (generation === currentGeneration) {
        if (error instanceof ApiError && error.status === 401) clearSession();
        else if (!state.user) emit({ status: "unavailable", user: null, message: errorMessage(error) });
      }
      throw error;
    }).finally(() => { refreshFlight = null; });
  refreshFlight = flight;
  return flight;
}

export async function initializeAuth() {
  if (initialized) return;
  initialized = true;
  await restoreSession();
}

export async function restoreSession() {
  if (!state.user) emit({ status: "loading", user: null });
  try { await refreshSession(); } catch { /* The session state carries the recoverable error. */ }
}

async function sessionRequest<T>(path: string, method: string, body?: unknown, headers?: Record<string, string>, responseType: "json" | "blob" = "json", isCurrent?: () => boolean): Promise<T> {
  const currentGeneration = generation;
  const assertCurrentIdentity = (mayHaveWritten = false) => {
    // Once a mutation was sent, a different identity may mask its response but
    // cannot prove it failed. Keep the original idempotency key recoverable.
    if (currentGeneration !== generation) throw new ApiError(mayHaveWritten ? 0 : 401, "SESSION_CHANGED",
      mayHaveWritten ? "Обліковий запис змінився. Увійдіть у попередній, щоб уточнити результат дії." : "Обліковий запис змінився. Повторіть дію у поточній сесії.");
  };
  if (!accessToken || expiresAt <= Date.now() + 10_000) await refreshSession();
  assertCurrentIdentity();
  const sentToken = accessToken;
  const assertCurrentRequest = () => { if (isCurrent && !isCurrent()) throw new ApiError(409, "STALE_ANALYTICS_VIEW", "Перегляд сторінки вже завершено."); };
  try {
    assertCurrentRequest();
    const result = await requestApi<T>(path, method, body, sentToken, headers, responseType);
    assertCurrentIdentity(!["GET", "HEAD"].includes(method));
    return result;
  }
  catch (error) {
    if (!(error instanceof ApiError) || error.status !== 401) throw error;
    if (currentGeneration !== generation) throw error;
    // A concurrent request may have already refreshed this exact expired token.
    if (sentToken === accessToken) await refreshSession();
    assertCurrentIdentity();
    try {
      assertCurrentRequest();
      const result = await requestApi<T>(path, method, body, accessToken, headers, responseType);
      assertCurrentIdentity(!["GET", "HEAD"].includes(method));
      return result;
    }
    catch (retryError) {
      if (retryError instanceof ApiError && retryError.status === 401 && currentGeneration === generation) {
        clearSession("Сесія завершилась. Увійдіть знову.");
      }
      throw retryError;
    }
  }
}

export const apiRequest = <T,>(path: string, method = "GET", body?: unknown, headers?: Record<string, string>) => sessionRequest<T>(path, method, body, headers);
export const analyticsViewRequest = <T,>(body: AnalyticsViewInput, isCurrent: () => boolean) => sessionRequest<T>("/analytics/views", "POST", body, undefined, "json", isCurrent);

// Private media uses the same refresh and 401 handling as JSON. Credentials never leave this module.
export const apiBlob = (path: string) => sessionRequest<Blob>(path, "GET", undefined, undefined, "blob");

const authenticated = <T,>(path: string, method = "GET", body?: unknown) => apiRequest<T>(`/auth${path}`, method, body);

export async function signIn(input: { email: string; password: string }) {
  if (refreshFlight) await refreshFlight.catch(() => undefined);
  const currentGeneration = ++generation;
  const session = await request<Session>("/login", "POST", input);
  if (currentGeneration === generation) acceptSession(session);
}

export async function register(input: { email: string; password: string; firstName: string; lastName: string }) {
  if (refreshFlight) await refreshFlight.catch(() => undefined);
  const currentGeneration = ++generation;
  const session = await request<Session>("/register", "POST", input);
  if (currentGeneration === generation) acceptSession(session);
}

export async function loadProfile() {
  const currentGeneration = generation;
  const { user } = await authenticated<{ user: User }>("/me");
  if (currentGeneration === generation && accessToken) emit({ status: "authenticated", user });
}

export async function signOut(everywhere = false) {
  if (refreshFlight) await refreshFlight.catch(() => undefined);
  if (everywhere) await authenticated<void>("/logout-all", "POST");
  else await request<void>("/logout", "POST", undefined, accessToken);
  clearSession();
  sessionChannel?.postMessage("signed-out");
}

export const forgotPassword = (email: string) => request<{ message: string }>("/forgot-password", "POST", { email });
export const requestVerification = () => authenticated<{ message: string }>("/request-email-verification", "POST", {});
export async function resetPassword(token: string, password: string) {
  await request<void>("/reset-password", "POST", { token, password });
  clearSession();
  sessionChannel?.postMessage("signed-out");
}
export const verifyEmail = (token: string) => request<void>("/verify-email", "POST", { token });

export function errorMessage(error: unknown) {
  return error instanceof ApiError ? error.message : "Не вдалося виконати дію. Спробуйте ще раз.";
}

export function safeReturnUrl(value: string | null): string {
  if (!value || !value.startsWith("/") || value.startsWith("//") || /[\\\u0000-\u0020]/.test(value)) return "/profile";
  try {
    const decoded = decodeURIComponent(value);
    // Encoded spaces are ordinary search text; controls and backslashes remain unsafe.
    if (decoded.startsWith("//") || /[\\\u0000-\u001f\u007f]/.test(decoded)) return "/profile";
    const url = new URL(value, window.location.origin);
    if (url.origin !== window.location.origin || /^\/(?:login|register|forgot-password|reset-password|verify-email)(?:\/|$)/.test(url.pathname)) return "/profile";
    return `${url.pathname}${url.search}${url.hash}`;
  } catch { return "/profile"; }
}
