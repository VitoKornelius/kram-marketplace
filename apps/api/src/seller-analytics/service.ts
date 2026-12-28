import type { SellerAnalyticsPeriodInput, SellerAnalyticsProductsInput, SellerAnalyticsProductsDTO, SellerAnalyticsOverviewDTO,
  SellerFinanceDTO, SellerFinanceTransactionsInput, SellerFinanceTransactionsDTO } from "@marketplace/shared";
import type { IdentityContext } from "../checkout/locks.js";
import { base, snapshot } from "./context.js";
import { readBalances, readMetrics, readSeries, readTransactions } from "./finance.js";
import { productTotal, readProducts } from "./products.js";
import { readAttention, readFulfillment, readLatest, readRatings, readResolutions, readStock } from "./overview.js";
import { readBehavior, readCollectionCoverage } from "./behavior.js";

export function getSellerOverview(context: IdentityContext, input: SellerAnalyticsPeriodInput): Promise<SellerAnalyticsOverviewDTO> {
  return snapshot(context, input, async s => {
    const metrics = await readMetrics(s), balances = await readBalances(s), series = await readSeries(s);
    const fulfillment = await readFulfillment(s), ratings = await readRatings(s), resolutions = await readResolutions(s);
    const current = await readAttention(s), stock = await readStock(s), latestOrders = await readLatest(s);
    const byCompletedUnits = await readProducts(s, "COMPLETED_UNITS", 5), byCompletedAmount = await readProducts(s, "COMPLETED_AMOUNT", 5);
    const behavior = await readBehavior(s, metrics.paidOrders, fulfillment.fulfillment.COMPLETED, series);
    current.attention.push(
      { key: "stockPositiveLow", label: "SKU закінчуються (понад 0)", count: stock.positiveLow, href: "/seller/products?view=inventory&stockState=LOW" },
      { key: "stockOut", label: "SKU немає в наявності", count: stock.out, href: "/seller/products?view=inventory&stockState=OUT" },
      { key: "awaitingReply", label: "Відгуки магазину без офіційної відповіді", count: ratings.awaitingReply, href: "/seller/reviews?type=STORE_REVIEW&status=PUBLISHED&reply=ABSENT" });
    return { ...base(s), metrics, balances, series, ...fulfillment, ratings, resolutions, ...current, stock, latestOrders,
      topProducts: { byCompletedUnits, byCompletedAmount },
      behavior };
  });
}
export function getSellerProducts(context: IdentityContext, input: SellerAnalyticsProductsInput): Promise<SellerAnalyticsProductsDTO> {
  return snapshot(context, input, async s => ({ ...base(s), items: await readProducts(s, input.sort, input.pageSize, (input.page - 1) * input.pageSize),
    total: await productTotal(s), page: input.page, pageSize: input.pageSize, sort: input.sort, behaviorAvailable: true,
    ...await readCollectionCoverage(s) }));
}
export function getSellerFinance(context: IdentityContext, input: SellerAnalyticsPeriodInput): Promise<SellerFinanceDTO> {
  return snapshot(context, input, async s => {
    const metrics = await readMetrics(s), balances = await readBalances(s);
    return { ...base(s), metrics, balances, provider: "DEMO", hasReservedPaidOut: balances.PAID_OUT.count > 0 };
  });
}
export function getSellerTransactions(context: IdentityContext, input: SellerFinanceTransactionsInput): Promise<SellerFinanceTransactionsDTO> {
  return snapshot(context, input, async s => ({ ...base(s), ...await readTransactions(s, input), page: input.page, pageSize: input.pageSize, status: input.status }));
}
