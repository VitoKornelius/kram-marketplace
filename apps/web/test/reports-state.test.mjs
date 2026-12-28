import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { test } from 'node:test';
import React from 'react';
import * as jsxRuntime from 'react/jsx-runtime';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';

class ApiError extends Error { constructor(status, code, businessDetails) { super(code); Object.assign(this, { status, code, businessDetails }); } }
const plain = value => JSON.parse(JSON.stringify(value));
function load(file, modules = {}) {
  const exports = {}; const source = readFileSync(new URL(file, import.meta.url), 'utf8');
  runInNewContext(ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText,
    { exports, URLSearchParams, crypto: { randomUUID }, require(name) { assert.ok(name in modules, `Unexpected dependency ${name}`); return modules[name]; }, localStorage: { setItem() { assert.fail('Reports must not persist private text'); } }, sessionStorage: { setItem() { assert.fail('Reports must not persist private text'); } } });
  return exports;
}
const shared = load('../../../packages/shared/src/reports.ts');
const stateFor = apiRequest => load('../src/reports/state.ts', { '@marketplace/shared': shared, '../auth': { ApiError, apiRequest } });
const reportId = '11111111-1111-4111-8111-111111111111';
const targetId = '22222222-2222-4222-8222-222222222222';
const command = () => ({ action: 'CREATE', body: { targetType: 'PRODUCT', targetId, reason: 'FRAUD', description: 'Перевірте опис товару' } });
const receipt = () => ({ id: reportId, publicNumber: `R-${reportId}`, status: 'OPEN', version: 0, createdAt: '2026-10-24T12:00:00Z' });
const active = { userId: 'actor-A', active: true, admin: false, denied: false, phase: 'idle', command: null, error: null, result: null };

