import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { test } from 'node:test';
import ts from 'typescript';

class ApiError extends Error {
  constructor(status, code, message, details = [], businessDetails) { super(message); Object.assign(this, { status, code, details, businessDetails }); }
}
const plain = value => JSON.parse(JSON.stringify(value));
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
function load(path, dependencies, environment = {}) {
  const exports = {};
  const source = readFileSync(new URL(path, import.meta.url), 'utf8');
  const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  runInNewContext(js, { exports, Blob, crypto: { randomUUID }, URLSearchParams,
    require: name => { assert.ok(name in dependencies, `Unexpected dependency ${name}`); return dependencies[name]; }, ...environment });
  return exports;
}
function forAuth(auth) {
  const client = load('../src/products/client.ts', { '../auth': auth });
  return load('../src/checkout/state.ts', { '../auth': auth, '../products/client': client });
}
const moduleFor = apiRequest => forAuth({ ApiError, apiRequest });
const delivery = () => ({ recipientFirstName: ' Олена ', recipientLastName: ' Коваль ', recipientPhone: '+380501234567', recipientEmail: 'BUYER@example.invalid ', city: ' Київ ', deliveryMethod: 'BRANCH', requestedCarrier: ' Перевізник ', branchNumber: ' 17 ', addressLine: null, postalCode: '', deliveryNote: '  ' });
const quote = (version = 3) => ({ quoteId: 'quote-A', quoteToken: 'private-token-A', cartId: 'cart-A', cartVersion: version, delivery: delivery(), totalAmountMinor: '9007199254740993', currency: 'UAH', stores: [{ storeId: 'one', storeName: 'Перший', items: [] }, { storeId: 'two', storeName: 'Другий', items: [] }], serverNow: '2026-10-23T12:00:00.000Z', expiresAt: '2026-10-23T12:05:00.000Z' });
const create = () => ({ kind: 'create', request: { path: '/checkouts', method: 'POST', body: { quoteId: 'quote-A', quoteToken: 'private-token-A' }, label: 'Створити оформлення', kind: 'create' } });
const confirm = (outcome = 'SUCCESS') => ({ kind: 'confirm', checkoutId: 'checkout-A', paymentId: 'payment-A', request: { path: '/payments/payment-A/confirm-demo', method: 'POST', body: { outcome }, label: 'Оплата' } });
const receipt = () => ({ checkoutId: 'checkout-A', checkoutPublicNumber: '100', paymentId: 'payment-A', expiresAt: '2026-10-23T12:30:00.000Z' });

test('delivery mode switches erase the opposite address and optional empty fields normalize to null', () => {
  const { changeDeliveryMode, normalizeDelivery } = moduleFor(async () => {});
  const original = delivery();
  const courier = changeDeliveryMode(original, 'COURIER');
  assert.equal(courier.branchNumber, null); assert.equal(courier.addressLine, '');
  courier.addressLine = ' Вулиця, 15, кв. 2 ';
  const normalized = normalizeDelivery(courier);
  assert.equal(normalized.addressLine, 'Вулиця, 15, кв. 2'); assert.equal(normalized.recipientEmail, 'buyer@example.invalid');
  assert.equal(normalized.recipientFirstName, 'Олена'); assert.equal(normalized.postalCode, null); assert.equal(normalized.deliveryNote, null);
  const branch = changeDeliveryMode(normalized, 'BRANCH');
  assert.equal(branch.branchNumber, ''); assert.equal(branch.addressLine, null);
  assert.equal(original.branchNumber, ' 17 '); assert.equal(original.addressLine, null, 'form input is not mutated');
});

test('preview preserves the server string total and store groups and never auto-creates or captures', async () => {
  const calls = [];
  const { createCheckoutStore, normalizeDelivery } = moduleFor(async (...args) => { calls.push(args); return quote(); });
  const store = createCheckoutStore(); store.setUser('A');
  await store.preview({ expectedCartVersion: 3, delivery: normalizeDelivery(delivery()) });
  assert.equal(calls.length, 1); assert.equal(calls[0][0], '/checkout/preview'); assert.equal(calls[0][3], undefined);
  assert.equal(store.snapshot().quote.totalAmountMinor, '9007199254740993'); assert.equal(store.snapshot().quote.stores.length, 2);
  assert.equal(store.snapshot().operation.phase, 'idle');
});

