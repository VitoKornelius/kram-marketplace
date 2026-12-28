import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { test } from 'node:test';
import React from 'react';
import * as jsxRuntime from 'react/jsx-runtime';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';

const plain = value => JSON.parse(JSON.stringify(value));
function load(file, modules = {}, extra = {}) {
  const exports = {};
  runInNewContext(ts.transpileModule(readFileSync(new URL(file, import.meta.url), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText,
    { exports, URLSearchParams, Intl, require(name) { assert.ok(name in modules, `Unexpected dependency ${name}`); return modules[name]; }, ...extra });
  return exports;
}
const model = load('../src/seller-analytics/model.ts');
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const readerModule = request => load('../src/seller-analytics/state.ts', { '../auth': { apiRequest: request } });

test('seller money preserves arbitrary precision, kopecks, signed net sales and zero', () => {
  assert.equal(model.money('0'), '0,00 грн');
  assert.equal(model.money('1'), '0,01 грн');
  assert.equal(model.money('-1'), '−0,01 грн');
  assert.equal(model.money('900719925474099301'), '9\u00a0007\u00a0199\u00a0254\u00a0740\u00a0993,01 грн');
  assert.equal(model.money('-184467440737095516161'), '−1\u00a0844\u00a0674\u00a0407\u00a0370\u00a0955\u00a0161,61 грн');
  assert.equal(model.chartFraction('-500000000000000000000', 1000000000000000000000n), -0.5);
  assert.equal(model.chartFraction('0', 0n), 0);
  assert.equal(model.ratio(null), '—');
  assert.equal(model.ratio(0), '0%');
  assert.equal(model.ratio(250), '250%');
});

test('custom calendar range validates leap days, inclusive maximum and reversed dates', () => {
  for (const date of ['2000-02-29', '2024-02-29', '2100-12-31']) assert.equal(model.validDate(date), true, date);
  for (const date of ['2026-02-29', '2100-02-29', '1999-12-31', '2101-01-01', '2026-04-31', '2026-1-01']) assert.equal(model.validDate(date), false, date);
  assert.equal(model.periodError({ period: 'CUSTOM', from: '2026-10-25', to: '2026-10-25' }), null);
  assert.equal(model.periodError({ period: 'CUSTOM', from: '2000-01-01', to: '2010-01-07' }), null);
  assert.ok(model.periodError({ period: 'CUSTOM', from: '2000-01-01', to: '2010-01-08' }));
  assert.ok(model.periodError({ period: 'CUSTOM', from: '2026-10-26', to: '2026-10-25' }));
  assert.ok(model.periodError({ period: 'CUSTOM', from: '', to: '' }));
});

test('canonical API query drops preset dates and URL changes reset pagination without losing context', () => {
  const query = model.readQuery(new URLSearchParams('period=TODAY&from=2026-01-01&to=2026-02-01&storeId=foreign&page=2&pageSize=50&sort=PAID_ORDERS&tab=products'));
  assert.deepEqual(plain(query.input), { period: 'TODAY' });
  assert.equal(model.periodQuery(query.input).toString(), 'period=TODAY');
  const params = new URLSearchParams('period=CUSTOM&from=2026-10-01&to=2026-10-25&page=6&pageSize=50&tab=products&sort=PAID_ORDERS');
  const changed = model.updateQuery(params, { period: 'LAST_7_DAYS' });
  assert.equal(changed.has('from'), false); assert.equal(changed.has('to'), false); assert.equal(changed.has('page'), false);
  assert.equal(changed.get('tab'), 'products'); assert.equal(changed.get('pageSize'), '50'); assert.equal(changed.get('sort'), 'PAID_ORDERS');
  assert.equal(model.updateQuery(params, { page: '7' }).get('page'), '7');
  assert.equal(model.updateQuery(params, { status: 'REFUNDED' }).has('page'), false);
  assert.equal(model.readQuery(new URLSearchParams('page=100001')).page, 1);
  assert.equal(model.readQuery(new URLSearchParams('page=100000')).page, 100000);
  const bad = model.readQuery(new URLSearchParams('period=BAD&page=9007199254740993&pageSize=101&tab=invalid&sort=UNSUPPORTED&status=BAD'));
  assert.deepEqual(plain({ period: bad.input.period, page: bad.page, pageSize: bad.pageSize, tab: bad.tab, sort: bad.sort, status: bad.status }), { period: 'LAST_30_DAYS', page: 1, pageSize: 20, tab: 'overview', sort: 'COMPLETED_UNITS', status: 'ALL' });
});

test('actor identity includes status and role, preserves BLOCKED historical access, and excludes anonymous retained user', () => {
  const user = { id: 'seller-a', status: 'ACTIVE', role: 'USER' };
  const active = model.actorKey({ status: 'authenticated', user });
  assert.notEqual(active, model.actorKey({ status: 'authenticated', user: { ...user, id: 'seller-b' } }));
  assert.notEqual(active, model.actorKey({ status: 'authenticated', user: { ...user, role: 'ADMIN' } }));
  assert.equal(model.actorKey({ status: 'authenticated', user: { ...user, status: 'BLOCKED' } }), 'seller-a:BLOCKED:USER');
  assert.equal(model.actorKey({ status: 'anonymous', user }), null);
  assert.equal(model.actorKey({ status: 'loading', user }), null);
});

test('overlapping same-period reads accept only latest response and failures clear private data', async () => {
  const pending = [deferred(), deferred(), deferred()]; let index = 0;
  const { createSellerReader } = readerModule(() => pending[index++].promise);
  const reader = createSellerReader('/seller/finance?period=TODAY'); reader.activate();
  const first = reader.refresh(); const second = reader.refresh();
  pending[1].resolve({ balance: '200' }); await second;
  pending[0].resolve({ balance: '100' }); await first;
  assert.equal(reader.snapshot().data.balance, '200');
  const third = reader.refresh(); assert.equal(reader.snapshot().data, null);
  pending[2].reject(new Error('Access revoked')); await third;
  assert.equal(reader.snapshot().data, null); assert.equal(reader.snapshot().loading, false); assert.equal(reader.snapshot().error.message, 'Access revoked');
});

test('period/account replacement and StrictMode reactivation invalidate old reads', async () => {
  const pending = [deferred(), deferred(), deferred()]; let index = 0; const calls = [];
  const { createSellerReader } = readerModule(path => { calls.push(path); return pending[index++].promise; });
  const old = createSellerReader('/seller/analytics/overview?period=TODAY'); old.activate(); const first = old.refresh(); old.clear();
  const current = createSellerReader('/seller/analytics/overview?period=LAST_7_DAYS'); current.activate(); const second = current.refresh();
  pending[1].resolve({ store: 'new-owner' }); await second; pending[0].resolve({ store: 'old-owner' }); await first;
  assert.equal(old.snapshot().data, null); assert.equal(current.snapshot().data.store, 'new-owner');
  current.clear(); current.activate(); const third = current.refresh(); pending[2].resolve({ store: 'new-owner-fresh' }); await third;
  assert.equal(current.snapshot().data.store, 'new-owner-fresh'); assert.equal(calls.length, 3);
  current.clear(); await current.refresh(); assert.equal(calls.length, 3);
});

class ApiError extends Error { constructor(status, code) { super(code); Object.assign(this, { status, code }); } }
const Link = ({ to, children, ...props }) => React.createElement('a', { href: to, ...props }, children);
let currentAuth = { status: 'authenticated', user: { id: 'owner', status: 'BLOCKED', role: 'USER' } };
const common = load('../src/seller-analytics/common.tsx', {
  react: React, 'react/jsx-runtime': jsxRuntime,
  'react-router-dom': { Link, NavLink: Link, useSearchParams: () => [new URLSearchParams(), () => {}] },
  '../auth': { ApiError, errorMessage: error => error.message, useAuth: () => currentAuth },
  './model': model,
});

test('missing own store renders onboarding and failed finance renders no previous private content', () => {
  const resource = { data: { secret: 'private seller record' }, loading: false, error: new ApiError(404, 'STORE_NOT_FOUND'), refresh: async () => {} };
  const render = state => renderToStaticMarkup(React.createElement(common.Resource, { resource: state, children: data => React.createElement('p', null, data.secret) }));
  assert.match(render(resource), /\/seller\/onboarding/); assert.doesNotMatch(render(resource), /private seller record/);
  assert.doesNotMatch(render({ ...resource, error: new ApiError(503, 'FINANCE_UNAVAILABLE') }), /private seller record/);
  assert.match(render({ ...resource, error: null }), /private seller record/);
});

test('chart exact accessible table retains negative and very large monetary values', () => {
  const series = [{ date: '2026-10-25', fromInclusive: '2026-10-24T21:00:00Z', toExclusive: '2026-10-25T22:00:00Z', paidOrders: 1, grossPaidMinor: '900719925474099301', refundedMinor: '900719925474099302', netSalesMinor: '-1', grossPaidUnits: 2, completedUnits: 1 }];
  const html = renderToStaticMarkup(React.createElement(common.Series, { series }));
  assert.match(html, /role="img"/); assert.match(html, /<table>/); assert.match(html, /−0,01 грн/);
  assert.ok(html.includes(model.money('900719925474099301')));
  assert.match(html, /2026-10-25T22:00:00Z/); assert.match(html, /за датою повернення/);
});

test('first-sales guidance uses all-time orders and offers only eligible catalog actions', () => {
  const previousAuth = currentAuth;
  try {
    currentAuth = { status: 'authenticated', user: { id: 'owner', status: 'ACTIVE', role: 'USER' } };
    const base = { store: { status: 'ACTIVE' }, latestOrders: [], topProducts: { byCompletedUnits: [], byCompletedAmount: [] }, metrics: { paidOrders: 0 } };
    const render = data => renderToStaticMarkup(React.createElement(common.FirstSalesGuide, { data }));
    const empty = render(base);
    assert.match(empty, /href="\/seller\/products\/new"/);
    assert.match(empty, /Оплачених замовлень у магазині ще не було/);
    assert.doesNotMatch(empty, /переглядів|перегляди/i);
    const unsoldProducts = render({ ...base, topProducts: { byCompletedUnits: [{ id: 'unsold', completedUnits: 0 }], byCompletedAmount: [] } });
    assert.match(unsoldProducts, /href="\/seller\/products"/);
    assert.doesNotMatch(unsoldProducts, /\/seller\/products\/new/);
    // A historical sale outside the selected period suppresses first-sale advice.
    assert.equal(render({ ...base, latestOrders: [{ id: 'old-sale', paidAt: '2020-01-01T00:00:00Z' }] }), '');
    for (const status of ['DRAFT', 'PENDING_REVIEW', 'REJECTED', 'BLOCKED']) {
      const html = render({ ...base, store: { status } });
      assert.match(html, /href="\/seller\/application"/);
      assert.doesNotMatch(html, /href="\/seller\/products/);
    }
    currentAuth = { ...currentAuth, user: { ...currentAuth.user, status: 'BLOCKED' } };
    assert.match(render(base), /href="\/seller\/application"/);
    assert.doesNotMatch(render(base), /href="\/seller\/products/);
  } finally { currentAuth = previousAuth; }
});

test('custom period submission reads visible named controls despite stale React draft and rejects invalid submitted dates', () => {
  const applied = []; const stateUpdates = []; const formDataSources = [];
  const initialParams = new URLSearchParams('period=CUSTOM&page=4&tab=products');
  const controls = load('../src/seller-analytics/common.tsx', {
    react: { ...React, useEffect() {}, useId: () => 'period', useState: initial => [initial, next => stateUpdates.push(next)] },
    'react/jsx-runtime': jsxRuntime,
    'react-router-dom': { Link, NavLink: Link, useSearchParams: () => [initialParams, params => applied.push(params)] },
    '../auth': { ApiError, errorMessage: error => error.message, useAuth: () => currentAuth },
    './model': model,
  }, { FormData: class { constructor(form) { formDataSources.push(form); this.values = form.visibleValues; } get(name) { return this.values[name] ?? null; } } });
  const elements = [];
  function walk(element) { if (!element || typeof element !== 'object') return; elements.push(element); React.Children.forEach(element.props?.children, walk); }
  walk(controls.PeriodControl());
  const form = elements.find(element => element.type === 'form');
  const inputs = elements.filter(element => element.type === 'input');
  assert.deepEqual(inputs.map(input => input.props.name), ['from', 'to']);
  assert.deepEqual(inputs.map(input => input.props.value), ['', '']);
  let prevented = 0;
  const visibleForm = { visibleValues: { from: '2026-03-29', to: '2026-03-29' } };
  form.props.onSubmit({ preventDefault() { prevented++; }, currentTarget: visibleForm });
  assert.equal(formDataSources[0], visibleForm);
  assert.equal(prevented, 1);
  assert.equal(applied.length, 1);
  assert.equal(applied[0].toString(), 'period=CUSTOM&tab=products&from=2026-03-29&to=2026-03-29');
  assert.deepEqual(stateUpdates.slice(0, 3), ['2026-03-29', '2026-03-29', null]);
  for (const visibleValues of [{ from: '2026-03-30', to: '2026-03-29' }, { from: '2026-02-29', to: '2026-03-29' }, { from: '', to: '2026-03-29' }]) {
    form.props.onSubmit({ preventDefault() {}, currentTarget: { visibleValues } });
    assert.equal(applied.length, 1, 'invalid controls must not change the applied URL');
    assert.equal(typeof stateUpdates.at(-1), 'string');
  }
});


test('behavior counts, zero denominators, over-100 ratios and collection coverage remain distinct', () => {
  const base = { available: true, collectionStartedAt: '2026-10-26T08:00:00Z', partialPeriod: true, storeViews: 0, productViews: 0, cartAdds: 2, checkoutStarts: 1, conversionPercent: null, paidOrders: 3, completedPaidOrders: 1, viewToCartPercent: null, cartToPaidPercent: 150, paidToCompletedPercent: 100 / 3, series: [] };
  const html = renderToStaticMarkup(React.createElement(common.Behavior, { data: base }));
  assert.match(html, /Неповна історія/); assert.match(html, /dateTime="2026-10-26T08:00:00Z"/);
  assert.match(html, /Нулі до початку збору не означають відсутності відвідувань/);
  assert.match(html, /Додавання \/ перегляди: —/); assert.match(html, /Оплачені \/ додавання: 150%/);
  assert.match(html, /COMPLETED/); assert.match(html, /не атрибуція/); assert.doesNotMatch(html, /ще не ввімкнено/);
  const complete = renderToStaticMarkup(React.createElement(common.CollectionCoverage, { ...base, partialPeriod: false }));
  assert.doesNotMatch(complete, /Неповна історія/); assert.match(complete, /не гарантію повноти/);
  const over = renderToStaticMarkup(React.createElement(common.Behavior, { data: { ...base, productViews: 2, conversionPercent: 150, viewToCartPercent: 100 } }));
  assert.match(over, /активності магазину<\/dt><dd>150%/);
});

test('behavior chart exposes all four exact series and clipped DST boundaries even with all zero counts', () => {
  const series = [{ date: '2026-10-25', fromInclusive: '2026-10-24T21:00:00Z', toExclusive: '2026-10-25T22:00:00Z', storeViews: 0, productViews: 0, cartAdds: 0, checkoutStarts: 0 }];
  const html = renderToStaticMarkup(React.createElement(common.BehaviorSeries, { series }));
  assert.match(html, /role="img"/); assert.match(html, /<table>/);
  for (const column of model.behaviorColumns) assert.ok(html.includes(column.title));
  assert.match(html, /2026-10-24T21:00:00Z/); assert.match(html, /2026-10-25T22:00:00Z/);
  assert.equal((html.match(/<td>0<\/td>/g) ?? []).length, 4); assert.doesNotMatch(html, /NaN|Infinity/);
});

test('behavior product sort and chart controls preserve selected dates, tab and report context', () => {
  const params = new URLSearchParams('period=CUSTOM&from=2026-10-01&to=2026-10-25&tab=products&page=3&pageSize=50&event=cartAdds');
  for (const sort of ['VIEWS', 'CART_ADDS', 'CONVERSION']) {
    const next = model.updateQuery(params, { sort });
    assert.equal(model.readQuery(next).sort, sort); assert.equal(next.get('event'), 'cartAdds'); assert.equal(next.get('from'), '2026-10-01'); assert.equal(next.get('tab'), 'products'); assert.equal(next.get('pageSize'), '50'); assert.equal(next.has('page'), false);
  }
  const chart = model.updateQuery(params, { event: 'checkoutStarts' });
  assert.equal(chart.get('to'), '2026-10-25'); assert.equal(chart.get('tab'), 'products');
});

test('product table displays real behavior counts and null or over-100 conversion without capping', () => {
  const pages = load('../src/seller-analytics/index.tsx', {
    react: React, 'react/jsx-runtime': jsxRuntime, 'react-router-dom': { Link, useSearchParams: () => [new URLSearchParams(), () => {}] },
    './attention': { SellerAttention() {} }, './common': common, './model': model, './hooks': { useSellerRead() {} }, './style.css': {},
  });
  const item = { id: 'p', name: 'Тестовий товар', status: 'ACTIVE', paidOrders: 3, grossPaidUnits: 4, grossPaidMinor: '400', completedUnits: 1, completedAmountMinor: '100', views: 2, cartAdds: 5, conversionPercent: 150 };
  const html = renderToStaticMarkup(React.createElement(pages.ProductTable, { items: [item, { ...item, id: 'empty', views: 0, cartAdds: 0, conversionPercent: null }], behavior: true }));
  assert.match(html, /<td>2<\/td><td>5<\/td><td>150%<\/td>/);
  assert.match(html, /<td>0<\/td><td>0<\/td><td>—<\/td>/);
});

