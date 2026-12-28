import type { AdminFinanceBucketDTO, AdminFinanceDTO, PaymentAllocationStatus } from "@marketplace/shared";
import { Prisma } from "../generated/prisma/client.js";
import type { Tx } from "../checkout/locks.js";
import { ApiError } from "../errors.js";

export function inconsistentFinance(): never {
  throw new ApiError(503, "FINANCE_DATA_INCONSISTENT", "Фінансові дані тимчасово недоступні. Потрібна перевірка узгодженості.");
}
export function safeCount(value: bigint | number | string): number {
  const count = BigInt(value);
  if (count < 0n || count > BigInt(Number.MAX_SAFE_INTEGER)) inconsistentFinance();
  return Number(count);
}
/** All money stays numeric in PostgreSQL and decimal text at the transport boundary. */
export async function assertFinanceLineage(tx: Tx): Promise<void> {
  const [check] = await tx.$queryRaw<{ invalid: boolean }[]>(Prisma.sql`
    SELECT EXISTS (
      SELECT 1 FROM "Payment" p JOIN "CheckoutOrder" c ON c."id" = p."checkoutOrderId"
      WHERE p."currency" <> 'UAH' OR p."provider" <> 'DEMO' OR p."totalAmountMinor" < 0
        OR (p."paidAt" IS NOT NULL OR p."status" IN ('PAID', 'PARTIALLY_REFUNDED', 'REFUNDED')
          OR c."successfulPaymentId" = p."id") AND (
          p."paidAt" IS NULL OR p."status" NOT IN ('PAID', 'PARTIALLY_REFUNDED', 'REFUNDED')
          OR c."status" <> 'PAID' OR c."paidAt" IS NULL OR c."successfulPaymentId" IS DISTINCT FROM p."id"
          OR c."currency" <> 'UAH' OR p."totalAmountMinor" <> c."totalAmountMinor"
          OR NOT EXISTS (SELECT 1 FROM "PaymentAllocation" a WHERE a."paymentId" = p."id")
          OR p."totalAmountMinor"::numeric <> (SELECT COALESCE(sum(a."grossAmountMinor"), 0) FROM "PaymentAllocation" a WHERE a."paymentId" = p."id")
          OR p."status" = 'PAID' AND EXISTS (SELECT 1 FROM "PaymentAllocation" a WHERE a."paymentId" = p."id" AND a."status" = 'REFUNDED')
          OR p."status" = 'REFUNDED' AND EXISTS (SELECT 1 FROM "PaymentAllocation" a WHERE a."paymentId" = p."id" AND a."status" <> 'REFUNDED')
          OR p."status" = 'PARTIALLY_REFUNDED' AND (
            NOT EXISTS (SELECT 1 FROM "PaymentAllocation" a WHERE a."paymentId" = p."id" AND a."status" = 'REFUNDED')
            OR NOT EXISTS (SELECT 1 FROM "PaymentAllocation" a WHERE a."paymentId" = p."id" AND a."status" <> 'REFUNDED')))
      UNION ALL
      SELECT 1 FROM "CheckoutOrder" c LEFT JOIN "Payment" p ON p."id" = c."successfulPaymentId"
      WHERE (c."status" = 'PAID' OR c."paidAt" IS NOT NULL OR c."successfulPaymentId" IS NOT NULL)
        AND (c."status" <> 'PAID' OR c."paidAt" IS NULL OR p."id" IS NULL
          OR p."checkoutOrderId" <> c."id" OR p."paidAt" IS NULL OR c."currency" <> 'UAH'
          OR NOT EXISTS (SELECT 1 FROM "StoreOrder" o WHERE o."checkoutOrderId" = c."id"))
      UNION ALL
      SELECT 1 FROM "PaymentAllocation" a
        JOIN "Payment" p ON p."id" = a."paymentId"
        JOIN "CheckoutOrder" c ON c."id" = a."checkoutOrderId"
        JOIN "StoreOrder" o ON o."id" = a."storeOrderId"
      WHERE c."status" <> 'PAID' OR c."paidAt" IS NULL OR p."paidAt" IS NULL
        OR c."successfulPaymentId" IS DISTINCT FROM p."id" OR p."checkoutOrderId" <> c."id"
        OR o."checkoutOrderId" <> c."id" OR o."buyerId" <> c."buyerId" OR o."storeId" <> a."storeId"
        OR a."currency" <> 'UAH' OR o."currency" <> 'UAH'
        OR a."grossAmountMinor" <> o."itemsSubtotalMinor" OR a."commissionRateBps" <> o."commissionRateBps"
        OR a."platformFeeMinor" <> o."platformFeeMinor" OR a."sellerAmountMinor" <> o."sellerAmountMinor"
        OR a."grossAmountMinor" < 0 OR a."platformFeeMinor" < 0 OR a."sellerAmountMinor" < 0
        OR a."grossAmountMinor"::numeric <> a."platformFeeMinor"::numeric + a."sellerAmountMinor"::numeric
        OR a."commissionRateBps" NOT BETWEEN 0 AND 10000
        OR NOT ((a."status" = 'HELD' AND o."status" IN ('PAID', 'CONFIRMED', 'PROCESSING', 'SHIPPED'))
          OR (a."status" = 'DISPUTED' AND o."status" = 'DISPUTED')
          OR (a."status" IN ('RELEASED', 'PAID_OUT') AND o."status" = 'COMPLETED')
          OR (a."status" = 'REFUNDED' AND o."status" IN ('CANCELLED', 'REFUNDED')))
      UNION ALL
      SELECT 1 FROM "StoreOrder" o JOIN "CheckoutOrder" c ON c."id" = o."checkoutOrderId"
        LEFT JOIN "PaymentAllocation" a ON a."storeOrderId" = o."id"
      WHERE c."status" = 'PAID' AND (a."id" IS NULL OR o."buyerId" <> c."buyerId")
    ) AS invalid`);
  if (!check || check.invalid) inconsistentFinance();
}