test('report mutation routes send no arbitrary moderation action or automatic visibility mutation', () => {
  const { reportRequest } = stateFor(() => assert.fail('route selection is local'));
  assert.deepEqual(plain(reportRequest(command())), { path: '/reports', method: 'POST' });
  for (const action of ['TAKE', 'REJECT', 'RESOLVE']) assert.deepEqual(plain(reportRequest({ action, reportId: 'a/b' })), { path: `/admin/reports/a%2Fb/${action.toLowerCase()}`, method: 'POST' });
});
test('network failure freezes the complete create payload and same idempotency key through retry', async () => {
  const calls = []; const { createReportStore } = stateFor(async (...args) => { calls.push(args); if (calls.length === 1) throw new ApiError(0, 'NETWORK_ERROR'); return receipt(); });
  const store = createReportStore(); store.setActor('actor-A'); const original = command(); await store.run(original);
  original.body.description = 'Changed after send'; original.body.targetId = 'other';
  assert.equal(store.snapshot().phase, 'uncertain'); assert.equal(store.acknowledge(), false); assert.equal(await store.run(command()), false);
  assert.equal(await store.retry(), true); assert.equal(calls.length, 2);
  assert.equal(calls[0][3]['Idempotency-Key'], calls[1][3]['Idempotency-Key']);
  assert.deepEqual(plain(calls[1][2]), command().body); assert.equal(store.snapshot().phase, 'confirmed');
  assert.equal(await store.run(command()), false); assert.equal(store.acknowledge(), true);
});
test('late response from another account cannot restore private data; original actor can replay', async () => {
  let resolve; const delayed = new Promise(done => { resolve = done; }); const calls = [];
  const { createReportStore } = stateFor(async (...args) => { calls.push(args); return calls.length === 1 ? delayed : receipt(); });
  const store = createReportStore(); store.setActor('actor-A'); const pending = store.run(command());
  store.setActor('actor-B'); resolve(receipt()); await pending;
  assert.equal(store.snapshot().command, null); assert.equal(store.snapshot().result, null); assert.equal(store.snapshot().userId, 'actor-B'); assert.equal(store.hasUnresolved(), true);
  assert.equal(await store.retry(), false); store.setActor('actor-A'); assert.equal(store.snapshot().phase, 'uncertain');
  await store.retry(); assert.equal(calls[0][3]['Idempotency-Key'], calls[1][3]['Idempotency-Key']); assert.equal(store.snapshot().result.id, reportId);
});
test('admin capability loss masks retained admin payload and cannot retry under USER or BLOCKED identity', async () => {
  const calls = []; const { createReportStore } = stateFor(async (...args) => { calls.push(args); throw new ApiError(503, 'UNAVAILABLE'); });
  const store = createReportStore(); store.setActor('admin-A', true, true);
  await store.run({ action: 'RESOLVE', reportId, body: { expectedVersion: 2, expectedTargetVersion: 9, reason: 'Private moderation reason' } });
  store.setActor('admin-A', true, false); assert.equal(store.snapshot().command, null); assert.equal(store.snapshot().error, null); assert.equal(await store.retry(), false); assert.equal(await store.run(command()), false);
  store.setActor('admin-A', false, true); assert.equal(await store.retry(), false); assert.equal(store.snapshot().command, null);
  store.setActor('admin-A', true, true); await store.retry(); assert.equal(calls.length, 2); assert.deepEqual(plain(calls[1][2]), { expectedVersion: 2, expectedTargetVersion: 9, reason: 'Private moderation reason' });
  assert.equal(calls[0][3]['Idempotency-Key'], calls[1][3]['Idempotency-Key']);
});
test('blocked reporter cannot create; ordinary user cannot invoke admin actions', async () => {
  let calls = 0; const store = stateFor(async () => { calls += 1; return receipt(); }).createReportStore();
  store.setActor('actor-A', false); assert.equal(await store.run(command()), false);
  store.setActor('actor-A', true, false); assert.equal(await store.run({ action: 'TAKE', reportId, body: { expectedVersion: 0, reason: 'Перевірка' } }), false); assert.equal(calls, 0);
});
test('401 preserves the pending request until identity is restored; subsequent refusal does not erase uncertainty', async () => {
  const errors = [new ApiError(401, 'UNAUTHORIZED'), new ApiError(403, 'FORBIDDEN'), new ApiError(409, 'STATUS_CONFLICT')];
  const calls = []; const store = stateFor(async (...args) => { calls.push(args); throw errors.shift(); }).createReportStore();
  store.setActor('actor-A'); await store.run(command()); assert.equal(store.snapshot().denied, true); assert.equal(await store.retry(), false);
  store.setActor('actor-A'); await store.retry(); assert.equal(store.snapshot().phase, 'uncertain'); assert.equal(store.acknowledge(), false);
  await store.retry(); assert.equal(store.snapshot().phase, 'error'); assert.equal(store.acknowledge(), true);
  assert.equal(new Set(calls.map(call => call[3]['Idempotency-Key'])).size, 1);
});
test('duplicate active report is definitive and exposes only a validated own report UUID', async () => {
  const duplicate = new ApiError(409, 'REPORT_ALREADY_OPEN', { reportId });
  const { createReportStore, existingReportId } = stateFor(async () => { throw duplicate; });
  const store = createReportStore(); store.setActor('actor-A'); await store.run(command()); assert.equal(store.snapshot().phase, 'error'); assert.equal(existingReportId(store.snapshot().error), reportId); assert.equal(store.acknowledge(), true);
  for (const detail of [{ reportId: '/admin/users/private' }, { reportId: 'javascript:alert(1)' }, { reportId: '<img onerror=alert(1)>' }, { reportId: 1 }, {}, null]) assert.equal(existingReportId(new ApiError(409, 'REPORT_ALREADY_OPEN', detail)), null);
  assert.equal(existingReportId(new ApiError(403, 'REPORT_ALREADY_OPEN', { reportId })), null);
  assert.equal(existingReportId(new ApiError(409, 'VERSION_CONFLICT', { reportId })), null);
});
test('uncertain replay may end in stable duplicate conflict without generating a new key', async () => {
  const calls = []; const store = stateFor(async (...args) => { calls.push(args); throw calls.length === 1 ? new ApiError(0, 'NETWORK_ERROR') : new ApiError(409, 'REPORT_ALREADY_OPEN', { reportId }); }).createReportStore();
  store.setActor('actor-A'); await store.run(command()); await store.retry(); assert.equal(store.snapshot().phase, 'error'); assert.equal(store.snapshot().error.businessDetails.reportId, reportId); assert.equal(calls[0][3]['Idempotency-Key'], calls[1][3]['Idempotency-Key']);
});
test('strict report filters reject unsupported and duplicate query data and preserve exact public number', () => {
  const { parseReportFilters, reportListPath } = stateFor(() => {});
  const filters = parseReportFilters(`?page=2&pageSize=10&targetType=PRODUCT&reason=FRAUD&targetId=${targetId}&reporterUserId=${reportId}&publicNumber=R-${reportId}`, true);
  assert.ok(reportListPath(filters, true).startsWith('/admin/reports?')); assert.ok(reportListPath(filters, true).includes(`publicNumber=R-${reportId}`));
  for (const query of ['?status=OPEN&status=RESOLVED', '?unknown=1', '?page=01', '?page=1e2', '?page=100001', '?pageSize=101', '?status=', '?targetType=UNKNOWN', '?reason=FRAUD&targetType=REVIEW_REPLY', '?reason=FRAUD&targetType=MESSAGE', `?targetId=${targetId}`, '?reporterUserId=nope', `?publicNumber= R-${reportId}`, '?publicNumber=123']) assert.throws(() => parseReportFilters(query, true), undefined, query);
  assert.equal(reportListPath(parseReportFilters('?targetType=MESSAGE&reason=ABUSIVE_CONTENT', true), true), '/admin/reports?page=1&pageSize=20&targetType=MESSAGE&reason=ABUSIVE_CONTENT');
  for (const query of [`?reporterUserId=${reportId}`, '?reason=FRAUD', '?assignedAdminId=x']) assert.throws(() => parseReportFilters(query));
  assert.equal(reportListPath(parseReportFilters('?status=OPEN&targetType=STORE')), '/reports/mine?page=1&pageSize=20&status=OPEN&targetType=STORE');
});
test('report descriptions require 1..2000 Unicode characters and reject controls before trimming', () => {
  const { validReportText } = stateFor(() => {});
  assert.equal(validReportText('  опис  '), true); assert.equal(validReportText('😀'.repeat(2000)), true); assert.equal(validReportText('😀'.repeat(2001)), false);
  for (const value of ['', ' \n ', 'valid\u0000', '\u000bvalid']) assert.equal(validReportText(value), false);
  assert.equal(validReportText('<script>alert(1)</script>'), true);
});

