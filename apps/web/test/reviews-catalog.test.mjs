import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { test } from 'node:test';
import ts from 'typescript';
function load(file, modules = {}) { const exports = {}; runInNewContext(ts.transpileModule(readFileSync(new URL(file, import.meta.url), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText, { exports, URLSearchParams, TextEncoder, require: name => { assert.ok(name in modules); return modules[name]; } }); return exports; }
const catalog = load('../src/catalog/state.ts', { '../products/money': load('../src/products/money.ts') });

test('independent product and store rating filters retain other filters and canonical rating sort', () => {
  const query = catalog.parseCatalogState('?q=чай&productRatingMin=4&storeRatingMin=3&sort=rating_desc&inStock=true&priceFromMinor=900&page=3');
  assert.equal(query.productRatingMin, 4); assert.equal(query.storeRatingMin, 3); assert.equal(query.sort, 'rating_desc'); assert.equal(query.priceFromMinor, '900'); assert.equal(query.inStock, true);
  const serialized = catalog.serializeCatalogState(query); const roundTrip = catalog.parseCatalogState(serialized); assert.equal(roundTrip.productRatingMin, 4); assert.equal(roundTrip.storeRatingMin, 3); assert.equal(roundTrip.page, 3);
  assert.ok(catalog.catalogHref('/store/shop/catalog', query).includes('productRatingMin=4')); assert.ok(catalog.categoryHref('tea/green', query).includes('storeRatingMin=3'));
});
test('rating URL grammar rejects fractional, exponent, padded, duplicate and out-of-range thresholds', () => {
  for (const key of ['productRatingMin', 'storeRatingMin']) for (const value of ['', '0', '6', '04', '4.0', '4.1', '4e0', 'NaN', '-1', '+4', ' 4']) assert.throws(() => catalog.parseCatalogState(new URLSearchParams({ [key]: value }).toString()), undefined, `${key}=${value}`);
  assert.throws(() => catalog.parseCatalogState('productRatingMin=3&productRatingMin=4'));
  for (const value of [1, 2, 3, 4, 5]) assert.equal(catalog.parseCatalogState(`storeRatingMin=${value}`).storeRatingMin, value);
});
test('clearing filters removes both rating limits while preserving query, scope and sorting', () => {
  const query = catalog.parseCatalogState('q=tea&productRatingMin=4&storeRatingMin=5&sort=rating_desc&page=4'); const clear = catalog.clearCatalogFilters(query);
  assert.equal(clear.productRatingMin, null); assert.equal(clear.storeRatingMin, null); assert.equal(clear.page, 1); assert.equal(clear.q, 'tea'); assert.equal(clear.sort, 'rating_desc');
  assert.ok(!catalog.serializeCatalogState(clear).includes('RatingMin'));
});
