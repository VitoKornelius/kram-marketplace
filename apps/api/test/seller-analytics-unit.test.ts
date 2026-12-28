import assert from "node:assert/strict";
import test from "node:test";
import { periodInput, productsInput, transactionsInput, query } from "../src/seller-analytics/validation.js";

test("seller analytics accepts real inclusive custom calendars and rejects impossible dates", () => {
  assert.deepEqual(periodInput.parse({}), { period: "LAST_30_DAYS" });
  assert.deepEqual(periodInput.parse({ period: "CUSTOM", from: "2024-02-29", to: "2024-02-29" }),
    { period: "CUSTOM", from: "2024-02-29", to: "2024-02-29" });
  for (const from of ["2023-02-29", "2026-04-31", "2026-13-01", "2026-00-01", "1999-12-31", "2101-01-01", "2026-2-01"]) {
    assert.throws(() => periodInput.parse({ period: "CUSTOM", from, to: "2026-12-31" }));
  }
  assert.throws(() => periodInput.parse({ period: "CUSTOM", from: "2026-10-27", to: "2026-10-26" }));
  assert.throws(() => periodInput.parse({ period: "CUSTOM", from: "2000-01-01", to: "2100-01-01" }));
  assert.throws(() => periodInput.parse({ period: "CUSTOM", from: "2026-10-26" }));
  assert.throws(() => periodInput.parse({ period: "TODAY", from: "2026-10-26", to: "2026-10-26" }));
});
test("seller raw query rejects duplicate, malformed, unknown and authority parameters", () => {
  for (const raw of ["?period=TODAY&period=TODAY", "?period=TODAY&%70eriod=TODAY", "?__proto__=x", "?constructor=x",
    "?period=%", "?period", "?", "?period=TODAY&", "?period=TODAY&&page=1"]) assert.throws(() => query(`/seller/analytics/overview${raw}`));
  for (const raw of ["?storeId=00000000-0000-0000-0000-000000000001", "?userId=x", "?timezone=UTC", "?period=TODAY&unknown=x", "?period[]=TODAY"])
    assert.throws(() => periodInput.parse(query(`/seller/analytics/overview${raw}`)));
});
test("seller product and allocation pagination is bounded with explicit supported sorts and statuses", () => {
  assert.equal(productsInput.parse({}).pageSize, 20);
  assert.equal(productsInput.parse({ pageSize: "100", sort: "COMPLETED_AMOUNT" }).sort, "COMPLETED_AMOUNT");
  assert.equal(transactionsInput.parse({ status: "PAID_OUT" }).status, "PAID_OUT");
  for (const pageSize of ["0", "101", "-1", "1.5", "01", "1e2", "9007199254740992"]) assert.throws(() => productsInput.parse({ pageSize }));
  for (const sort of ["VIEWS", "CART_ADDS", "CONVERSION"]) assert.equal(productsInput.parse({ sort }).sort, sort);
  assert.throws(() => productsInput.parse({ sort: "ATTRIBUTED_REVENUE" }));
  assert.throws(() => transactionsInput.parse({ status: "PAID" }));
  assert.throws(() => productsInput.parse({ page: "100001" }));
});