const allocationStatuses: PaymentAllocationStatus[] = ["HELD", "DISPUTED", "RELEASED", "REFUNDED", "PAID_OUT"];
export async function readFinance(tx: Tx, asOf: Date): Promise<AdminFinanceDTO> {
  await assertFinanceLineage(tx);
  // No allocation or item join here: each successful payment contributes once.
  const [payments] = await tx.$queryRaw<{ count: bigint; gross: string }[]>(Prisma.sql`
    SELECT count(*) AS count, COALESCE(sum(p."totalAmountMinor"), 0)::text AS gross
    FROM "Payment" p WHERE p."paidAt" IS NOT NULL`);
  const buckets = await tx.$queryRaw<{ status: PaymentAllocationStatus; count: bigint; gross: string; fee: string; seller: string }[]>(Prisma.sql`
    SELECT "status", count(*) AS count, COALESCE(sum("grossAmountMinor"), 0)::text AS gross,
      COALESCE(sum("platformFeeMinor"), 0)::text AS fee, COALESCE(sum("sellerAmountMinor"), 0)::text AS seller
    FROM "PaymentAllocation" GROUP BY "status"`);
  if (!payments) inconsistentFinance();
  const byStatus = Object.fromEntries(allocationStatuses.map(status => [status,
    { count: 0, grossMinor: "0", feeSnapshotMinor: "0", sellerSnapshotMinor: "0" }])) as Record<PaymentAllocationStatus, AdminFinanceBucketDTO>;
  let allocated = 0n, count = 0n;
  for (const row of buckets) {
    if (!allocationStatuses.includes(row.status)) inconsistentFinance();
    byStatus[row.status] = { count: safeCount(row.count), grossMinor: row.gross, feeSnapshotMinor: row.fee, sellerSnapshotMinor: row.seller };
    allocated += BigInt(row.gross); count += row.count;
  }
  const gross = BigInt(payments.gross), refunded = BigInt(byStatus.REFUNDED.grossMinor);
  if (gross !== allocated || refunded > gross) inconsistentFinance();
  return { period: "ALL_TIME", currency: "UAH", provider: "DEMO", asOf: asOf.toISOString(),
    successfulPaymentCount: safeCount(payments.count), allocationCount: safeCount(count),
    grossPaidMinor: gross.toString(), allocatedGrossMinor: allocated.toString(), refundedMinor: refunded.toString(),
    netPaidMinor: (gross - refunded).toString(),
    earnedPlatformFeeMinor: (BigInt(byStatus.RELEASED.feeSnapshotMinor) + BigInt(byStatus.PAID_OUT.feeSnapshotMinor)).toString(),
    releasedSellerMinor: byStatus.RELEASED.sellerSnapshotMinor, byStatus, hasReservedPaidOut: byStatus.PAID_OUT.count > 0 };
}
