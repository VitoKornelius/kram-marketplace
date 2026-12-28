import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { test } from 'node:test';
import ts from 'typescript';

const plain = value => JSON.parse(JSON.stringify(value));
function load(file, modules, extra = {}) {
  const exports = {};
  runInNewContext(ts.transpileModule(readFileSync(new URL(file, import.meta.url), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText,
    { exports, AbortController, require: name => { assert.ok(name in modules, `Unexpected dependency ${name}`); return modules[name]; }, ...extra });
  return exports;
}
const flush = async () => { await Promise.resolve(); await Promise.resolve(); };
const deferred = () => { let resolve; const promise = new Promise(yes => { resolve = yes; }); return { promise, resolve }; };
const json = (data, status = 200) => new Response(JSON.stringify(status < 400 ? { data } : { error: data }), { status, headers: { 'Content-Type': 'application/json' } });

test('guest transport sends only strict target with server cookie and failures remain non-blocking', async () => {
  const calls = [];
  const client = load('../src/analytics-events/client.ts', { '../auth': { analyticsViewRequest: () => assert.fail('guest cannot use auth refresh') } }, { fetch: async (...args) => { calls.push(args); throw new Error('offline'); } });
  await client.sendPublicView({ eventType: 'STORE_VIEW', storeId: 'store-A', userId: 'forged', sessionId: 'forged', occurredAt: '2000-01-01' }, false, () => true, new AbortController().signal);
  assert.equal(calls.length, 1); assert.equal(calls[0][0], '/api/v1/analytics/views');
  assert.equal(calls[0][1].credentials, 'same-origin'); assert.equal(calls[0][1].cache, 'no-store');
  assert.deepEqual(JSON.parse(calls[0][1].body), { eventType: 'STORE_VIEW', storeId: 'store-A' });
  await client.sendPublicView({ eventType: 'PRODUCT_VIEW', productId: 'product-A' }, false, () => false, new AbortController().signal);
  assert.equal(calls.length, 1);
});

test('authenticated tracking keeps strict variant target and never falls back to guest on invalid authentication', async () => {
  const calls = [];
  const client = load('../src/analytics-events/client.ts', { '../auth': { analyticsViewRequest: async (body, guard) => { calls.push({ body, guard }); throw new Error('401'); } } }, { fetch: () => assert.fail('no guest fallback') });
  await client.sendPublicView({ eventType: 'PRODUCT_VIEW', productId: 'p', variantId: 'v', metadata: { forged: true } }, true, () => true, new AbortController().signal);
  assert.deepEqual(plain(calls[0].body), { eventType: 'PRODUCT_VIEW', productId: 'p', variantId: 'v' }); assert.equal(calls[0].guard(), true);
});

function hookHarness() {
  let auth = { status: 'loading', user: null }; let location = { pathname: '/products/A', search: '', key: 'A' }; let cleanup;
  const browser = { location: { ...location } }; const sent = [];
  const module = load('../src/analytics-events/index.ts', {
    react: { useEffect: effect => { cleanup = effect(); } },
    'react-router-dom': { useLocation: () => location }, '../auth': { useAuth: () => auth },
    './client': { sendPublicView: async (body, signed, guard, signal) => { if (guard() && !signal.aborted) sent.push({ body: plain(body), signed }); } },
  }, { window: browser });
  return { sent, render: input => { cleanup?.(); module.usePublicView(input); }, cleanup: () => cleanup?.(), auth: value => { auth = value; }, route: value => { location = value; browser.location = { ...value }; } };
}
test('tracking waits for initialized auth, suppresses failed resources and StrictMode cleanup, and tracks the current account', async () => {
  const h = hookHarness(); const target = { eventType: 'PRODUCT_VIEW', productId: 'A' };
  h.render(target); await flush(); assert.equal(h.sent.length, 0);
  h.auth({ status: 'unavailable', user: null }); h.render(target); await flush(); assert.equal(h.sent.length, 0);
  h.auth({ status: 'anonymous', user: null }); h.render(null); await flush(); assert.equal(h.sent.length, 0);
  h.render(target); h.cleanup(); h.render(target); await flush(); assert.equal(h.sent.length, 1); assert.equal(h.sent[0].signed, false);
  h.auth({ status: 'authenticated', user: { id: 'buyer', status: 'ACTIVE', role: 'USER' } }); h.render(target); await flush(); assert.equal(h.sent.length, 2); assert.equal(h.sent[1].signed, true);
  h.auth({ status: 'authenticated', user: { id: 'buyer', status: 'BLOCKED', role: 'USER' } }); h.render(target); await flush(); assert.equal(h.sent.length, 2);
});
test('abandoned route cannot emit old target even before the effect cleanup; next route waits for its own success', async () => {
  const h = hookHarness(); h.auth({ status: 'anonymous', user: null });
  h.render({ eventType: 'PRODUCT_VIEW', productId: 'A' }); h.route({ pathname: '/products/B', search: '', key: 'B' });
  await flush(); assert.equal(h.sent.length, 0);
  h.render(null); await flush(); assert.equal(h.sent.length, 0);
  h.render({ eventType: 'PRODUCT_VIEW', productId: 'B' }); await flush(); assert.deepEqual(h.sent.map(item => item.body.productId), ['B']);
});

function realAuth(fetch) {
  return load('../src/auth.ts', { react: { useSyncExternalStore() {} } }, { fetch, Blob, TextEncoder, URL, navigator: {}, window: { setTimeout, clearTimeout, location: { origin: 'http://localhost:8088' } }, BroadcastChannel: undefined });
}
test('route guard is rechecked after initial refresh and after a 401 refresh before any stale retry', async () => {
  for (const expired of [true, false]) {
    const refresh = deferred(); const started = deferred(); const sends = []; let current = true;
    const auth = realAuth(async (path, options) => {
      if (path.endsWith('/login')) return json({ user: { id: 'A' }, accessToken: 'token-A', expiresIn: expired ? 0 : 3600 });
      if (path.endsWith('/refresh')) { started.resolve(); return refresh.promise; }
      sends.push(options); return json({ code: 'UNAUTHORIZED', message: 'Expired' }, 401);
    });
    await auth.signIn({ email: 'a@example.invalid', password: 'test' });
    const pending = auth.analyticsViewRequest({ eventType: 'PRODUCT_VIEW', productId: 'old-route' }, () => current);
    const rejection = assert.rejects(pending, error => error.code === 'STALE_ANALYTICS_VIEW');
    await started.promise; current = false; refresh.resolve(json({ user: { id: 'A' }, accessToken: 'token-refreshed', expiresIn: 3600 })); await rejection;
    assert.equal(sends.length, expired ? 0 : 1); if (!expired) { assert.equal(sends[0].headers.Authorization, 'Bearer token-A'); assert.equal(sends[0].credentials, 'same-origin'); }
  }
});
test('view queued during refresh cannot be reassigned to a new authenticated account', async () => {
  const sends = [];
  const auth = realAuth(async (path, options) => {
    if (path.endsWith('/login')) return json({ user: { id: 'A' }, accessToken: 'token-A', expiresIn: 0 });
    if (path.endsWith('/refresh')) return json({ user: { id: 'B' }, accessToken: 'token-B', expiresIn: 3600 });
    sends.push(options); return json({ accepted: true });
  });
  await auth.signIn({ email: 'a@example.invalid', password: 'test' });
  await assert.rejects(auth.analyticsViewRequest({ eventType: 'STORE_VIEW', storeId: 'store' }, () => true), error => error.code === 'SESSION_CHANGED');
  assert.equal(sends.length, 0);
});