test('editing delivery while a preview is pending invalidates its late result', async () => {
  const response = deferred();
  const { createCheckoutStore } = moduleFor(async () => response.promise);
  const store = createCheckoutStore(); store.setUser('A');
  const pending = store.preview({ expectedCartVersion: 3, delivery: delivery() });
  store.clearQuote(); response.resolve(quote());
  assert.equal(await pending, false); assert.equal(store.snapshot().quote, null); assert.equal(store.snapshot().previewPending, false);
});

test('a cart version or identity change discards consent, while unchanged reads preserve the quote', async () => {
  const { createCheckoutStore } = moduleFor(async () => quote());
  const store = createCheckoutStore(); store.setUser('A');
  await store.preview({ expectedCartVersion: 3, delivery: delivery() });
  store.invalidateCart('cart-A', 3); assert.equal(store.snapshot().quote.quoteId, 'quote-A');
  store.invalidateCart('cart-A', 4); assert.equal(store.snapshot().quote, null);
  await store.preview({ expectedCartVersion: 3, delivery: delivery() });
  store.invalidateCart('another-cart', 3); assert.equal(store.snapshot().quote, null);
});

test('private preview, recipient and token vanish on logout and a late response cannot reach another account', async () => {
  const response = deferred(); let reads = 0;
  const { createCheckoutStore } = moduleFor(async () => ++reads === 1 ? quote() : response.promise);
  const store = createCheckoutStore(); store.setUser('A'); await store.preview({ expectedCartVersion: 3, delivery: delivery() });
  const pending = store.preview({ expectedCartVersion: 3, delivery: delivery() });
  store.setUser(null, false); assert.equal(store.snapshot().quote, null); assert.equal(store.snapshot().command, null);
  store.setUser('B'); response.resolve(quote()); await pending;
  assert.equal(store.snapshot().userId, 'B'); assert.equal(store.snapshot().quote, null); assert.equal(store.snapshot().previewError, null);
  store.setUser('A'); assert.equal(store.snapshot().quote, null, 'recipient and quote are never restored from a prior session');
});

test('unknown create retains the exact immutable key and token across logout, account switch and same-owner login', async () => {
  let writes = 0; const calls = [];
  const { createCheckoutStore } = moduleFor(async (path, method, body, headers) => {
    calls.push({ path, method, body: structuredClone(body), key: headers['Idempotency-Key'] });
    if (++writes === 1) throw new ApiError(0, 'NETWORK_ERROR', 'Unknown after commit');
    return receipt();
  });
  const store = createCheckoutStore(); store.setUser('A'); const intent = create();
  await store.run(intent); intent.request.body.quoteToken = 'changed-caller-object';
  assert.equal(store.snapshot().operation.phase, 'uncertain'); assert.equal(store.acknowledge(), false);
  store.setUser(null, false); store.setUser('B');
  assert.equal(store.snapshot().command, null); assert.equal(await store.retry(), false); assert.equal(writes, 1);
  store.setUser('A'); assert.equal(store.snapshot().operation.phase, 'uncertain');
  assert.equal(await store.run(create()), false); assert.equal(writes, 1);
  assert.equal(await store.retry(), true); assert.deepEqual(calls[1], calls[0]);
  assert.equal(store.snapshot().operation.phase, 'confirmed'); assert.equal(store.snapshot().operation.result.checkoutId, 'checkout-A');
});

test('unknown success cannot be changed to failure and survives subsequent auth/block preflight refusals', async () => {
  for (const [status, code] of [[401, 'AUTH_REQUIRED'], [403, 'ACCOUNT_BLOCKED']]) {
    let writes = 0; const calls = [];
    const { createCheckoutStore } = moduleFor(async (_path, _method, body, headers) => {
      calls.push({ body: structuredClone(body), key: headers['Idempotency-Key'] });
      if (++writes === 1) throw new ApiError(0, 'NETWORK_ERROR', 'Unknown');
      if (writes === 2) throw new ApiError(status, code, 'Preflight');
      return { checkoutId: 'checkout-A', outcome: 'SUCCESS', paymentStatus: 'PAID' };
    });
    const store = createCheckoutStore(); store.setUser('A'); await store.run(confirm());
    assert.equal(await store.run(confirm('FAILURE')), false); assert.equal(writes, 1);
    await store.retry(); assert.equal(store.snapshot().denied, true); assert.equal(store.snapshot().quote, null);
    store.setUser('A', true); assert.equal(store.snapshot().operation.phase, 'uncertain');
    await store.retry(); assert.deepEqual(calls[2], calls[0]); assert.equal(calls[2].body.outcome, 'SUCCESS');
  }
});

