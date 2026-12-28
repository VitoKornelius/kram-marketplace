import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { test } from 'node:test';
import ts from 'typescript';

class ApiError extends Error { constructor(status, code, message) { super(message); this.status = status; this.code = code; } }
function load(path, dependencies = {}) {
  const exports = {};
  const source = readFileSync(new URL(path, import.meta.url), 'utf8');
  runInNewContext(ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText, {
    exports, Blob, URLSearchParams, crypto: { randomUUID }, require: name => {
      assert.ok(name in dependencies, `Unexpected dependency: ${name}`); return dependencies[name];
    },
  });
  return exports;
}
function moduleFor(apiRequest) {
  const auth = { ApiError, apiRequest };
  const client = load('../src/products/client.ts', { '../auth': auth });
  return load('../src/cart/state.ts', { '../auth': auth, '../products/client': client });
}
const plain = value => JSON.parse(JSON.stringify(value));
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const cart = (version, unitCount = 1) => ({ id: 'cart-A', version, unitCount, lineCount: 1, groups: [], eligibleSelectedSubtotalMinor: '9007199254740993', selectionReady: true });
const add = () => ({ path: '/cart/items', method: 'POST', body: { productId: 'product-A', variantId: null, quantity: 1 }, label: 'Додати 1 шт.' });
const receipt = (version = 2) => ({ cartId: 'cart-A', version, changed: true, affectedItemIds: ['item-A'], itemId: 'item-A', quantity: 2, isSelected: false, created: false });

test('quantity zero, fractional and malformed input never becomes remove or a rounded write', () => {
  const module = moduleFor(async () => { throw new Error('No request expected'); });
  for (const value of ['0', '-1', '1.5', '1e2', ' 1', '1 ', '', 'NaN', '2147483648', '9007199254740993']) assert.throws(() => module.parseCartQuantity(value), undefined, value);
  assert.equal(module.parseCartQuantity('1'), 1); assert.equal(module.parseCartQuantity('2147483647'), 2147483647);
});

test('mixed group selection explicitly includes only eligible rows and preserves unavailable intent', () => {
  const { eligibleSelection } = moduleFor(async () => {});
  const items = [{ id: 'a', eligible: true, isSelected: true }, { id: 'b', eligible: true, isSelected: false }, { id: 'unavailable', eligible: false, isSelected: true }];
  assert.deepEqual(plain(eligibleSelection(items)), { ids: ['a', 'b'], checked: false, mixed: true });
  items[1].isSelected = true;
  assert.deepEqual(plain(eligibleSelection(items)), { ids: ['a', 'b'], checked: true, mixed: false });
  assert.deepEqual(plain(eligibleSelection([items[2]])), { ids: [], checked: false, mixed: false });
  assert.equal(items[2].isSelected, true);
});

test('unknown add keeps its exact original key and intent across route reuse and a fresh GET', async () => {
  const calls = []; let writes = 0;
  const { createCartStore } = moduleFor(async (path, method, body, headers) => {
    if (method !== 'POST') return cart(2, 2);
    calls.push({ path, method, body: structuredClone(body), key: headers['Idempotency-Key'] });
    if (++writes === 1) throw new ApiError(0, 'NETWORK_ERROR', 'Lost after commit');
    return receipt();
  });
  const store = createCartStore(); store.setUser('A'); const request = add();
  await store.run('product-A', request); request.body.quantity = 9;
  await store.refresh(); assert.equal(store.snapshot().operation.phase, 'uncertain');
  assert.equal(await store.run('product-A', add()), false); assert.equal(writes, 1);
  await store.retry(); assert.deepEqual(calls[1], calls[0]); assert.equal(store.snapshot().data.unitCount, 2);
  assert.match(store.snapshot().activity.message, /Додано 1 шт/); assert.match(store.snapshot().activity.message, /невибраним/);
});

