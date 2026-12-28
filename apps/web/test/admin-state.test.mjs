import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { test } from 'node:test';
import React from 'react';
import * as jsxRuntime from 'react/jsx-runtime';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';

class ApiError extends Error { constructor(status, code) { super(code); Object.assign(this, { status, code }); } }
const plain = value => JSON.parse(JSON.stringify(value));
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
function load(file, modules = {}, environment = {}) {
  const exports = {};
  runInNewContext(ts.transpileModule(readFileSync(new URL(file, import.meta.url), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText,
    { exports, URLSearchParams, crypto: { randomUUID }, require(name) { assert.ok(name in modules, `Unexpected dependency ${name}`); return modules[name]; }, localStorage: { setItem() { assert.fail('Private admin intents must remain in memory'); } }, sessionStorage: { setItem() { assert.fail('Private admin intents must remain in memory'); } }, ...environment });
  return exports;
}
const stateFor = apiRequest => load('../src/admin/state.ts', { '../auth': { ApiError, apiRequest } });
const userId = 'abcdef00-0000-4000-8000-000000000001';
const actorId = 'abcdef00-0000-4000-8000-000000000002';
const command = () => ({ action: 'BLOCK_USER', targetId: userId, body: { expectedVersion: 3, reason: 'Перевірена причина' } });
const receipt = () => ({ id: userId, status: 'BLOCKED', version: 4, action: 'BLOCK', changed: true, occurredAt: '2026-10-24T10:00:00.000Z' });
const active = store => store.setActor(actorId, true, true);

test('admin writes use only user moderation and whitelisted settings routes', () => {
  const { adminRequest, adminResource } = stateFor(() => assert.fail('Route selection cannot send a request'));
  for (const [action, path, method] of [['BLOCK_USER', '/admin/users/a%2Fb/block', 'POST'], ['UNBLOCK_USER', '/admin/users/a%2Fb/unblock', 'POST'], ['UPDATE_SETTING', '/admin/settings/a%2Fb', 'PUT']]) assert.deepEqual(plain(adminRequest({ action, targetId: 'a/b' })), { path, method });
  assert.equal(adminResource(command()), `/admin/users/${userId}`); assert.equal(adminResource({ action: 'UPDATE_SETTING' }), '/admin/settings');
});

test('lost admin response retains an immutable original payload and key, blocks duplicates and requires fresh reconciliation', async () => {
  const calls = []; const pending = deferred(); const { createAdminStore, adminLocked } = stateFor(async (...args) => { calls.push(args); if (calls.length === 1) return pending.promise; return receipt(); });
  const store = createAdminStore(); active(store); const original = command(); const sent = store.run(original);
  original.body.expectedVersion = 91; original.body.reason = 'Edited draft'; original.targetId = 'another';
  assert.equal(await store.run(command()), false); assert.equal(calls.length, 1); pending.reject(new ApiError(0, 'NETWORK_ERROR')); await sent;
  assert.equal(store.snapshot().phase, 'uncertain'); assert.equal(store.beginReconcile(`/admin/users/${userId}`), null); assert.equal(store.hasUnresolved(), true);
  assert.equal(await store.run(command()), false); await store.retry();
  assert.deepEqual(plain(calls[1][2]), { expectedVersion: 3, reason: 'Перевірена причина' }); assert.equal(calls[1][3]['Idempotency-Key'], calls[0][3]['Idempotency-Key']); assert.equal(calls[1][0], `/admin/users/${userId}/block`);
  assert.equal(Object.isFrozen(store.snapshot().command.body), true); assert.equal(store.snapshot().phase, 'confirmed'); assert.equal(adminLocked(store.snapshot()), true);
  assert.equal(store.beginReconcile('/admin/settings'), null); assert.equal(await store.run(command()), false);
  const finish = store.beginReconcile(`/admin/users/${userId}`); assert.equal(finish(), true); assert.equal(finish(), false); assert.equal(adminLocked(store.snapshot()), false);
  await store.run(command()); assert.notEqual(calls[2][3]['Idempotency-Key'], calls[1][3]['Idempotency-Key']);
});

test('pending action survives account switch without leaking its command or late receipt to the next actor', async () => {
  const calls = []; const pending = deferred(); const { createAdminStore } = stateFor(async (...args) => { calls.push(args); return calls.length === 1 ? pending.promise : receipt(); });
  const store = createAdminStore(); active(store); const first = store.run(command()); store.setActor('other-admin', true, true);
  assert.equal(store.snapshot().command, null); assert.equal(store.snapshot().result, null); pending.resolve(receipt()); await first;
  assert.equal(store.snapshot().phase, 'idle'); assert.equal(store.snapshot().result, null); active(store); assert.equal(store.snapshot().phase, 'uncertain'); await store.retry();
  assert.equal(calls[0][3]['Idempotency-Key'], calls[1][3]['Idempotency-Key']); assert.equal(store.snapshot().result.id, userId);
});

test('role removal or blocking masks retained writes, denies replay, and invalidates stale reconcile tickets', async () => {
  let calls = 0; const { createAdminStore } = stateFor(async () => { calls++; return receipt(); }); const store = createAdminStore();
  for (const [id, isActive, admin] of [[null, false, false], [actorId, true, false], [actorId, false, true]]) { store.setActor(id, isActive, admin); assert.equal(await store.run(command()), false); }
  assert.equal(calls, 0); active(store); await store.run(command()); const finish = store.beginReconcile(`/admin/users/${userId}`);
  store.setActor(actorId, false, true); assert.equal(store.snapshot().command, null); assert.equal(await store.retry(), false); assert.equal(finish(), false);
  active(store); assert.equal(store.snapshot().phase, 'confirmed'); assert.equal(store.beginReconcile(`/admin/users/${userId}`)(), true);
});

test('an uncertain intent only resolves on a receipt or finalized business conflict; early refusals preserve its key', async () => {
  for (const [status, code] of [[400, 'VALIDATION_ERROR'], [403, 'FORBIDDEN'], [404, 'RESOURCE_NOT_FOUND'], [429, 'RATE_LIMITED'], [409, 'IDEMPOTENCY_KEY_EXPIRED'], [503, 'UNAVAILABLE']]) {
    let calls = 0; const { createAdminStore } = stateFor(async () => { throw ++calls === 1 ? new ApiError(0, 'NETWORK_ERROR') : new ApiError(status, code); });
    const store = createAdminStore(); active(store); await store.run(command()); await store.retry(); assert.equal(store.snapshot().phase, 'uncertain', code); assert.equal(store.beginReconcile(`/admin/users/${userId}`), null, code);
  }
  for (const code of ['VERSION_CONFLICT', 'STATUS_CONFLICT', 'VERSION_LIMIT_REACHED']) {
    let calls = 0; const { createAdminStore } = stateFor(async () => { throw ++calls === 1 ? new ApiError(0, 'NETWORK_ERROR') : new ApiError(409, code); }); const store = createAdminStore(); active(store); await store.run(command()); await store.retry();
    assert.equal(store.snapshot().phase, 'error'); assert.equal(store.hasUnresolved(), false); assert.equal(await store.run(command()), false); assert.equal(store.beginReconcile(`/admin/users/${userId}`)(), true);
  }
});

test('setting create, invalid-row repair and no-op preserve typed payload and exact expectedVersion', async () => {
  const calls = []; const { createAdminStore, settingValue, validReason } = stateFor(async (...args) => { calls.push(args); return { setting: { key: 'supportEmail', value: 'help@example.invalid', version: 7 }, changed: false }; });
  assert.equal(settingValue('commissionRateBps', '0'), 0); assert.equal(settingValue('commissionRateBps', '10000'), 10000); assert.equal(settingValue('shippedAttentionDays', '90'), 90);
  assert.equal(settingValue('chatImageMaxBytes', '1024'), 1024); assert.equal(settingValue('chatImageMaxBytes', '5242880'), 5242880);
  for (const value of ['1023', '5242881', ' 1024', '1e4']) assert.throws(() => settingValue('chatImageMaxBytes', value));
  assert.equal(settingValue('supportEmail', ' HELP@EXAMPLE.INVALID '), 'help@example.invalid'); assert.equal(settingValue('marketplaceName', ' Нова назва '), 'Нова назва');
  for (const value of ['01', ' 10', '+1', '1e2', '1.5', '10001']) assert.throws(() => settingValue('commissionRateBps', value));
  assert.throws(() => settingValue('shippedAttentionDays', '0')); assert.throws(() => settingValue('marketplaceName', 'a\nb')); assert.throws(() => settingValue('supportEmail', 'bad'));
  assert.equal(validReason('🙂'.repeat(2000)), true); assert.equal(validReason('🙂'.repeat(2001)), false); assert.equal(validReason('  '), false); assert.equal(validReason('text\u0000'), false);
  const store = createAdminStore(); active(store);
  for (const expectedVersion of [null, 7]) { await store.run({ action: 'UPDATE_SETTING', targetId: 'supportEmail', body: { value: 'help@example.invalid', expectedVersion, reason: 'Перевірено' } }); assert.equal(store.snapshot().result.changed, false); assert.equal(store.beginReconcile('/admin/settings')(), true); }
  assert.equal(calls[0][2].expectedVersion, null); assert.equal(calls[1][2].expectedVersion, 7);
});

test('strict URL filters preserve exact large numbers, reject malformed queries and round-trip detail return state', () => {
  const { parseAdminFilters, adminFilterSearch, adminListPath } = load('../src/admin/filters.ts');
  for (const kind of ['users', 'orders', 'payments', 'audit']) for (const search of ['?page=01', '?page=1&page=2', '?page=1e2', '?page=0x10', '?page=%201', '?page=-1', '?page=100001', '?pageSize=101', '?unknown=x']) assert.throws(() => parseAdminFilters(kind, search), `${kind} ${search}`);
  const exact = parseAdminFilters('payments', '?publicNumber=9223372036854775807&status=PAID&page=7&pageSize=5'); assert.equal(exact.values.publicNumber, '9223372036854775807'); assert.ok(adminListPath('payments', exact).includes('publicNumber=9223372036854775807'));
  assert.deepEqual(plain(parseAdminFilters('payments', adminFilterSearch(exact))), plain(exact));
  for (const value of ['9223372036854775808', '01', '+1', ' 1', '1-1']) assert.throws(() => parseAdminFilters('payments', `?publicNumber=${encodeURIComponent(value)}`));
  assert.equal(parseAdminFilters('orders', '?publicNumber=9007199254740993-2').values.publicNumber, '9007199254740993-2'); assert.throws(() => parseAdminFilters('orders', '?blockedSeller=true&status=COMPLETED')); assert.throws(() => parseAdminFilters('orders', '?blockedSeller=1'));
  assert.equal(parseAdminFilters('users', `?userId=${userId.toUpperCase()}&search=%20Name%20`).values.userId, userId); assert.throws(() => parseAdminFilters('users', '?search=' + 'x'.repeat(101))); assert.throws(() => parseAdminFilters('users', '?userId=not-uuid'));
  assert.throws(() => parseAdminFilters('audit', '?from=2026-10-01T00:00:00Z')); assert.throws(() => parseAdminFilters('audit', '?from=2026-02-30T00:00:00Z&to=2026-03-01T00:00:00Z')); assert.throws(() => parseAdminFilters('audit', '?action=user_blocked'));
  const audit = parseAdminFilters('audit', '?from=2026-10-01T00:00:00Z&to=2026-11-01T00:00:00.000Z&action=USER_BLOCKED'); assert.equal(audit.values.action, 'USER_BLOCKED');
});

// Minimal lifecycle harness executes the real hooks with controlled auth/network;
// effects are deliberately delayed to inspect the synchronous privacy boundary.
function harness() {
  const slots = []; let cursor = 0; let queued = [];
  const changed = (a, b) => !a || a.length !== b.length || a.some((item, index) => !Object.is(item, b[index]));
  const effect = (fn, deps) => { const index = cursor++; const old = slots[index]; if (changed(old?.deps, deps)) { slots[index] = { deps, cleanup: old?.cleanup }; queued.push(() => { slots[index].cleanup?.(); slots[index].cleanup = fn(); }); } };
  return { react: { useMemo(fn, deps) { const index = cursor++; if (!slots[index] || changed(slots[index].deps, deps)) slots[index] = { deps, value: fn() }; return slots[index].value; }, useRef(initial) { const index = cursor++; return slots[index] ??= { current: initial }; }, useEffect: effect, useLayoutEffect: effect, useSyncExternalStore(_subscribe, snapshot) { return snapshot(); } }, render(fn) { cursor = 0; return fn(); }, flush() { const effects = queued; queued = []; effects.forEach(fn => fn()); } };
}
const browser = { window: { addEventListener() {}, removeEventListener() {} }, document: { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} }, navigator: { onLine: true } };
test('private admin reader masks data before effects on account, role and status changes and ignores late responses', async () => {
  const requests = []; const apiRequest = () => { const request = deferred(); requests.push(request); return request.promise; };
  const readerModule = load('../src/checkout/state.ts', { '../auth': { ApiError, apiRequest }, '../products/client': {} });
  const life = harness(); let auth = { status: 'authenticated', user: { id: actorId, status: 'ACTIVE', role: 'ADMIN' } };
  const hooks = load('../src/admin/hooks.ts', { react: life.react, '../auth': { useAuth: () => auth }, '../checkout/state': readerModule, './state': stateFor(apiRequest) }, browser);
  let result = life.render(() => hooks.useAdminRead('/admin/users')); assert.equal(result.data, null); life.flush(); requests[0].resolve({ privateEmail: 'admin-only@example.invalid' }); await result.refresh();
  result = life.render(() => hooks.useAdminRead('/admin/users')); assert.equal(result.data.privateEmail, 'admin-only@example.invalid');
  const late = result.refresh(); auth = { ...auth, user: { ...auth.user, id: 'other-admin' } }; result = life.render(() => hooks.useAdminRead('/admin/users')); assert.equal(result.data, null, 'mask before cleanup'); life.flush(); requests[1].resolve({ privateEmail: 'old@example.invalid' }); await late; assert.equal(life.render(() => hooks.useAdminRead('/admin/users')).data, null);
  requests[2].resolve({ privateEmail: 'next@example.invalid' }); await result.refresh(); assert.equal(life.render(() => hooks.useAdminRead('/admin/users')).data.privateEmail, 'next@example.invalid');
  const denied = result.refresh(); requests[3].reject(new ApiError(403, 'FORBIDDEN')); await denied; result = life.render(() => hooks.useAdminRead('/admin/users')); assert.equal(result.data, null); assert.equal(result.status, 'error');
  for (const user of [{ ...auth.user, role: 'USER' }, { ...auth.user, status: 'BLOCKED' }]) { auth = { ...auth, user }; result = life.render(() => hooks.useAdminRead('/admin/users')); assert.equal(result.data, null); life.flush(); }
  assert.equal(requests.length, 4, 'ineligible actors never start admin reads');
});

test('reconcile hook requires a later successful revision and refuses an unrelated resource or failed refresh', async () => {
  const life = harness(); const state = stateFor(async () => receipt()); const auth = { status: 'authenticated', user: { id: actorId, status: 'ACTIVE', role: 'ADMIN' } };
  const hooks = load('../src/admin/hooks.ts', { react: life.react, '../auth': { useAuth: () => auth }, '../checkout/state': {}, './state': state }, browser);
  active(hooks.adminStore); await hooks.adminStore.run(command()); let refreshes = 0, confirmed = 0;
  const resource = { revision: 4, status: 'ready', refresh: async fresh => { assert.equal(fresh, true); refreshes++; } };
  const render = path => { life.render(() => hooks.useAdminReconcile(resource, path, () => confirmed++)); life.flush(); };
  render('/admin/settings'); assert.equal(refreshes, 0); render(`/admin/users/${userId}`); assert.equal(refreshes, 1); assert.equal(hooks.adminStore.snapshot().phase, 'confirmed');
  resource.status = 'error'; render(`/admin/users/${userId}`); assert.equal(hooks.adminStore.snapshot().phase, 'confirmed'); resource.status = 'ready'; render(`/admin/users/${userId}`); assert.equal(confirmed, 0);
  resource.revision++; render(`/admin/users/${userId}`); assert.equal(confirmed, 1); assert.equal(hooks.adminStore.snapshot().phase, 'idle'); render(`/admin/users/${userId}`); assert.equal(confirmed, 1);
});

const notice = ({ children }) => React.createElement('div', null, children);
const link = ({ to, children, ...props }) => React.createElement('a', { ...props, href: to }, children);
function commonFor(auth) { return load('../src/admin/common.tsx', { react: React, 'react/jsx-runtime': jsxRuntime, 'react-router-dom': { Link: link, useLocation: () => ({ pathname: '/admin/users', search: '' }), useNavigate: () => () => {} }, '../auth': { ApiError, useAuth: () => auth, errorMessage: String, refreshSession: async () => {} }, '../components': { Notice: notice, Loading: notice }, './hooks': { useAdminState: () => ({ phase: 'idle' }) }, './state': stateFor(() => {}), './filters': load('../src/admin/filters.ts') }); }
const activeAuth = () => ({ status: 'authenticated', user: { id: actorId, role: 'ADMIN', status: 'ACTIVE' } });
test('direct admin UI guards never render private children for guests, ordinary users or blocked administrators', () => {
  for (const auth of [{ status: 'anonymous', user: null }, { status: 'authenticated', user: { id: actorId, role: 'USER', status: 'ACTIVE' } }, { status: 'authenticated', user: { id: actorId, role: 'ADMIN', status: 'BLOCKED' } }]) {
    const common = commonFor(auth); const Private = () => { assert.fail('Forbidden private component rendered'); }; const html = renderToStaticMarkup(React.createElement(common.AdminAccess, null, React.createElement(Private))); assert.ok(!html.includes('privateEmail'));
  }
});
test('finance keeps aggregates beyond Int64 exact and labels snapshots, earned commission and reserved payout', () => {
  const money = load('../src/products/money.ts'); const common = commonFor(activeAuth());
  const finance = load('../src/admin/finance.tsx', { 'react/jsx-runtime': jsxRuntime, 'react-router-dom': { Link: link }, '../components': { Notice: notice }, '../products/money': money, './common': common, './filters': {}, './hooks': {} });
  const huge = '922337203685477580799'; const data = { asOf: '2026-10-24T10:00:00Z', grossPaidMinor: huge, allocatedGrossMinor: huge, refundedMinor: '0', netPaidMinor: huge, earnedPlatformFeeMinor: '123', releasedSellerMinor: '456', successfulPaymentCount: 2, allocationCount: 3, byStatus: { HELD: { count: 1, grossMinor: huge, feeSnapshotMinor: huge, sellerSnapshotMinor: '0' } }, hasReservedPaidOut: true };
  const html = renderToStaticMarkup(React.createElement(finance.FinanceSummary, { data })); assert.ok(html.includes(money.formatMoney(huge))); assert.ok(html.includes('Зароблена комісія')); assert.ok(html.includes('Знімок комісії')); assert.ok(html.includes('PAID_OUT')); assert.ok(!html.includes('<input')); assert.ok(!html.includes('<form'));
});
test('audit renders escaped safe scalar changes and a clear unknown-schema state without raw metadata', () => {
  const audit = load('../src/admin/audit.tsx', { 'react/jsx-runtime': jsxRuntime, 'react-router-dom': { Link: link }, '../components': { Notice: notice }, './common': commonFor(activeAuth()), './filters': {}, './hooks': {} });
  const html = renderToStaticMarkup(React.createElement(audit.AuditChange, { change: { available: true, before: { value: '<script>unsafe</script>', version: 3 }, after: { value: 'Safe', version: 4 }, references: {} } })); assert.ok(html.includes('&lt;script&gt;')); assert.ok(!html.includes('<script>')); assert.ok(!html.includes('<textarea')); assert.ok(!html.includes('<form'));
  const unavailable = renderToStaticMarkup(React.createElement(audit.AuditChange, { change: { available: false, before: null, after: null, references: {} } })); assert.ok(unavailable.includes('Деталі зміни недоступні'));
});
test('user detail omits self and ADMIN moderation, keeps paid-obligation explanation and filtered history links', () => {
  const auth = activeAuth(); const state = { userId: actorId, active: true, admin: true, denied: false, phase: 'idle' };
  const target = { id: userId, name: 'Test User', email: 'private@example.invalid', phone: null, role: 'USER', status: 'ACTIVE', version: 3, createdAt: '2026-10-24T10:00:00Z', store: { id: userId, name: 'Магазин', status: 'ACTIVE' }, counts: { buyerOrders: 2, sellerOrders: 3, reviews: 4, reports: 5, disputes: 6 } };
  function render(user) {
    const page = load('../src/admin/users.tsx', { react: React, 'react/jsx-runtime': jsxRuntime, 'react-router-dom': { Link: link, useParams: () => ({ userId }), useLocation: () => ({ search: '?status=ACTIVE&page=3' }) }, '../auth': { useAuth: () => auth }, '../components': { Notice: notice }, './common': commonFor(auth), './filters': load('../src/admin/filters.ts'), './hooks': { useAdminRead: () => ({ data: user, status: 'ready', error: null, revision: 1, refresh: async () => {} }), useAdminReconcile: () => state }, './state': stateFor(() => {}) });
    return renderToStaticMarkup(React.createElement(page.AdminUserDetailPage));
  }
  const html = render(target); assert.ok(html.includes('Заблокувати користувача')); assert.ok(html.includes('уже оплачені') || html.includes('Уже оплачені')); assert.ok(html.includes(`buyerId=${userId}`)); assert.ok(html.includes(`reporterUserId=${userId}`)); assert.ok(html.includes('status=ACTIVE&amp;page=3'));
  assert.ok(!render({ ...target, role: 'ADMIN' }).includes('Заблокувати користувача')); assert.ok(!render({ ...target, id: actorId }).includes('Заблокувати користувача'));
});

test('settings expose invalid-row repair with the existing version and refresh public info only after confirmed reconciliation', () => {
  const auth = activeAuth(); let reconciled; let publicRefreshes = 0;
  const settings = load('../src/admin/settings.tsx', { react: React, 'react/jsx-runtime': jsxRuntime, '../components': { Notice: notice }, '../platform-info': { usePlatformInfo: () => ({ refresh: async () => { publicRefreshes++; } }) }, './common': commonFor(auth), './state': stateFor(() => {}), './hooks': {
    useAdminRead: () => ({ status: 'ready', error: null, revision: 1, refresh: async () => {}, data: { asOf: '2026-10-24T10:00:00Z', items: [{ key: 'marketplaceName', value: null, version: 7, configured: false, invalid: true, updatedAt: null, updatedBy: null }, { key: 'commissionRateBps', value: null, version: null, configured: false, invalid: false, updatedAt: null, updatedBy: null }] } }),
    useAdminReconcile: (_resource, path, onConfirmed) => { assert.equal(path, '/admin/settings'); reconciled = onConfirmed; return { userId: actorId, active: true, admin: true, denied: false, phase: 'idle' }; },
  } });
  const html = renderToStaticMarkup(React.createElement(settings.AdminSettingsPage)); assert.ok(html.includes('виправлення версії 7')); assert.ok(html.includes('Виправити значення')); assert.ok(html.includes('Комісію не налаштовано')); assert.ok(!html.includes('Активація технічного обслуговування ще не реалізована')); assert.equal(publicRefreshes, 0);
  reconciled({ setting: { key: 'commissionRateBps' }, changed: true }); assert.equal(publicRefreshes, 0); reconciled({ setting: { key: 'marketplaceName' }, changed: false }); assert.equal(publicRefreshes, 1);
});

// Render the actual component tree with persistent per-type/key useState slots.
// Unlike static HTML assertions this exercises draft events, keyed mounts and
// unmounts across refreshes without adding a browser dependency to the unit suite.
function componentHarness() {
  const instances = new Map(), types = new Map(); let activeInstance, cursor = 0, seen;
  const react = { useState(initial) { const owner = activeInstance; const slot = cursor++; if (!(slot in owner.slots)) owner.slots[slot] = typeof initial === 'function' ? initial() : initial; return [owner.slots[slot], next => { owner.slots[slot] = typeof next === 'function' ? next(owner.slots[slot]) : next; }]; } };
  function walk(node, path, owner) {
    if (node == null || typeof node === 'boolean') return null;
    if (Array.isArray(node)) return node.map((child, index) => walk(child, `${path}/${child?.key ?? index}`, owner));
    if (!React.isValidElement(node)) return node;
    const keyed = `${path}:${node.key ?? ''}`;
    if (typeof node.type === 'function') {
      if (!types.has(node.type)) types.set(node.type, types.size);
      const identity = `${keyed}:component-${types.get(node.type)}`; seen.add(identity);
      if (!instances.has(identity)) instances.set(identity, { slots: [] });
      const instance = instances.get(identity); activeInstance = instance; cursor = 0;
      return walk(node.type(node.props), `${identity}/render`, instance);
    }
    const children = walk(node.props.children, `${keyed}/children`, owner);
    return node.type === React.Fragment ? children : { type: node.type, props: node.props, instance: owner, children };
  }
  return { react, render(Component) { seen = new Set(); const output = walk(React.createElement(Component), 'root', null); for (const identity of instances.keys()) if (!seen.has(identity)) instances.delete(identity); return output; } };
}
function nodes(tree, predicate) {
  if (Array.isArray(tree)) return tree.flatMap(child => nodes(child, predicate));
  if (!tree || typeof tree !== 'object') return [];
  return [...(predicate(tree) ? [tree] : []), ...nodes(tree.children, predicate)];
}
function formFields(form) {
  return { value: nodes(form, node => node.type === 'select' || node.type === 'input' && node.props.type !== 'checkbox')[0], reason: nodes(form, node => node.type === 'textarea')[0], confirm: nodes(form, node => node.type === 'input' && node.props.type === 'checkbox')[0], submit: nodes(form, node => node.type === 'button' && node.props.type === 'submit')[0] };
}
test('focus-style settings refresh preserves edited forms, disables writes, and resets only changed or completed settings', () => {
  const ui = componentHarness(); const auth = activeAuth(); const calls = []; let reconciled;
  const descriptor = (key, value, version) => ({ key, value, version, configured: true, invalid: false, updatedAt: null, updatedBy: null });
  const resource = { status: 'ready', error: null, revision: 1, refresh: async () => {}, data: { asOf: '2026-10-24T10:00:00Z', items: [descriptor('marketplaceName', 'Крам', 1), descriptor('supportEmail', 'help@example.invalid', 2)] } };
  const settings = load('../src/admin/settings.tsx', { react: ui.react, 'react/jsx-runtime': jsxRuntime, '../components': { Notice: notice }, '../platform-info': { usePlatformInfo: () => ({ refresh: async () => {} }) }, './common': commonFor(auth), './state': stateFor(() => {}), './hooks': {
    adminStore: { run: input => { calls.push(input); return Promise.resolve(true); } }, useAdminRead: () => resource,
    useAdminReconcile: (_resource, _path, callback) => { reconciled = callback; return { userId: actorId, active: true, admin: true, denied: false, phase: 'idle' }; },
  } });
  const renderForms = () => nodes(ui.render(settings.AdminSettingsPage), node => node.type === 'form');
  let forms = renderForms(); const firstNameInstance = forms[0].instance; const emailInstance = forms[1].instance;
  const edit = (form, value, reason) => { const fields = formFields(form); fields.value.props.onChange({ target: { value } }); fields.reason.props.onChange({ target: { value: reason } }); fields.confirm.props.onChange({ target: { checked: true } }); };
  edit(forms[0], 'Незбережена назва', 'Причина назви'); edit(forms[1], 'draft@example.invalid', 'Причина контакту'); forms = renderForms();
  assert.equal(formFields(forms[0]).submit.props.disabled, false);
  resource.status = 'loading'; forms = renderForms();
  assert.equal(forms.length, 2, 'background loading must not unmount forms'); assert.equal(forms[0].instance, firstNameInstance); assert.equal(forms[1].instance, emailInstance);
  assert.equal(formFields(forms[0]).value.props.value, 'Незбережена назва'); assert.equal(formFields(forms[0]).reason.props.value, 'Причина назви'); assert.equal(formFields(forms[0]).confirm.props.checked, true);
  for (const form of forms) { assert.equal(formFields(form).submit.props.disabled, true); form.props.onSubmit({ preventDefault() {} }); } assert.equal(calls.length, 0, 'disabled background forms cannot send an action');
  resource.status = 'ready'; resource.revision++; resource.data = { ...resource.data, items: resource.data.items.map(item => ({ ...item })) }; forms = renderForms();
  assert.equal(forms[0].instance, firstNameInstance); assert.equal(forms[1].instance, emailInstance); assert.equal(formFields(forms[0]).value.props.value, 'Незбережена назва'); assert.equal(formFields(forms[1]).reason.props.value, 'Причина контакту'); assert.equal(formFields(forms[0]).submit.props.disabled, false);
  resource.data = { ...resource.data, items: [descriptor('marketplaceName', 'Серверна назва', 2), resource.data.items[1]] }; resource.revision++; forms = renderForms();
  assert.notEqual(forms[0].instance, firstNameInstance); assert.equal(formFields(forms[0]).value.props.value, 'Серверна назва'); assert.equal(formFields(forms[0]).reason.props.value, ''); assert.equal(formFields(forms[0]).confirm.props.checked, false); assert.equal(forms[1].instance, emailInstance);
  edit(forms[0], 'Серверна назва', 'Підтвердження без зміни'); forms = renderForms(); const beforeNoOp = forms[0].instance;
  forms[0].props.onSubmit({ preventDefault() {} }); assert.equal(calls.length, 1); assert.equal(calls[0].body.expectedVersion, 2);
  resource.status = 'loading'; forms = renderForms(); assert.equal(forms[0].instance, beforeNoOp); assert.equal(forms[1].instance, emailInstance);
  resource.status = 'ready'; resource.revision++; reconciled({ changed: false, setting: resource.data.items[0] }); forms = renderForms();
  assert.notEqual(forms[0].instance, beforeNoOp, 'completed no-op resets its submitted form without requiring a server version change'); assert.equal(formFields(forms[0]).reason.props.value, ''); assert.equal(formFields(forms[0]).confirm.props.checked, false);
  assert.equal(forms[1].instance, emailInstance, 'another setting mutation cannot discard an unsent draft'); assert.equal(formFields(forms[1]).value.props.value, 'draft@example.invalid'); assert.equal(formFields(forms[1]).reason.props.value, 'Причина контакту');
  resource.status = 'error'; resource.error = new ApiError(403, 'FORBIDDEN'); resource.data = null; assert.equal(renderForms().length, 0, 'failed private read removes drafts and private data');
});

test('ReadState keeps a private child only during same-resource loading, never during error or cleared identity state', () => {
  const ui = componentHarness(); const common = commonFor(activeAuth()); const resource = { status: 'ready', error: null, data: { private: true }, refresh: async () => {} };
  function PrivateDraft() { const [value, setValue] = ui.react.useState(''); return React.createElement('input', { value, onChange: event => setValue(event.target.value) }); }
  function Page() { return React.createElement(common.ReadState, { resource }, React.createElement(PrivateDraft)); }
  let input = nodes(ui.render(Page), node => node.type === 'input')[0]; input.props.onChange({ target: { value: 'PRIVATE UNSENT REASON' } }); const instance = input.instance;
  resource.status = 'loading'; input = nodes(ui.render(Page), node => node.type === 'input')[0]; assert.equal(input.instance, instance); assert.equal(input.props.value, 'PRIVATE UNSENT REASON');
  resource.status = 'error'; resource.error = new ApiError(403, 'FORBIDDEN'); assert.equal(nodes(ui.render(Page), node => node.type === 'input').length, 0, 'even a stale DTO cannot display on error');
  resource.status = 'idle'; resource.error = null; resource.data = null; assert.equal(nodes(ui.render(Page), node => node.type === 'input').length, 0);
  resource.status = 'ready'; resource.data = { private: true }; input = nodes(ui.render(Page), node => node.type === 'input')[0]; assert.notEqual(input.instance, instance); assert.equal(input.props.value, '');
});


test('maintenance setting sends an actual boolean with reason/version and supports invalid-row repair', async () => {
  const ui = componentHarness(); const auth = activeAuth(); const calls = []; let reconciled; let refreshes = 0;
  const stateModule = stateFor(async () => {});
  assert.equal(stateModule.settingValue('maintenanceMode', 'true'), true); assert.equal(stateModule.settingValue('maintenanceMode', 'false'), false);
  for (const invalid of ['', '1', '0', 'TRUE', ' false ', 'on']) assert.throws(() => stateModule.settingValue('maintenanceMode', invalid));
  const resource = { status: 'ready', error: null, revision: 1, refresh: async () => {}, data: { asOf: '2026-10-28T10:00:00Z', items: [{ key: 'maintenanceMode', value: null, version: 7, configured: false, invalid: true, updatedAt: null, updatedBy: null }] } };
  const settings = load('../src/admin/settings.tsx', { react: ui.react, 'react/jsx-runtime': jsxRuntime, '../components': { Notice: notice }, '../platform-info': { usePlatformInfo: () => ({ refresh: async () => { refreshes++; } }) }, './common': commonFor(auth), './state': stateModule, './hooks': {
    adminStore: { run: command => { calls.push(command); return Promise.resolve(true); } }, useAdminRead: () => resource,
    useAdminReconcile: (_resource, _path, callback) => { reconciled = callback; return { userId: actorId, active: true, admin: true, denied: false, phase: 'idle' }; },
  } });
  let form = nodes(ui.render(settings.AdminSettingsPage), node => node.type === 'form')[0]; let fields = formFields(form);
  assert.equal(fields.value.type, 'select'); assert.equal(fields.value.props.value, ''); assert.equal(fields.submit.props.disabled, true);
  fields.value.props.onChange({ target: { value: 'false' } }); fields.reason.props.onChange({ target: { value: ' Відновлення після перевірки ' } }); fields.confirm.props.onChange({ target: { checked: true } });
  form = nodes(ui.render(settings.AdminSettingsPage), node => node.type === 'form')[0]; form.props.onSubmit({ preventDefault() {} });
  assert.deepEqual(plain(calls[0]), { action: 'UPDATE_SETTING', targetId: 'maintenanceMode', body: { value: false, expectedVersion: 7, reason: 'Відновлення після перевірки' } }); assert.equal(refreshes, 0);
  reconciled({ changed: true, setting: { key: 'maintenanceMode' } }); assert.equal(refreshes, 1);
});