test('terminal price rejection retains safe old/new details and requires a new preview plus explicit create', async () => {
  const calls = []; let previews = 0;
  const changes = { priceChanges: [{ sourceCartItemId: 'line', oldRegularUnitPriceMinor: '100', newRegularUnitPriceMinor: '90', oldUnitPriceMinor: '100', newUnitPriceMinor: '90' }] };
  const { createCheckoutStore } = moduleFor(async (path, _method, _body, headers) => {
    calls.push(path);
    if (path === '/checkout/preview') return { ...quote(), quoteId: `quote-${++previews}` };
    assert.ok(headers['Idempotency-Key']); throw new ApiError(409, 'PRICE_CHANGED', 'Changed', [], changes);
  });
  const store = createCheckoutStore(); store.setUser('A'); await store.preview({ expectedCartVersion: 3, delivery: delivery() }); await store.run(create());
  assert.equal(store.snapshot().quote, null); assert.equal(store.snapshot().operation.phase, 'error');
  assert.deepEqual(store.snapshot().operation.error.businessDetails, changes); assert.equal(await store.retry(), false);
  await store.preview({ expectedCartVersion: 3, delivery: delivery() });
  assert.equal(store.snapshot().quote.quoteId, 'quote-2'); assert.equal(calls.filter(path => path === '/checkouts').length, 1);
});

test('explicit failed demo receipt is terminal and a deliberate retry uses a distinct command key', async () => {
  const calls = [];
  const { createCheckoutStore } = moduleFor(async (path, _method, body, headers) => {
    calls.push({ path, body: structuredClone(body), key: headers['Idempotency-Key'] });
    return path.endsWith('confirm-demo') ? { checkoutId: 'checkout-A', outcome: 'FAILURE', checkoutStatus: 'PENDING_PAYMENT', paymentStatus: 'FAILED', cart: null } : { checkoutId: 'checkout-A', paymentId: 'payment-next' };
  });
  const store = createCheckoutStore(); store.setUser('A'); await store.run(confirm('FAILURE'));
  assert.equal(store.snapshot().operation.phase, 'confirmed'); assert.equal(calls.length, 1);
  assert.equal(await store.retry(), false); store.acknowledge();
  await store.run({ kind: 'retry', checkoutId: 'checkout-A', request: { path: '/checkouts/checkout-A/payments', method: 'POST', body: {}, label: 'Повторити' } });
  assert.equal(calls.length, 2); assert.notEqual(calls[0].key, calls[1].key); assert.deepEqual(calls[1].body, {});
});

test('a pending owner command restored before completion updates only that owner', async () => {
  const response = deferred();
  const { createCheckoutStore } = moduleFor(async () => response.promise);
  const store = createCheckoutStore(); store.setUser('A'); const pending = store.run(create());
  store.setUser(null, false); store.setUser('B'); assert.equal(store.snapshot().operation.phase, 'idle');
  store.setUser('A'); assert.equal(store.snapshot().operation.phase, 'pending');
  response.resolve(receipt()); await pending;
  assert.equal(store.snapshot().operation.phase, 'confirmed'); assert.equal(store.snapshot().operation.result.checkoutId, 'checkout-A');
});

test('private reads serialize focus/reconnect calls and coalesce a trailing fresh read after a write', async () => {
  const first = deferred(); const second = deferred(); let reads = 0;
  const { createPrivateReader } = moduleFor(async () => ++reads === 1 ? first.promise : second.promise);
  const reader = createPrivateReader('/checkouts/checkout-A');
  const pending = reader.refresh(); reader.refresh(); reader.refresh(true); reader.refresh(true);
  assert.equal(reads, 1); first.resolve({ status: 'PENDING_PAYMENT' }); await pending;
  assert.equal(reads, 2); const current = reader.refresh(); second.resolve({ status: 'PAID' }); await current;
  assert.equal(reads, 2); assert.equal(reader.snapshot().data.status, 'PAID');
});