const link = ({ to, children, ...props }) => React.createElement('a', { href: to, ...props }, children);
const notice = ({ children }) => React.createElement('div', null, children);
function ui(authOverride = {}, stateOverride = {}, options = {}) {
  const stateModule = stateFor(() => {}); const state = { ...active, ...stateOverride };
  const auth = { ApiError, errorMessage: error => error?.message ?? 'Error', useAuth: () => ({ status: 'authenticated', user: { id: 'actor-A', role: 'USER', status: 'ACTIVE' }, ...authOverride }) };
  const hooks = { useReports: () => state, useReportReconcile: () => state, reportStore: { run: options.run ?? (() => {}), retry() {}, acknowledge() {} } };
  const router = { Link: link, useLocation: () => ({ pathname: '/account/reports', search: '', hash: '', ...options.location }), useNavigate: () => () => {}, useParams: () => ({ reportId }) };
  const common = load('../src/reports/common.tsx', { 'react/jsx-runtime': jsxRuntime, 'react-router-dom': router, '../auth': auth, '../components': { Notice: notice }, './hooks': hooks, './state': stateModule, './reports.css': {} });
  const modules = { react: options.react ?? React, 'react/jsx-runtime': jsxRuntime, 'react-router-dom': router, '@marketplace/shared': shared, '../auth': auth, '../components': { Notice: notice, Loading: notice }, './common': common, './hooks': hooks, './state': stateModule };
  const buttons = load('../src/reports/button.tsx', modules);
  const pages = load('../src/reports/pages.tsx', { ...modules, '../checkout/hooks': { usePrivateRead: path => { options.onRead?.(path); return { status: 'ready', data: options.data ?? { items: [], page: 1, pageSize: 20, total: 0, asOf: '2026-10-24T12:00:00Z' }, error: null, revision: 1, refresh: async () => {} }; } } });
  return { common, buttons, pages };
}
const markup = (Component, props = {}) => renderToStaticMarkup(React.createElement(Component, props));
function ownReport() { return { ...receipt(), target: { type: 'PRODUCT', id: targetId, label: 'Товар', available: false, url: null }, reason: 'FRAUD', description: '<script>PRIVATE TEXT</script>', resolutionAction: null, resolutionReason: null, resolvedAt: null }; }
function adminReport() { return { ...ownReport(), reporter: { id: 'actor-A', name: 'Автор' }, assignedAdminId: null, targetState: { status: 'ACTIVE', version: 7 }, actions: ['TAKE', 'REJECT', 'RESOLVE'], moderationHistory: [] }; }
test('guest report control preserves login return URL while known self and blocked controls disappear', () => {
  let modules = ui({ status: 'anonymous', user: null }, {}, { location: { pathname: '/products/item', search: '?variant=green', hash: '#reviews' } });
  let html = markup(modules.buttons.ReportButton, { targetType: 'PRODUCT', targetId }); assert.ok(html.includes('returnUrl=%2Fproducts%2Fitem%3Fvariant%3Dgreen%23reviews'));
  modules = ui(); assert.equal(markup(modules.buttons.ReportButton, { targetType: 'PRODUCT', targetId, authorId: 'actor-A' }), '');
  modules = ui({ user: { id: 'actor-A', role: 'USER', status: 'BLOCKED' } }); assert.equal(markup(modules.buttons.ReportButton, { targetType: 'PRODUCT', targetId }), '');
});
test('each report form exposes only reasons allowed for its public target and explains no auto hide', () => {
  const { buttons } = ui();
  for (const targetType of shared.REPORT_TARGET_TYPES) {
    const html = markup(buttons.ReportCreateForm, { targetType, targetId, titleId: 'title', onClose() {} });
    for (const reason of shared.REPORT_REASONS) assert.equal(html.includes(`value="${reason}"`), shared.REPORT_REASONS_BY_TARGET[targetType].includes(reason), `${targetType}/${reason}`);
    assert.ok(html.includes('не приховує об’єкт')); assert.ok(html.includes('2000')); assert.ok(html.includes('disabled="">Надіслати скаргу'));
  }
});
test('own report detail escapes plaintext and never links an unavailable or external target', () => {
  const report = ownReport(); const { common } = ui(); const html = markup(common.ReportFacts, { report });
  assert.ok(html.includes('&lt;script&gt;PRIVATE TEXT&lt;/script&gt;')); assert.ok(!html.includes('<script>')); assert.ok(!html.includes('href='));
  for (const url of ['//evil.test', 'javascript:alert(1)', '/%2f/evil.test', '/\\evil.test', '/%5cevil.test']) assert.equal(common.reportTargetUrl({ ...report.target, available: true, url }), null);
});
test('blocked reporter retains own history but inactive or non-admin cannot trigger an admin read', () => {
  const reads = []; let modules = ui({ user: { id: 'actor-A', role: 'USER', status: 'BLOCKED' } }, {}, { onRead: path => reads.push(path) });
  assert.ok(markup(modules.pages.MyReportsPage).includes('Історія ваших скарг доступна')); assert.equal(reads[0], '/reports/mine?page=1&pageSize=20');
  for (const user of [{ id: 'actor-A', role: 'USER', status: 'ACTIVE' }, { id: 'admin-A', role: 'ADMIN', status: 'BLOCKED' }]) {
    modules = ui({ user }, {}, { onRead: () => assert.fail('Unauthorized admin read') }); assert.ok(markup(modules.pages.AdminReportsPage).includes('активним адміністраторам')); assert.ok(markup(modules.pages.AdminReportDetailPage).includes('активним адміністраторам'));
  }
});
test('terminal reports and absent target state cannot expose resolve actions', () => {
  const auth = { user: { id: 'actor-A', role: 'ADMIN', status: 'ACTIVE' } }; const { pages } = ui(auth, { admin: true });
  const terminal = { ...adminReport(), status: 'RESOLVED' }; assert.ok(!markup(pages.AdminReportActions, { report: terminal, ready: true }).includes('Заблокувати товар'));
  const missingTarget = { ...adminReport(), targetState: null }; const html = markup(pages.AdminReportActions, { report: missingTarget, ready: true }); assert.ok(!html.includes('Заблокувати товар')); assert.ok(html.includes('Відхилити скаргу'));
});
test('admin resolve snapshots both versions and trimmed reason only after explicit confirmation', () => {
  const calls = []; let confirmed = false;
  const react = { ...React, useId: () => 'action', useState: initial => [initial === null ? 'RESOLVE' : typeof initial === 'string' ? '  Обґрунтування  ' : confirmed, () => {}] };
  const { pages } = ui({ user: { id: 'actor-A', role: 'ADMIN', status: 'ACTIVE' } }, { admin: true }, { react, run: value => calls.push(value) });
  const findForm = value => { if (!value || typeof value !== 'object') return null; if (value.type === 'form') return value; for (const child of React.Children.toArray(value.props?.children)) { const found = findForm(child); if (found) return found; } return null; };
  let form = findForm(pages.AdminReportActions({ report: adminReport(), ready: true })); form.props.onSubmit({ preventDefault() {} }); assert.equal(calls.length, 0);
  confirmed = true; form = findForm(pages.AdminReportActions({ report: adminReport(), ready: true })); form.props.onSubmit({ preventDefault() {} });
  assert.deepEqual(plain(calls), [{ action: 'RESOLVE', reportId, body: { expectedVersion: 0, expectedTargetVersion: 7, reason: 'Обґрунтування' } }]);
  assert.equal(findForm(pages.AdminReportActions({ report: { ...adminReport(), actions: ['REJECT'] }, ready: true })), null);
});
test('useReports synchronously masks stale actor and privilege data before session effects', () => {
  const state = { ...active, admin: true, phase: 'confirmed', command: { action: 'RESOLVE', reportId, body: { reason: 'SECRET' } }, result: receipt() };
  let auth = { status: 'authenticated', user: { id: 'actor-B', status: 'ACTIVE', role: 'ADMIN' } };
  const realState = stateFor(() => {}); const hooks = load('../src/reports/hooks.ts', { react: { useSyncExternalStore: () => state }, '../auth': { useAuth: () => auth }, './state': { ...realState, createReportStore: () => ({ snapshot() {}, subscribe() {} }) } });
  assert.equal(hooks.useReports().result, null); auth = { status: 'authenticated', user: { id: 'actor-A', status: 'ACTIVE', role: 'USER' } }; assert.equal(hooks.useReports().command, null);
  auth = { status: 'authenticated', user: { id: 'actor-A', status: 'ACTIVE', role: 'ADMIN' } }; assert.equal(hooks.useReports().result.id, reportId);
});
test('confirmed replay and stale conflict force a fresh read without prematurely dismissing a create receipt', () => {
  let state = { ...active, phase: 'confirmed', command: command(), result: receipt() }; let refreshed = 0; let acknowledged = 0;
  const realState = stateFor(() => {}); const effects = []; const refs = [{ current: null }, { current: null }]; let refIndex = 0;
  const hooks = load('../src/reports/hooks.ts', { react: { useEffect: effect => effects.push(effect), useRef: () => refs[refIndex++], useSyncExternalStore: () => state }, '../auth': { useAuth: () => ({ status: 'authenticated', user: { id: 'actor-A', role: 'USER', status: 'ACTIVE' } }) }, './state': { ...realState, createReportStore: () => ({ snapshot() {}, subscribe() {}, acknowledge() { acknowledged += 1; } }) } });
  const resource = { revision: 1, status: 'ready', refresh: async fresh => { assert.equal(fresh, true); refreshed += 1; } };
  hooks.useReportReconcile(resource); effects.splice(0).forEach(effect => effect()); assert.equal(refreshed, 1); assert.equal(acknowledged, 0);
  state = { ...active, phase: 'error', error: new ApiError(409, 'VERSION_CONFLICT') }; refIndex = 0; hooks.useReportReconcile({ ...resource, revision: 2 }); effects.splice(0).forEach(effect => effect()); assert.equal(refreshed, 2);
});