test('logout/account switch clears DTO immediately and ignores late reads and receipts', async () => {
  const firstRead = deferred(); const oldWrite = deferred(); let reads = 0;
  const { createCartStore } = moduleFor(async (_path, method) => method === 'POST' ? oldWrite.promise : ++reads === 1 ? firstRead.promise : { ...cart(1, 8), id: 'cart-B' });
  const store = createCartStore(); store.setUser('A'); const readA = store.refresh(); const writeA = store.run('product-A', add());
  store.setUser(null); assert.equal(store.snapshot().data, null); assert.equal(store.snapshot().activity, null);
  store.setUser('B'); await store.refresh(); assert.equal(store.snapshot().operation.phase, 'idle');
  firstRead.resolve(cart(9, 99)); oldWrite.resolve(receipt(10)); await Promise.all([readA, writeA]);
  assert.equal(store.snapshot().userId, 'B'); assert.equal(store.snapshot().data.id, 'cart-B'); assert.equal(store.snapshot().data.unitCount, 8);
});

test('an uncertain owner operation survives preflight auth/block refusal but never executes for another user', async () => {
  for (const [status, code] of [[401, 'AUTH_REQUIRED'], [403, 'ACCOUNT_BLOCKED']]) {
    let writes = 0; const keys = [];
    const { createCartStore } = moduleFor(async (_path, method, _body, headers) => {
      if (method !== 'POST') return cart(7, 4);
      keys.push(headers['Idempotency-Key']); writes += 1;
      if (writes === 1) throw new ApiError(0, 'NETWORK_ERROR', 'Unknown');
      if (writes === 2) throw new ApiError(status, code, 'Preflight refusal');
      return receipt(7);
    });
    const store = createCartStore(); store.setUser('A'); await store.run('product-A', add()); await store.retry();
    assert.equal(store.snapshot().data, null); assert.equal(store.snapshot().denied, true);
    store.setUser(null); store.setUser('B'); assert.equal(await store.retry(), false); assert.equal(writes, 2);
    store.setUser('A', true); assert.equal(store.snapshot().operation.phase, 'uncertain'); assert.equal(await store.run('product-A', add()), false);
    await store.retry(); assert.equal(keys[0], keys[1]); assert.equal(keys[1], keys[2]); assert.equal(store.snapshot().denied, false);
  }
});

test('same-user restoration recovers denied state without losing the original unknown operation', async () => {
  let writes = 0;
  const { createCartStore } = moduleFor(async (_path, method) => {
    if (method !== 'POST') return cart(4);
    if (++writes === 1) throw new ApiError(0, 'NETWORK_ERROR', 'Unknown');
    if (writes === 2) throw new ApiError(403, 'ACCOUNT_BLOCKED', 'Blocked');
    return receipt(4);
  });
  const store = createCartStore(); store.setUser('A'); await store.run('product-A', add()); await store.retry();
  store.setUser('A', true); assert.equal(store.snapshot().operation.phase, 'uncertain'); assert.equal(store.snapshot().denied, false);
  await store.retry(); assert.equal(writes, 3); assert.equal(store.snapshot().data.version, 4);
});

test('a conflict fetches current data without automatically replaying or rewriting an absolute quantity intent', async () => {
  const writes = [];
  const { createCartStore } = moduleFor(async (_path, method, body) => {
    if (method !== 'PATCH') return cart(12, 5);
    writes.push(structuredClone(body)); throw new ApiError(409, 'VERSION_CONFLICT', 'Changed');
  });
  const store = createCartStore(); store.setUser('A');
  const request = { path: '/cart/items/item-A', method: 'PATCH', body: { expectedVersion: 3, quantity: 2 }, label: 'Кількість' };
  await store.run('quantity:item-A', request);
  assert.equal(writes.length, 1); assert.equal(store.snapshot().data.version, 12); assert.equal(store.snapshot().operation.phase, 'idle');
  assert.deepEqual(request.body, { expectedVersion: 3, quantity: 2 }); assert.match(store.snapshot().activity.message, /повторіть потрібну зміну/);
  assert.equal(await store.retry(), false);
});