test('pending private reads recover after transient failure without keeping private data or polling hidden/offline pages', async () => {
  for (const [status, code, terminal] of [[0, 'NETWORK_ERROR', 'PAID'], [502, 'REQUEST_FAILED', 'EXPIRED'], [429, 'RATE_LIMITED', 'PAID']]) {
    const recovered = deferred(); let reads = 0;
    const { createPrivateReader } = moduleFor(async () => {
      reads++;
      if (reads === 1) return { status: 'PENDING_PAYMENT', delivery: delivery() };
      if (reads === 2) throw new ApiError(status, code, 'Temporary failure');
      return recovered.promise;
    });
    const reader = createPrivateReader('/checkouts/checkout-A', value => value.status === 'PENDING_PAYMENT');
    await reader.refresh(); assert.equal(reader.snapshot().polling, 'pending');
    await reader.poll(true, true);
    assert.equal(reads, 2); assert.equal(reader.snapshot().data, null); assert.equal(reader.snapshot().polling, 'recovering');
    assert.equal(reader.snapshot().status, 'error'); assert.equal(reader.snapshot().receivedAt, 0);
    await reader.poll(false, true); await reader.poll(true, false);
    assert.equal(reads, 2, 'hidden or offline interval ticks do not request private data');
    const recovery = reader.poll(true, true);
    assert.equal(reader.poll(true, true), recovery); assert.equal(reader.refresh(), recovery);
    assert.equal(reads, 3, 'interval and focus reads coalesce during recovery');
    recovered.resolve({ status: terminal, delivery: delivery() }); await recovery;
    assert.equal(reader.snapshot().data.status, terminal); assert.equal(reader.snapshot().polling, 'stopped');
    await reader.poll(true, true); assert.equal(reads, 3, 'terminal state ends automatic polling');
  }
});

test('auth and ownership refusals stop recovery and cancel a queued fresh read', async () => {
  for (const [status, code] of [[401, 'AUTH_REQUIRED'], [403, 'ACCOUNT_BLOCKED'], [404, 'RESOURCE_NOT_FOUND']]) {
    const refusal = deferred(); let reads = 0;
    const { createPrivateReader } = moduleFor(async () => {
      reads++;
      if (reads === 1) return { status: 'PENDING_PAYMENT', delivery: delivery() };
      if (reads === 2) throw new ApiError(0, 'NETWORK_ERROR', 'Temporary failure');
      return refusal.promise;
    });
    const reader = createPrivateReader('/checkouts/checkout-A', value => value.status === 'PENDING_PAYMENT');
    await reader.refresh(); await reader.poll(true, true);
    assert.equal(reader.snapshot().polling, 'recovering');
    const pending = reader.poll(true, true); reader.refresh(true);
    refusal.reject(new ApiError(status, code, 'Access unavailable')); await pending;
    assert.equal(reader.snapshot().data, null); assert.equal(reader.snapshot().error.code, code);
    assert.equal(reader.snapshot().polling, 'stopped'); assert.equal(reads, 3, 'denial cancels the queued fresh GET');
    await reader.poll(true, true); assert.equal(reads, 3, 'denied resources are not polled');
  }
});

test('clearing a recovering reader cancels polling and rejects a late response from the old session', async () => {
  const response = deferred(); let reads = 0;
  const { createPrivateReader } = moduleFor(async () => {
    reads++;
    if (reads === 1) return { status: 'PENDING_PAYMENT', delivery: delivery() };
    if (reads === 2) throw new ApiError(502, 'REQUEST_FAILED', 'Temporary failure');
    return response.promise;
  });
  const reader = createPrivateReader('/checkouts/checkout-A', value => value.status === 'PENDING_PAYMENT');
  await reader.refresh(); await reader.poll(true, true);
  const recovery = reader.poll(true, true); reader.refresh(true); reader.clear();
  response.resolve({ status: 'PENDING_PAYMENT', delivery: delivery() }); await recovery;
  assert.equal(reader.snapshot().data, null); assert.equal(reader.snapshot().error, null);
  assert.equal(reader.snapshot().status, 'idle'); assert.equal(reader.snapshot().polling, 'stopped');
  await reader.poll(true, true); await reader.refresh(); assert.equal(reads, 3);
  reader.activate(); await reader.poll(true, true);
  assert.equal(reads, 3, 'reactivation cannot restore the preceding session recovery intent');
});

test('unmounted or superseded private readers mask prior data and reject late private responses', async () => {
  const response = deferred();
  const { createPrivateReader } = moduleFor(async () => response.promise);
  const reader = createPrivateReader('/orders/order-A'); const pending = reader.refresh();
  reader.clear(); response.resolve({ delivery: delivery() }); await pending;
  assert.equal(reader.snapshot().data, null); assert.equal(reader.snapshot().status, 'idle');
});

