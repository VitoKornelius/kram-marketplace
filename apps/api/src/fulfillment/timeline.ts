import { z } from "zod";
import type { OrderHistoryDTO } from "@marketplace/shared";
import type { OrderStatusHistory, StoreOrderStatus } from "../generated/prisma/client.js";
import { transitions } from "./state.js";

const base = { schemaVersion: z.literal(1), orderVersion: z.number().int().min(1).max(2147483647) };
const metadata = z.discriminatedUnion("action", [
  z.object({ ...base, action: z.literal("CONFIRM") }).strict(),
  z.object({ ...base, action: z.literal("START_PROCESSING") }).strict(),
  z.object({ ...base, action: z.literal("SHIP"), carrier: z.string().min(1).max(80), trackingNumber: z.string().min(1).max(120) }).strict(),
  z.object({ ...base, action: z.literal("CONFIRM_RECEIPT"), acknowledgementVersion: z.literal(1) }).strict(),
]);
const returnHistoryMetadata = z.discriminatedUnion("action", [
  z.object({ ...base, action: z.literal("RETURN_REFUND"), returnId: z.string().uuid(), returnVersion: z.number().int().min(2), disputeId: z.string().uuid().optional() }).strict(),
  z.object({ ...base, action: z.literal("DENY_RECEIPT_AND_RELEASE"), returnId: z.string().uuid(), returnVersion: z.number().int().min(1),
    disputeId: z.string().uuid(), disputeVersion: z.number().int().min(1) }).strict(),
]);
function historyVersion(event: OrderStatusHistory, currentVersion: number): number | null {
  const physical = returnHistoryMetadata.safeParse(event.metadata);
  if (physical.success) {
    const value = physical.data;
    const matches = value.action === "RETURN_REFUND" ? event.toStatus === "REFUNDED" && ["SHIPPED", "DISPUTED"].includes(event.fromStatus ?? "")
      && ["STORE", "ADMIN"].includes(event.actorType) : event.fromStatus === "DISPUTED" && event.toStatus === "COMPLETED" && event.actorType === "ADMIN";
    return matches && value.orderVersion <= currentVersion ? value.orderVersion : null;
  }
  const parsed = metadata.safeParse(event.metadata); if (!parsed.success) return null;
  const value = parsed.data, transition = transitions[value.action];
  return value.orderVersion <= currentVersion && event.fromStatus === transition.from && event.toStatus === transition.to
    && event.actorType === (value.action === "CONFIRM_RECEIPT" ? "BUYER" : "STORE") ? value.orderVersion : null;
}
/** Tied history uses the domain chain and validated versions; UUIDs never imply time. */
export function orderTimeline(events: OrderStatusHistory[], currentVersion: number): OrderHistoryDTO[] {
  const sorted = [...events].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  const result: OrderStatusHistory[] = [];
  let previous: StoreOrderStatus | null = null;
  for (let index = 0; index < sorted.length;) {
    const time = sorted[index]!.createdAt.getTime(), tied: OrderStatusHistory[] = [];
    while (index < sorted.length && sorted[index]!.createdAt.getTime() === time) tied.push(sorted[index++]!);
    while (tied.length) {
      // Distinct new versions have authoritative order, including when the DB clock ties.
      const versions = tied.map(event => ({ event, version: historyVersion(event, currentVersion) }));
      const numbered = versions.filter((entry): entry is { event: OrderStatusHistory; version: number } => entry.version !== null);
      const minimum = numbered.length ? Math.min(...numbered.map(entry => entry.version)) : null;
      const candidates = tied.filter(event => event.fromStatus === previous && (historyVersion(event, currentVersion) === null
        || historyVersion(event, currentVersion) === minimum));
      let next = candidates.length === 1 ? candidates[0] : undefined;
      if (!next) {
        const starts = tied.filter(event => !tied.some(other => other !== event && other.toStatus === event.fromStatus)
          && (historyVersion(event, currentVersion) === null || historyVersion(event, currentVersion) === minimum));
        if (starts.length === 1) next = starts[0];
      }
      // Ambiguous or incomplete legacy history stays as recorded; fromStatus preserves any visible gap.
      next ??= tied[0]!;
      tied.splice(tied.indexOf(next), 1); result.push(next); previous = next.toStatus;
    }
  }
  return result.map(event => ({ id: event.id, fromStatus: event.fromStatus, toStatus: event.toStatus,
    actorType: event.actorType, createdAt: event.createdAt.toISOString() }));
}