test('a replayed old receipt and pre-mutation read cannot regress current count, version or server subtotal', async () => {
  const stale = deferred(); let reads = 0;
  const { createCartStore } = moduleFor(async (_path, method) => method === 'POST' ? receipt(2) : ++reads === 1 ? stale.promise : cart(15, 18));
  const store = createCartStore(); store.setUser('A'); const oldRead = store.refresh(); await store.run('product-A', add());
  assert.equal(store.snapshot().data.version, 15); assert.equal(store.snapshot().data.unitCount, 18);
  stale.resolve(cart(1, 1)); await oldRead;
  assert.equal(store.snapshot().data.version, 15); assert.equal(store.snapshot().data.eligibleSelectedSubtotalMinor, '9007199254740993');
});

test('failed current-price refresh keeps receipt confirmed and badge state unknown, never false zero', async () => {
  let unavailable = false;
  const { createCartStore } = moduleFor(async (_path, method) => {
    if (method === 'POST') { unavailable = true; return receipt(); }
    if (unavailable) throw new ApiError(0, 'NETWORK_ERROR', 'No current DTO');
    return cart(1, 6);
  });
  const store = createCartStore(); store.setUser('A'); await store.refresh(); await store.run('product-A', add());
  assert.equal(store.snapshot().status, 'error'); assert.equal(store.snapshot().data.unitCount, 6); assert.equal(store.snapshot().operation.phase, 'confirmed');
  assert.equal(await store.run('product-A', add()), false);
  unavailable = false; await store.refresh(); assert.equal(store.snapshot().operation.phase, 'idle');
});

test('same-account cross-tab invalidations coalesce and other accounts never trigger private reads', async () => {
  const first = deferred(); const followUp = deferred(); let reads = 0;
  const { createCartStore } = moduleFor(async () => ++reads === 1 ? first.promise : followUp.promise);
  const store = createCartStore(); store.setUser('A'); const pending = store.refresh();
  store.invalidate('B', 100); store.invalidate('A', 3); store.invalidate('A', 3); store.invalidate('A', 9);
  assert.equal(reads, 1); first.resolve(cart(1)); await pending;
  assert.equal(reads, 2); const coalesced = store.refresh(); followUp.resolve(cart(9)); await coalesced;
  assert.equal(reads, 2); assert.equal(store.snapshot().data.version, 9);
});

test('a pending owner request restored before completion refreshes the current DTO after its receipt', async () => {
  const write = deferred(); let reads = 0;
  const { createCartStore } = moduleFor(async (_path, method) => method === 'POST' ? write.promise : cart(++reads === 1 ? 1 : 8, 4));
  const store = createCartStore(); store.setUser('A'); const original = store.run('product-A', add());
  store.setUser(null); store.setUser('A', true); await store.refresh();
  assert.equal(store.snapshot().operation.phase, 'pending');
  write.resolve(receipt(2)); await original; await store.refresh();
  assert.equal(store.snapshot().operation.phase, 'idle'); assert.equal(store.snapshot().data.version, 8);
  assert.match(store.snapshot().activity.message, /Додано 1 шт/);
});

test('finalized cart refusals settle an unknown write using the same key before allowing a new intent', async () => {
  for (const code of ['CART_ITEM_UNAVAILABLE', 'CART_LIMIT_REACHED', 'CART_AMOUNT_LIMIT_EXCEEDED', 'CART_VERSION_LIMIT_REACHED']) {
    let writes = 0; const keys = [];
    const { createCartStore } = moduleFor(async (_path, method, _body, headers) => {
      if (method !== 'POST') return cart(3);
      keys.push(headers['Idempotency-Key']); writes += 1;
      if (writes === 1) throw new ApiError(0, 'NETWORK_ERROR', 'Unknown');
      if (writes === 2) throw new ApiError(409, code, 'Final refusal');
      return receipt(4);
    });
    const store = createCartStore(); store.setUser('A'); await store.run('product-A', add()); await store.retry();
    assert.equal(keys[0], keys[1], code); assert.equal(store.snapshot().operation.phase, 'idle', code);
    await store.run('product-A', add()); assert.notEqual(keys[2], keys[0], code);
  }
});