test('remaining time uses server clock and exact boundary, ignoring browser clock skew at receipt', () => {
  const { serverRemaining } = moduleFor(async () => {});
  const start = '2026-10-23T12:00:00.000Z'; const end = '2026-10-23T12:30:00.000Z';
  const local = Date.parse('2030-01-01T01:00:00.000Z');
  assert.equal(serverRemaining(end, start, local, local), 1_800_000);
  assert.equal(serverRemaining(end, start, local, local + 1_800_000), 0);
  assert.equal(serverRemaining(end, start, local, local + 1_900_000), 0);
});

const json = (data, status = 200) => new Response(JSON.stringify(status < 400 ? { data } : { error: data }), { status, headers: { 'Content-Type': 'application/json' } });
function realAuth(fetch) {
  return load('../src/auth.ts', { react: { useSyncExternalStore: () => {} } }, { fetch, AbortController, TextEncoder, URL, navigator: {}, window: { setTimeout, clearTimeout }, BroadcastChannel: undefined });
}

test('checkout 401 refresh repeats the identical create payload and key under the same account', async () => {
  const calls = []; let writes = 0;
  const auth = realAuth(async (path, options) => {
    if (path.endsWith('/login')) return json({ user: { id: 'A' }, accessToken: 'before', expiresIn: 3600 });
    if (path.endsWith('/refresh')) return json({ user: { id: 'A' }, accessToken: 'after', expiresIn: 3600 });
    calls.push({ path, key: options.headers['Idempotency-Key'], body: options.body, bearer: options.headers.Authorization });
    return ++writes === 1 ? json({ code: 'SESSION_EXPIRED', message: 'Expired' }, 401) : json(receipt());
  });
  await auth.signIn({ email: 'a@example.invalid', password: 'fixture-only' });
  const { createCheckoutStore } = forAuth(auth); const store = createCheckoutStore(); store.setUser('A');
  await store.run(create()); assert.equal(calls.length, 2);
  assert.equal(calls[0].key, calls[1].key); assert.equal(calls[0].body, calls[1].body);
  assert.equal(calls[0].bearer, 'Bearer before'); assert.equal(calls[1].bearer, 'Bearer after');
  assert.equal(store.snapshot().operation.phase, 'confirmed');
});

test('a committed checkout hidden by account change is recovered only by its owner and original key', async () => {
  const started = deferred(); const response = deferred(); const writes = []; const saved = new Map(); let structures = 0;
  const auth = realAuth(async (path, options) => {
    if (path.endsWith('/login')) { const who = JSON.parse(options.body).email.startsWith('a@') ? 'A' : 'B'; return json({ user: { id: who }, accessToken: `token-${who}`, expiresIn: 3600 }); }
    const key = options.headers['Idempotency-Key'];
    writes.push({ path, key, bearer: options.headers.Authorization, body: options.body });
    if (saved.has(key)) return json(saved.get(key));
    structures++; saved.set(key, receipt()); started.resolve(); await response.promise; return json(receipt());
  });
  const { createCheckoutStore } = forAuth(auth); const store = createCheckoutStore();
  await auth.signIn({ email: 'a@example.invalid', password: 'fixture-only' }); store.setUser('A');
  const original = store.run(create()); await started.promise;
  await auth.signIn({ email: 'b@example.invalid', password: 'fixture-only' }); store.setUser('B');
  response.resolve(); assert.equal(await original, false); assert.equal(store.snapshot().command, null);
  assert.equal(await store.retry(), false); assert.equal(writes.length, 1);
  await auth.signIn({ email: 'a@example.invalid', password: 'fixture-only' }); store.setUser('A');
  assert.equal(store.snapshot().operation.phase, 'uncertain');
  await store.retry(); assert.equal(writes.length, 2); assert.deepEqual(writes[1], writes[0]); assert.equal(structures, 1);
  assert.equal(store.snapshot().operation.result.checkoutId, 'checkout-A');
});


test('maintenance keeps create, retry and both DEMO outcomes bound to their initial payload and owner', async () => {
  const retry = { kind: 'retry', checkoutId: 'checkout-A', request: { path: '/checkouts/checkout-A/retry-payment', method: 'POST', body: { expectedVersion: 2 }, label: 'Повторити оплату' } };
  for (const command of [create(), retry, confirm('SUCCESS'), confirm('FAILURE')]) {
    let paused = true; const calls = [];
    const { createCheckoutStore } = moduleFor(async (path, method, body, headers) => {
      calls.push({ path, method, body: structuredClone(body), key: headers['Idempotency-Key'] });
      if (paused) throw new ApiError(503, 'MAINTENANCE_MODE', 'Покупки призупинено');
      return receipt();
    });
    const store = createCheckoutStore(); store.setUser('A'); await store.run(command);
    assert.equal(store.snapshot().operation.phase, 'uncertain'); assert.equal(store.snapshot().denied, false);
    assert.equal(await store.run(create()), false); assert.equal(calls.length, 1);
    store.setUser('B'); assert.equal(store.snapshot().command, null); assert.equal(await store.retry(), false);
    store.setUser('A'); paused = false; await store.retry();
    assert.deepEqual(calls[1], calls[0]); assert.equal(store.snapshot().operation.phase, 'confirmed');
  }
});

