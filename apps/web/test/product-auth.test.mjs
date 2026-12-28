import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { test } from 'node:test';
import ts from 'typescript';
import { randomUUID } from 'node:crypto';
const source = readFileSync(new URL('../src/auth.ts', import.meta.url), 'utf8');
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
const json = (data, status = 200) => new Response(JSON.stringify(status < 400 ? { data } : { error: data }), { status, headers: { 'Content-Type': 'application/json' } });
function auth(fetch) {
  const exports = {};
  runInNewContext(compiled, { exports, require: id => { assert.equal(id, 'react'); return { useSyncExternalStore: () => {} }; }, fetch, Blob, AbortController, TextEncoder, URL, navigator: {}, window: { setTimeout, clearTimeout, location: { origin: 'http://localhost:8088' } }, BroadcastChannel: undefined });
  return exports;
}
test('login return preserves a local filtered search with encoded spaces and fragment', () => {
  const module = auth(() => assert.fail('return URL parsing requires no network'));
  for (const value of ['/search?q=red%20dress&sort=price_asc#results', '/catalog?q=%D1%81%D0%B8%D0%BD%D1%96%20%D0%B4%D0%B6%D0%B8%D0%BD%D1%81%D0%B8', '/favorites?page=2&sort=rating_desc'])
    assert.equal(module.safeReturnUrl(value), value);
});
test('login return still rejects external, encoded protocol-relative, control and authentication URLs', () => {
  const module = auth(() => assert.fail('return URL parsing requires no network'));
  for (const value of [null, '', 'https://example.invalid/', '//example.invalid/', '/%2fexample.invalid', '/%5cexample.invalid', '/search?q=%0aLocation', '/search?q=%00', '/search?q=%7f', '/search?q=%', '/login?returnUrl=/favorites', '/reset-password/token'])
    assert.equal(module.safeReturnUrl(value), '/profile', String(value));
});
test('binary upload and private blob share auth refresh, preserving body and idempotency headers through a 401', async () => {
  const calls = []; let uploadCalls = 0; const file = new Blob(['binary image'], { type: 'image/png' });
  const module = auth(async (path, options) => {
    calls.push({ path, options });
    if (path === '/api/v1/auth/login') return json({ user: { id: 'owner' }, accessToken: 'test-token-before', expiresIn: 3600 });
    if (path === '/api/v1/auth/refresh') return json({ user: { id: 'owner' }, accessToken: 'test-token-after', expiresIn: 3600 });
    if (path.endsWith('/uploads')) { uploadCalls += 1; return uploadCalls === 1 ? json({ code: 'UNAUTHORIZED', message: 'Expired' }, 401) : json({ upload: { id: 'file' } }); }
    return new Response('webp preview', { headers: { 'Content-Type': 'image/webp' } });
  });
  await module.signIn({ email: 'test@example.invalid', password: 'test-password-only' });
  await module.apiRequest('/seller/products/product/uploads', 'POST', file, { 'Idempotency-Key': 'stable-key' });
  const uploadRequests = calls.filter(call => call.path.endsWith('/uploads'));
  assert.equal(uploadRequests.length, 2);
  for (const { options } of uploadRequests) { assert.equal(options.body, file); assert.equal(options.headers['Content-Type'], 'image/png'); assert.equal(options.headers['Idempotency-Key'], 'stable-key'); }
  assert.equal(uploadRequests[0].options.headers.Authorization, 'Bearer test-token-before'); assert.equal(uploadRequests[1].options.headers.Authorization, 'Bearer test-token-after');
  const preview = await module.apiBlob('/media/file/private'); assert.equal(await preview.text(), 'webp preview');
  assert.equal(calls.at(-1).options.headers.Authorization, 'Bearer test-token-after');
  assert.equal('accessToken' in module, false);
});
test('checkout price details survive auth transport without changing field-validation compatibility', async () => {
  const details = { priceChanges: [{ orderItemId: randomUUID(), oldRegularUnitPriceMinor: '9007199254740993', newRegularUnitPriceMinor: '9007199254740994', oldUnitPriceMinor: '9007199254740993', newUnitPriceMinor: '9007199254740994' }] };
  const module = auth(async path => path.endsWith('/login') ? json({ user: { id: 'buyer' }, accessToken: 'test', expiresIn: 3600 }) : json({ code: 'PRICE_CHANGED', message: 'Ціна змінилася.', details }, 409));
  await module.signIn({ email: 'test@example.invalid', password: 'test-password-only' });
  await assert.rejects(module.apiRequest('/payments/payment/confirm-demo', 'POST', { outcome: 'SUCCESS' }), error => {
    assert.equal(error.code, 'PRICE_CHANGED'); assert.equal(error.details.length, 0);
    assert.deepEqual(JSON.parse(JSON.stringify(error.businessDetails)), details); return true;
  });
});