test('only the exact currently confirmed complete variant can reach add controls', () => {
  const logic = load('../src/products/variant-logic.ts');
  const { confirmedCartVariant } = load('../src/cart/variant.ts', { '../products/variant-logic': logic });
  const variant = { id: 'variant-real', productId: 'product', isActive: true, optionValueIds: ['red', 'large'], availability: 'IN_STOCK' };
  const detail = { product: { id: 'product' }, options: [{ id: 'color', values: [{ id: 'red' }, { id: 'blue' }] }, { id: 'size', values: [{ id: 'large' }] }], variants: [variant] };
  const selected = { color: 'red', size: 'large' }; const confirmed = { productId: 'product', signature: 'red|large', variant };
  assert.equal(confirmedCartVariant(detail, selected, confirmed), variant);
  for (const selection of [{}, { color: 'red' }, { color: 'blue' }, { color: 'blue', size: 'large' }]) assert.equal(confirmedCartVariant(detail, selection, confirmed), null);
  assert.equal(confirmedCartVariant({ ...detail, product: { id: 'other-product' } }, selected, confirmed), null);
  assert.equal(confirmedCartVariant(detail, selected, null), null);
  assert.equal(confirmedCartVariant(detail, selected, { ...confirmed, variant: { ...variant, isActive: false } }), null);
});


test('maintenance refusal retains exact cart intent and owner key until an explicit retry after reopening', async () => {
  const calls = []; let paused = true;
  const { createCartStore } = moduleFor(async (path, method, body, headers) => {
    if (!method || method === 'GET') return cart(3, 2);
    calls.push({ path, method, body: structuredClone(body), key: headers['Idempotency-Key'] });
    if (paused) throw new ApiError(503, 'MAINTENANCE_MODE', 'Покупки призупинено');
    return receipt(4);
  });
  const store = createCartStore(); store.setUser('A'); await store.refresh();
  const request = { path: '/cart/items/item-A', method: 'PATCH', body: { expectedVersion: 3, quantity: 7 }, label: 'Змінити кількість' };
  await store.run('quantity:item-A', request); request.body.quantity = 1;
  assert.equal(store.snapshot().operation.phase, 'uncertain'); assert.equal(store.snapshot().denied, false);
  await store.refresh(); assert.equal(store.snapshot().data.unitCount, 2); assert.equal(store.snapshot().operation.phase, 'uncertain');
  assert.equal(await store.run('another', add()), false); assert.equal(calls.length, 1);
  store.setUser('B'); assert.equal(await store.retry(), false);
  store.setUser('A'); paused = false; await store.retry();
  assert.deepEqual(calls[1], calls[0]); assert.equal(calls[1].body.quantity, 7); assert.equal(store.snapshot().operation.phase, 'idle');
});


test('Buy now derives its single-row link from the exact refreshed product and variant, including unselected rows', () => {
  const { buyNowCheckoutHref } = load('../src/cart/buy-now.ts');
  const current = { groups: [{ items: [{ id: 'one', productId: 'product-A', variantId: 'red', eligible: true, isSelected: true }, { id: 'two', productId: 'product-A', variantId: 'blue', eligible: true, isSelected: false }] }] };
  assert.equal(buyNowCheckoutHref(current, 'product-A', 'blue'), '/checkout?cartItemId=two');
  assert.equal(buyNowCheckoutHref(current, 'product-A', null), null); assert.equal(buyNowCheckoutHref(null, 'product-A', 'blue'), null);
  current.groups[0].items[1].eligible = false; assert.equal(buyNowCheckoutHref(current, 'product-A', 'blue'), null);
  assert.equal(current.groups[0].items[0].isSelected, true); assert.equal(current.groups[0].items[1].isSelected, false);
});
