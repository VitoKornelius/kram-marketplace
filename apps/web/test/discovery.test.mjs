import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { test } from 'node:test';
import React from 'react';
import * as jsxRuntime from 'react/jsx-runtime';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';

function load(file, modules = {}) {
  const exports = {};
  runInNewContext(ts.transpileModule(readFileSync(new URL(file, import.meta.url), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText,
    { exports, URLSearchParams, require(name) { assert.ok(name in modules, `Unexpected dependency ${name}`); return modules[name]; } });
  return exports;
}
const plain = value => JSON.parse(JSON.stringify(value));
const link = ({ to, children, ...props }) => React.createElement('a', { href: to, ...props }, children);
const childrenOnly = ({ children }) => React.createElement('div', null, children);
const components = { Notice: childrenOnly, Loading: childrenOnly };
const money = load('../src/products/money.ts');
const state = load('../src/discovery/state.ts');

test('directory paging keeps canonical page state and rejects unknown, duplicate and excessive inputs', () => {
  assert.deepEqual(plain(state.directoryQuery('')), { page: 1, pageSize: 24 });
  assert.deepEqual(plain(state.directoryQuery('?page=3&pageSize=48')), { page: 3, pageSize: 48 });
  assert.equal(state.directoryHref(3, 48), '/stores?page=3&pageSize=48');
  for (const query of ['?page=0', '?page=01', '?page=1e2', '?page=%201', '?page=100001', '?pageSize=49', '?pageSize=0', '?page=1&page=2', '?status=BLOCKED']) assert.throws(() => state.directoryQuery(query));
});

test('store directory cards use public storefront/category links and render counts without owner information', () => {
  const page = load('../src/discovery/stores.tsx', { react: React, 'react/jsx-runtime': jsxRuntime, 'react-router-dom': { Link: link }, 'lucide-react': { Store: () => null }, '../components': components, '../auth': { errorMessage: String }, '../products/client': {}, '../products/shared': {}, '../reviews/common': { RatingLabel: () => null }, './state': state, './discovery.css': {} });
  const html = renderToStaticMarkup(React.createElement(page.StoreDirectoryCard, { store: { id: 'store-A', name: '<script>Магазин</script>', href: '/store/craft', shortDescription: 'Ручна робота', logo: null, rating: null, reviewCount: 0, productCount: 1, completedOrderCount: 21, primaryCategory: { name: 'Декор', href: '/catalog/home/decor' } } }));
  assert.match(html, /href="\/store\/craft"/); assert.match(html, /href="\/catalog\/home\/decor"/); assert.match(html, /&lt;script&gt;/); assert.doesNotMatch(html, /<script>/);
  assert.match(html, /Товарів/); assert.match(html, /Завершених замовлень/); assert.doesNotMatch(html, /ownerId|email|moderation/);
});

const empty = () => ({ total: 0, items: [] });
const order = (id, canConfirmReceipt) => ({ id, publicNumber: id, status: 'SHIPPED', store: { name: 'Майстерня' }, itemsSubtotalMinor: '12300', href: `/orders/${id}`, canConfirmReceipt });
const overview = () => ({ asOf: '2026-10-28T10:00:00Z', accountStatus: 'ACTIVE', sampleLimit: 6, activeOrders: empty(), recentOrders: empty(), shippedOrders: { total: 5, items: [order('one', true), order('two', false)] }, activeReturns: empty(), openDisputes: empty(), eligibleReviews: empty() });
function accountModule(resource) {
  return load('../src/discovery/account.tsx', { 'react/jsx-runtime': jsxRuntime, 'react-router-dom': { Link: link }, '../auth': { errorMessage: String, useAuth: () => ({ user: { firstName: 'Олена' } }) }, '../checkout/hooks': { usePrivateRead: () => resource }, '../components': components, '../products/money': money, '../resolution/common': { disputeStatuses: {} }, '../returns/state': { returnStatuses: {} }, './discovery.css': {} });
}

test('buyer overview distinguishes total SHIPPED rows from exact receipt capability and uses reviewable order links', () => {
  const page = accountModule({}); const data = overview();
  data.eligibleReviews = { total: 1, items: [{ type: 'PRODUCT_REVIEW', targetId: 'product-A', targetName: 'Ваза', storeOrderId: 'completed', orderPublicNumber: '12', href: '/orders/completed' }] };
  const html = renderToStaticMarkup(React.createElement(page.BuyerOverviewContent, { data }));
  assert.match(html, /Відправлені замовлення/); assert.match(html, /Показано 2 із 5/);
  assert.equal((html.match(/Перевірити й підтвердити отримання/g) ?? []).length, 1); assert.match(html, /Отримання зараз не можна підтвердити/);
  assert.match(html, /href="\/orders\/completed"/); assert.doesNotMatch(html, /<form|type="submit"/);
});

test('buyer overview hides stale private data on failure and keeps a retry and profile navigation', () => {
  const page = accountModule({ data: overview(), error: new Error('Denied'), status: 'error', refresh: async () => {} });
  const html = renderToStaticMarkup(React.createElement(page.BuyerAccountPage));
  assert.match(html, /Оновити огляд/); assert.match(html, /href="\/profile"/); assert.doesNotMatch(html, /Майстерня|orders\/one|orders\/two/);
});

test('related items exclude the current product and other categories, deduplicate and remain bounded', () => {
  const module = load('../src/products/related.tsx', { react: React, 'react/jsx-runtime': jsxRuntime, 'react-router-dom': { Link: link }, '../components': components, '../catalog/client': {}, '../catalog/state': {}, './money': money, '../discovery/discovery.css': {} });
  const item = (id, categoryId = 'leaf-A') => ({ id, category: { id: categoryId } });
  const rows = [item('current'), item('other', 'leaf-B'), item('one'), item('one'), ...['two', 'three', 'four', 'five'].map(id => item(id))];
  assert.deepEqual(plain(module.relatedItems(rows, 'current', 'leaf-A').map(item => item.id)), ['one', 'two', 'three', 'four']);
});
