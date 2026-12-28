import type { AnalyticsViewInput, AnalyticsViewReceipt } from "@marketplace/shared";
import { analyticsViewRequest } from "../auth";

/** Only the public target crosses the trust boundary; session and metadata belong to the server. */
export async function sendPublicView(input: AnalyticsViewInput, authenticated: boolean, isCurrent: () => boolean, signal: AbortSignal): Promise<void> {
  const body: AnalyticsViewInput = input.eventType === "STORE_VIEW"
    ? { eventType: "STORE_VIEW", storeId: input.storeId }
    : { eventType: "PRODUCT_VIEW", productId: input.productId, ...(input.variantId ? { variantId: input.variantId } : {}) };
  try {
    if (!isCurrent() || signal.aborted) return;
    if (authenticated) await analyticsViewRequest<AnalyticsViewReceipt>(body, () => !signal.aborted && isCurrent());
    else await fetch("/api/v1/analytics/views", { method: "POST", credentials: "same-origin", cache: "no-store", signal,
      headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  } catch { /* Analytics never interrupts browsing or retries as a different identity. */ }
}