test('maintenance preview refusal leaves delivery input intact for a deliberate new preview', async () => {
  let paused = true; const calls = []; const draft = { expectedCartVersion: 3, delivery: delivery() }; const before = plain(draft);
  const { createCheckoutStore } = moduleFor(async (path, method, body) => {
    calls.push({ path, method, body: structuredClone(body) });
    if (paused) throw new ApiError(503, 'MAINTENANCE_MODE', 'Покупки призупинено');
    return quote();
  });
  const store = createCheckoutStore(); store.setUser('A'); await store.preview(draft);
  assert.equal(store.snapshot().previewError.code, 'MAINTENANCE_MODE'); assert.equal(store.snapshot().denied, false); assert.deepEqual(plain(draft), before);
  paused = false; await store.preview(draft); assert.deepEqual(calls[1], calls[0]); assert.equal(store.snapshot().quote.quoteId, 'quote-A');
});


test('quick checkout scopes one owned current row without changing another selected row or its quantity', () => {
  const { checkoutSourceItemIds, checkoutSelection, quoteMatchesScope } = moduleFor(async () => {});
  const chosen = 'abcdef00-0000-4000-8000-000000000001'; const other = 'abcdef00-0000-4000-8000-000000000002';
  const cart = { selectionReady: false, groups: [{ items: [{ id: chosen, quantity: 5, eligible: true, isSelected: false }, { id: other, quantity: 2, eligible: false, isSelected: true }] }] };
  const before = plain(cart); const scope = checkoutSourceItemIds(`?cartItemId=${chosen.toUpperCase()}`);
  assert.deepEqual(plain(scope), [chosen]); const selected = checkoutSelection(cart, scope);
  assert.equal(selected.ready, true); assert.equal(selected.unitCount, 5); assert.deepEqual(plain(selected.items.map(item => item.id)), [chosen]); assert.deepEqual(plain(cart), before);
  assert.equal(checkoutSelection(cart).ready, false); assert.equal(checkoutSelection(cart, [other]).ready, false); assert.equal(checkoutSelection(cart, ['missing']).ready, false);
  assert.equal(quoteMatchesScope({ ...quote(), sourceCartItemIds: [chosen] }, scope), true);
  assert.equal(quoteMatchesScope(quote(), scope), false); assert.equal(quoteMatchesScope({ ...quote(), sourceCartItemIds: [other] }, scope), false);
  assert.equal(quoteMatchesScope({ ...quote(), sourceCartItemIds: [chosen] }), false); assert.equal(quoteMatchesScope(quote()), true);
  for (const search of ['?cartItemId=', '?cartItemId=bad', `?cartItemId=${chosen}&cartItemId=${other}`, `?cartItemId=${chosen}&other=true`, '?other=true']) assert.throws(() => checkoutSourceItemIds(search));
});

test('scoped preview preserves canonical row IDs in a maintenance retry and create submits only the server quote', async () => {
  const id = 'abcdef00-0000-4000-8000-000000000001'; const calls = []; let paused = true;
  const { createCheckoutStore } = moduleFor(async (path, method, body) => {
    calls.push({ path, method, body: structuredClone(body) });
    if (paused) throw new ApiError(503, 'MAINTENANCE_MODE', 'Paused');
    return path === '/checkout/preview' ? { ...quote(), sourceCartItemIds: [id] } : receipt();
  });
  const store = createCheckoutStore(); store.setUser('A'); const input = { expectedCartVersion: 3, delivery: delivery(), sourceCartItemIds: [id] };
  await store.preview(input); paused = false; await store.preview(input); assert.deepEqual(calls[1], calls[0]);
  assert.deepEqual(plain(store.snapshot().quote.sourceCartItemIds), [id]); await store.run(create());
  assert.deepEqual(calls[2].body, { quoteId: 'quote-A', quoteToken: 'private-token-A' });
});