test('private blob errors remain structured API failures instead of becoming preview image data', async () => {
  const module = auth(async path => path === '/api/v1/auth/login' ? json({ user: { id: 'owner' }, accessToken: 'test-token', expiresIn: 3600 }) : json({ code: 'NOT_FOUND', message: 'Not found' }, 404));
  await module.signIn({ email: 'test@example.invalid', password: 'test-password-only' });
  await assert.rejects(module.apiBlob('/media/foreign/private'), error => error.status === 404 && error.code === 'NOT_FOUND');
});

test('a cart write queued for refresh cannot move from account A to the new shared-cookie account B', async () => {
  const writes = [];
  const module = auth(async (path, options) => {
    if (path.endsWith('/login')) return json({ user: { id: 'buyer-A' }, accessToken: 'test-A', expiresIn: 0 });
    if (path.endsWith('/refresh')) return json({ user: { id: 'buyer-B' }, accessToken: 'test-B', expiresIn: 3600 });
    writes.push({ path, options }); return json({ cartId: 'cart-B' });
  });
  await module.signIn({ email: 'a@example.invalid', password: 'test-password-only' });
  await assert.rejects(module.apiRequest('/cart/items', 'POST', { productId: 'product', variantId: null, quantity: 1 }, { 'Idempotency-Key': 'queued-A' }), error => error.code === 'SESSION_CHANGED');
  assert.equal(writes.length, 0, 'the old intent must never reach the new account');
  await module.apiRequest('/cart');
  assert.equal(writes[0].options.headers.Authorization, 'Bearer test-B', 'a fresh read can use the accepted new session');
});

test('a 401 cart retry keeps its account identity even if refresh now authenticates another account', async () => {
  const writes = [];
  const module = auth(async (path, options) => {
    if (path.endsWith('/login')) return json({ user: { id: 'buyer-A' }, accessToken: 'test-A', expiresIn: 3600 });
    if (path.endsWith('/refresh')) return json({ user: { id: 'buyer-B' }, accessToken: 'test-B', expiresIn: 3600 });
    writes.push({ path, options }); return json({ code: 'SESSION_EXPIRED', message: 'Expired' }, 401);
  });
  await module.signIn({ email: 'a@example.invalid', password: 'test-password-only' });
  await assert.rejects(module.apiRequest('/cart/items', 'POST', { quantity: 1 }, { 'Idempotency-Key': 'original-A' }), error => error.code === 'SESSION_CHANGED');
  assert.equal(writes.length, 1, 'no retry is sent with account B credentials');
  assert.equal(writes[0].options.headers.Authorization, 'Bearer test-A');
  assert.equal(writes[0].options.headers['Idempotency-Key'], 'original-A');
});

