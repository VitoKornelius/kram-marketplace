import { Prisma } from "../generated/prisma/client.js";
import type { Tx } from "../checkout/locks.js";
import { inconsistentFinance } from "../admin-operations/finance.js";

/** Validate own history and its payment parents, never unrelated stores' graphs. */
export async function assertSellerFinanceLineage(tx: Tx, storeId: string): Promise<void> {
  const [check] = await tx.$queryRaw<{ invalid: boolean }[]>(Prisma.sql`
    WITH own_orders AS (SELECT * FROM "StoreOrder" WHERE "storeId" = ${storeId}::uuid),
    own_allocations AS (SELECT a.* FROM "PaymentAllocation" a WHERE a."storeId" = ${storeId}::uuid
      OR EXISTS (SELECT 1 FROM own_orders o WHERE o.id = a."storeOrderId")),
    parents AS (SELECT c.* FROM "CheckoutOrder" c WHERE EXISTS (SELECT 1 FROM own_orders o WHERE o."checkoutOrderId" = c.id)
      OR EXISTS (SELECT 1 FROM own_allocations a WHERE a."checkoutOrderId" = c.id))
    SELECT EXISTS (
      SELECT 1 FROM own_allocations a LEFT JOIN "Payment" p ON p.id = a."paymentId"
      LEFT JOIN "CheckoutOrder" c ON c.id = a."checkoutOrderId" LEFT JOIN "StoreOrder" o ON o.id = a."storeOrderId"
      WHERE p.id IS NULL OR c.id IS NULL OR o.id IS NULL OR a."storeId" <> ${storeId}::uuid OR o."storeId" <> ${storeId}::uuid
        OR c.status <> 'PAID' OR c."paidAt" IS NULL OR p."paidAt" IS NULL
        OR c."successfulPaymentId" IS DISTINCT FROM p.id OR p."checkoutOrderId" <> c.id OR o."checkoutOrderId" <> c.id
        OR o."buyerId" <> c."buyerId" OR a.currency <> 'UAH' OR o.currency <> 'UAH'
        OR a."grossAmountMinor" <> o."itemsSubtotalMinor" OR a."commissionRateBps" <> o."commissionRateBps"
        OR a."platformFeeMinor" <> o."platformFeeMinor" OR a."sellerAmountMinor" <> o."sellerAmountMinor"
        OR a."grossAmountMinor" < 0 OR a."platformFeeMinor" < 0 OR a."sellerAmountMinor" < 0
        OR a."grossAmountMinor"::numeric <> a."platformFeeMinor"::numeric + a."sellerAmountMinor"::numeric
        OR a."commissionRateBps" NOT BETWEEN 0 AND 10000
        OR NOT ((a.status = 'HELD' AND o.status IN ('PAID','CONFIRMED','PROCESSING','SHIPPED'))
          OR (a.status = 'DISPUTED' AND o.status = 'DISPUTED')
          OR (a.status IN ('RELEASED','PAID_OUT') AND o.status = 'COMPLETED')
          OR (a.status = 'REFUNDED' AND o.status IN ('CANCELLED','REFUNDED')))
        OR a.status = 'REFUNDED' AND (a."refundedAt" IS NULL OR a."refundedAt" < p."paidAt")
        OR a.status IN ('RELEASED','PAID_OUT') AND (a."releasedAt" IS NULL OR a."releasedAt" < p."paidAt" OR o."completedAt" IS NULL)
        OR a.status = 'PAID_OUT' AND (a."paidOutAt" IS NULL OR a."paidOutAt" < a."releasedAt")
        OR o."shippedAt" < p."paidAt" OR o."completedAt" < p."paidAt"
      UNION ALL
      SELECT 1 FROM own_orders o JOIN "CheckoutOrder" c ON c.id = o."checkoutOrderId"
        LEFT JOIN own_allocations a ON a."storeOrderId" = o.id
      WHERE (c.status = 'PAID' OR o.status IN ('PAID','CONFIRMED','PROCESSING','SHIPPED','COMPLETED','DISPUTED','REFUNDED'))
        AND (a.id IS NULL OR o."buyerId" <> c."buyerId")
      UNION ALL
      SELECT 1 FROM "Payment" p JOIN parents c ON c.id = p."checkoutOrderId"
      WHERE (p."paidAt" IS NOT NULL OR p.status IN ('PAID','PARTIALLY_REFUNDED','REFUNDED') OR c."successfulPaymentId" = p.id) AND (
        p."paidAt" IS NULL OR p.status NOT IN ('PAID','PARTIALLY_REFUNDED','REFUNDED') OR p.currency <> 'UAH' OR p.provider <> 'DEMO'
        OR c.status <> 'PAID' OR c."paidAt" IS NULL OR c.currency <> 'UAH' OR c."successfulPaymentId" IS DISTINCT FROM p.id
        OR p."totalAmountMinor" < 0 OR p."totalAmountMinor" <> c."totalAmountMinor"
        OR p."totalAmountMinor"::numeric <> (SELECT COALESCE(sum(a."grossAmountMinor"::numeric),0) FROM "PaymentAllocation" a WHERE a."paymentId" = p.id)
        OR NOT EXISTS (SELECT 1 FROM "PaymentAllocation" a WHERE a."paymentId" = p.id)
        OR p.status = 'PAID' AND EXISTS (SELECT 1 FROM "PaymentAllocation" a WHERE a."paymentId" = p.id AND a.status = 'REFUNDED')
        OR p.status = 'REFUNDED' AND EXISTS (SELECT 1 FROM "PaymentAllocation" a WHERE a."paymentId" = p.id AND a.status <> 'REFUNDED')
        OR p.status = 'PARTIALLY_REFUNDED' AND (NOT EXISTS (SELECT 1 FROM "PaymentAllocation" a WHERE a."paymentId" = p.id AND a.status = 'REFUNDED')
          OR NOT EXISTS (SELECT 1 FROM "PaymentAllocation" a WHERE a."paymentId" = p.id AND a.status <> 'REFUNDED')))
      UNION ALL
      SELECT 1 FROM parents c LEFT JOIN "Payment" p ON p.id = c."successfulPaymentId"
      WHERE (c.status = 'PAID' OR c."paidAt" IS NOT NULL OR c."successfulPaymentId" IS NOT NULL)
        AND (c.status <> 'PAID' OR c."paidAt" IS NULL OR p.id IS NULL OR p."checkoutOrderId" <> c.id OR p."paidAt" IS NULL)
      UNION ALL
      SELECT 1 FROM own_orders o JOIN own_allocations a ON a."storeOrderId" = o.id
      WHERE NOT EXISTS (SELECT 1 FROM "OrderItem" i WHERE i."storeOrderId" = o.id)
        OR o."itemsSubtotalMinor"::numeric <> (SELECT COALESCE(sum(i."lineTotalMinor"::numeric),0) FROM "OrderItem" i WHERE i."storeOrderId" = o.id)
        OR EXISTS (SELECT 1 FROM "OrderItem" i WHERE i."storeOrderId" = o.id AND (i."storeId" <> o."storeId" OR i.currency <> 'UAH'
          OR i.quantity <= 0 OR i."unitPriceMinor" < 0 OR i."lineTotalMinor"::numeric <> i.quantity::numeric * i."unitPriceMinor"::numeric))
    ) AS invalid`);
  if (!check || check.invalid) inconsistentFinance();
}
