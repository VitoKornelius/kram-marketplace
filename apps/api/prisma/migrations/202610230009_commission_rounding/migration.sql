-- numeric division can round a large quotient before floor() sees it. Exact
-- nonnegative integer division implements ROUND_HALF_UP across the Int64 range.
-- Validate existing rows; never rewrite historical financial amounts.
BEGIN;
ALTER TABLE "StoreOrder" DROP CONSTRAINT "StoreOrder_financial_snapshot";
ALTER TABLE "StoreOrder" ADD CONSTRAINT "StoreOrder_financial_snapshot" CHECK (
  "itemsSubtotalMinor" >= 0 AND "platformFeeMinor" >= 0 AND "sellerAmountMinor" >= 0
  AND "commissionRateBps" BETWEEN 0 AND 10000 AND "currency" = 'UAH'
  AND "platformFeeMinor"::numeric + "sellerAmountMinor"::numeric = "itemsSubtotalMinor"::numeric
  AND "platformFeeMinor"::numeric = div("itemsSubtotalMinor"::numeric * "commissionRateBps" + 5000, 10000)
);
ALTER TABLE "PaymentAllocation" DROP CONSTRAINT "PaymentAllocation_financial_snapshot";
ALTER TABLE "PaymentAllocation" ADD CONSTRAINT "PaymentAllocation_financial_snapshot" CHECK (
  "grossAmountMinor" >= 0 AND "platformFeeMinor" >= 0 AND "sellerAmountMinor" >= 0
  AND "commissionRateBps" BETWEEN 0 AND 10000 AND "currency" = 'UAH' AND "version" >= 0
  AND "platformFeeMinor"::numeric + "sellerAmountMinor"::numeric = "grossAmountMinor"::numeric
  AND "platformFeeMinor"::numeric = div("grossAmountMinor"::numeric * "commissionRateBps" + 5000, 10000)
);
COMMIT;