test('a late private response from A is rejected after signing in as B', async () => {
  let finishCart; let startCart;
  const started = new Promise(resolve => { startCart = resolve; });
  const module = auth(async (path, options) => {
    if (path.endsWith('/login')) {
      const who = JSON.parse(options.body).email.startsWith('a@') ? 'A' : 'B';
      return json({ user: { id: `buyer-${who}` }, accessToken: `test-${who}`, expiresIn: 3600 });
    }
    startCart(); return new Promise(resolve => { finishCart = resolve; });
  });
  await module.signIn({ email: 'a@example.invalid', password: 'test-password-only' });
  const pending = module.apiRequest('/cart');
  const rejected = assert.rejects(pending, error => error.code === 'SESSION_CHANGED');
  await started;
  await module.signIn({ email: 'b@example.invalid', password: 'test-password-only' });
  finishCart(json({ privateCart: 'only-for-A' }));
  await rejected;
});

test('real auth, mutation retention and cart state recover a committed A add after switching to B and back', async () => {
  let finishWrite; let startWrite; let quantity = 0;
  const started = new Promise(resolve => { startWrite = resolve; });
  const writes = []; const results = new Map();
  const module = auth(async (path, options) => {
    if (path.endsWith('/login')) {
      const who = JSON.parse(options.body).email.startsWith('a@') ? 'A' : 'B';
      return json({ user: { id: who }, accessToken: `test-${who}`, expiresIn: 3600 });
    }
    if (options.method === 'POST') {
      const key = options.headers['Idempotency-Key'];
      writes.push({ key, bearer: options.headers.Authorization, body: options.body });
      if (results.has(key)) return json(results.get(key));
      quantity++;
      const receipt = { cartId: 'cart-A', version: 2, changed: true, affectedItemIds: ['line'], itemId: 'line', quantity, isSelected: true, created: true };
      results.set(key, receipt); startWrite();
      return new Promise(resolve => { finishWrite = () => resolve(json(receipt)); });
    }
    return json({ id: 'cart-A', version: 2, unitCount: quantity, lineCount: 1, groups: [], eligibleSelectedSubtotalMinor: '100' });
  });
  const load = (path, dependencies) => {
    const exports = {};
    const js = ts.transpileModule(readFileSync(new URL(path, import.meta.url), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
    runInNewContext(js, { exports, require: id => { assert.ok(dependencies[id], `unexpected import ${id}`); return dependencies[id]; }, Blob, crypto: { randomUUID }, URLSearchParams });
    return exports;
  };
  const client = load('../src/products/client.ts', { '../auth': module });
  const { createCartStore } = load('../src/cart/state.ts', { '../auth': module, '../products/client': client });
  const store = createCartStore();
  await module.signIn({ email: 'a@example.invalid', password: 'test-password-only' }); store.setUser('A');
  const intent = { path: '/cart/items', method: 'POST', body: { productId: 'product', variantId: null, quantity: 1 }, label: 'Додати товар' };
  const original = store.run('product', intent); await started;
  await module.signIn({ email: 'b@example.invalid', password: 'test-password-only' }); store.setUser('B');
  finishWrite(); assert.equal(await original, false);
  assert.equal(store.snapshot().data, null); assert.equal(store.snapshot().activity, null);
  assert.equal(await store.retry(), false, 'B cannot settle A intent');
  await module.signIn({ email: 'a@example.invalid', password: 'test-password-only' }); store.setUser('A', true);
  assert.equal(store.snapshot().operation.phase, 'uncertain');
  await store.refresh(); assert.equal(store.snapshot().operation.phase, 'uncertain', 'GET alone does not settle the old add');
  assert.equal(await store.run('new-intent', intent), false); assert.equal(writes.length, 1);
  assert.equal(await store.retry(), true);
  assert.equal(writes.length, 2); assert.deepEqual(writes[1], writes[0]);
  assert.equal(writes[1].bearer, 'Bearer test-A'); assert.equal(quantity, 1);
  assert.equal(store.snapshot().operation.phase, 'idle'); assert.equal(store.snapshot().data.unitCount, 1);
});
