import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { test } from 'node:test';
import ts from 'typescript';

class ApiError extends Error {
  constructor(status, code, message = code) { super(message); Object.assign(this, { status, code }); }
}
const plain = value => JSON.parse(JSON.stringify(value));
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
function moduleFor(apiRequest) {
  const exports = {};
  const source = readFileSync(new URL('../src/fulfillment/state.ts', import.meta.url), 'utf8');
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  runInNewContext(compiled, { exports, crypto: { randomUUID }, encodeURIComponent,
    require(name) { assert.equal(name, '../auth'); return { ApiError, apiRequest }; },
    localStorage: { setItem() { assert.fail('A private intent must never be persisted'); } },
    sessionStorage: { setItem() { assert.fail('A private intent must never be persisted'); } },
  });
  return exports;
}
const ship = (orderId = 'order-A') => ({ orderId, action: 'SHIP', body: { expectedVersion: 0, carrier: 'Nova Poshta', trackingNumber: 'Ab-0123' } });
const receiptCommand = () => ({ orderId: 'order-A', action: 'CONFIRM_RECEIPT', body: { expectedVersion: 4, acknowledged: true } });
const receipt = (version = 5) => ({ storeOrderId: 'order-A', status: 'COMPLETED', version, action: 'CONFIRM_RECEIPT', shipmentId: 'shipment-A', shipmentStatus: 'RECEIVED_CONFIRMED', allocationStatus: 'RELEASED', occurredAt: '2026-10-23T12:00:00.000Z' });

test('dispatch normalization preserves tracking case and accepts version zero and exact field bounds', () => {
  const { normalizeShipment, validShipment } = moduleFor(async () => {});
  assert.deepEqual(plain(normalizeShipment(0, ' Nova Poshta ', ' Ab-0123 ')), ship().body);
  assert.equal(validShipment(normalizeShipment(0, ' N ', ' 0a ')), true);
  assert.equal(validShipment({ expectedVersion: 2147483647, carrier: 'x'.repeat(80), trackingNumber: 'y'.repeat(120) }), true);
  for (const change of [{ expectedVersion: -1 }, { expectedVersion: 2147483648 }, { expectedVersion: 0.5 }, { carrier: '' }, { carrier: 'x'.repeat(81) }, { trackingNumber: '' }, { trackingNumber: 'x'.repeat(121) }]) {
    assert.equal(validShipment({ ...ship().body, ...change }), false);
  }
});

test('receipt sends explicit acknowledgement and version through the buyer-only named endpoint', async () => {
  const calls = []; const { createFulfillmentStore } = moduleFor(async (...args) => { calls.push(args); return receipt(); });
  const store = createFulfillmentStore(); store.setUser('buyer-A');
  assert.equal(await store.run(receiptCommand()), true);
  assert.equal(calls.length, 1); assert.equal(calls[0][0], '/orders/order-A/confirm-receipt');
  assert.equal(calls[0][1], 'POST'); assert.deepEqual(plain(calls[0][2]), { expectedVersion: 4, acknowledged: true });
  assert.match(calls[0][3]['Idempotency-Key'], /^[0-9a-f-]{36}$/);
});

test('one pending command blocks double clicks and the next order until a fresh-read acknowledgement', async () => {
  const pending = deferred(); let writes = 0;
  const { createFulfillmentStore } = moduleFor(async () => { writes += 1; return pending.promise; });
  const store = createFulfillmentStore(); store.setUser('A');
  const first = store.run(ship());
  assert.equal(await store.run(ship('order-B')), false); assert.equal(store.acknowledge(), false);
  pending.resolve(receipt()); await first;
  assert.equal(store.snapshot().phase, 'confirmed');
  assert.equal(await store.run(ship('order-B')), false); assert.equal(writes, 1);
  assert.equal(store.acknowledge(), true); assert.equal(store.snapshot().phase, 'idle');
});

test('lost response retains the original immutable request and key across navigation/account recovery', async () => {
  const calls = []; let writes = 0;
  const { createFulfillmentStore } = moduleFor(async (path, method, body, headers) => {
    calls.push({ path, method, body: plain(body), key: headers['Idempotency-Key'] });
    if (++writes === 1) throw new ApiError(0, 'NETWORK_ERROR');
    return receipt();
  });
  const store = createFulfillmentStore(); store.setUser('A'); const command = ship();
  await store.run(command); command.body.trackingNumber = 'changed-after-send';
  assert.equal(store.snapshot().phase, 'uncertain'); assert.equal(store.acknowledge(), false);
  store.setUser(null); assert.equal(store.snapshot().command, null); assert.equal(store.hasUnresolved(), true);
  store.setUser('B'); assert.equal(await store.retry(), false); assert.equal(store.snapshot().command, null);
  store.setUser('A'); assert.equal(store.snapshot().command.body.trackingNumber, 'Ab-0123');
  assert.equal(await store.run(ship()), false); assert.equal(await store.retry(), true);
  assert.deepEqual(calls[1], calls[0]); assert.equal(writes, 2);
});

test('an initial 401 also retains consent and cannot retry until the originating session is restored', async () => {
  const calls = [];
  const { createFulfillmentStore } = moduleFor(async (...args) => {
    calls.push(args); if (calls.length === 1) throw new ApiError(401, 'SESSION_EXPIRED'); return receipt();
  });
  const store = createFulfillmentStore(); store.setUser('A'); await store.run(receiptCommand());
  assert.equal(store.snapshot().phase, 'uncertain'); assert.equal(store.snapshot().denied, true);
  assert.equal(await store.retry(), false); assert.equal(await store.run(receiptCommand()), false);
  store.setUser(null); store.setUser('A'); assert.equal(await store.retry(), true);
  assert.deepEqual(plain(calls[1]), plain(calls[0]));
});

test('a stale in-flight response is ignored after A → B → A even when it succeeds', async () => {
  const pending = deferred(); let calls = 0;
  const { createFulfillmentStore } = moduleFor(async () => ++calls === 1 ? pending.promise : receipt(8));
  const store = createFulfillmentStore(); store.setUser('A'); const first = store.run(receiptCommand());
  store.setUser('B'); assert.equal(store.snapshot().result, null); assert.equal(store.snapshot().command, null);
  store.setUser('A'); assert.equal(store.snapshot().phase, 'uncertain');
  pending.resolve(receipt(5)); assert.equal(await first, false);
  assert.equal(store.snapshot().phase, 'uncertain'); assert.equal(store.snapshot().result, null);
  assert.equal(await store.retry(), true); assert.equal(store.snapshot().result.version, 8);
});

test('two accounts retain separate uncertain intents for the same resource identity', async () => {
  const calls = [];
  const { createFulfillmentStore } = moduleFor(async (...args) => { calls.push(args); throw new ApiError(0, 'NETWORK_ERROR'); });
  const store = createFulfillmentStore(); store.setUser('A'); await store.run(ship());
  store.setUser('B'); const commandB = ship(); commandB.body.trackingNumber = 'private-B'; await store.run(commandB);
  store.setUser('A'); await store.retry(); assert.equal(calls[2][2].trackingNumber, 'Ab-0123');
  assert.equal(calls[2][3]['Idempotency-Key'], calls[0][3]['Idempotency-Key']);
  assert.notEqual(calls[1][3]['Idempotency-Key'], calls[0][3]['Idempotency-Key']);
  store.setUser('B'); assert.equal(store.snapshot().command.body.trackingNumber, 'private-B');
});

test('validation and expired-key responses cannot discard an earlier ambiguous dispatch', async () => {
  const failures = [new ApiError(502, 'INVALID_RESPONSE'), new ApiError(400, 'VALIDATION_ERROR'), new ApiError(409, 'IDEMPOTENCY_KEY_EXPIRED'), new ApiError(404, 'RESOURCE_NOT_FOUND')];
  const calls = []; const { createFulfillmentStore } = moduleFor(async (...args) => { calls.push(args); throw failures.shift(); });
  const store = createFulfillmentStore(); store.setUser('A'); await store.run(ship());
  for (let index = 0; index < 3; index += 1) { await store.retry(); assert.equal(store.snapshot().phase, 'uncertain'); assert.equal(store.acknowledge(), false); }
  assert.equal(new Set(calls.map(call => call[3]['Idempotency-Key'])).size, 1);
});

test('a finalized workflow refusal resolves uncertainty without granting a release or automatic next step', async () => {
  let calls = 0;
  const { createFulfillmentStore } = moduleFor(async () => { if (++calls === 1) throw new ApiError(0, 'NETWORK_ERROR'); throw new ApiError(409, 'ORDER_HAS_ACTIVE_RETURN'); });
  const store = createFulfillmentStore(); store.setUser('A'); await store.run(receiptCommand()); await store.retry();
  assert.equal(store.snapshot().phase, 'error'); assert.equal(store.snapshot().result, null);
  assert.equal(store.hasUnresolved(), false); assert.equal(await store.retry(), false); assert.equal(calls, 2);
  assert.equal(store.acknowledge(), true);
});

test('successful replay remains owner-bound and locks new actions until fresh-detail acknowledgement', async () => {
  const { createFulfillmentStore } = moduleFor(async () => receipt(5)); const store = createFulfillmentStore(); store.setUser('A');
  await store.run(receiptCommand());
  assert.equal(store.snapshot().phase, 'confirmed'); assert.equal(store.snapshot().result.version, 5);
  assert.equal(await store.run(ship()), false);
  store.setUser('B'); assert.equal(store.snapshot().result, null);
  store.setUser('A'); assert.equal(store.snapshot().phase, 'confirmed');
  assert.equal(store.acknowledge(), true); assert.equal(store.snapshot().result, null);
});

test('incomplete legacy chronology is flagged without sorting tied events by unrelated IDs', () => {
  const { hasHistoryGap } = moduleFor(async () => {});
  const chain = [
    { id: 'z', fromStatus: null, toStatus: 'PENDING_PAYMENT', createdAt: '2026-10-23T12:00:00Z' },
    { id: 'a', fromStatus: 'PENDING_PAYMENT', toStatus: 'PAID', createdAt: '2026-10-23T12:00:00Z' },
    { id: 'y', fromStatus: 'PAID', toStatus: 'CONFIRMED', createdAt: '2026-10-23T12:00:00Z' },
  ];
  assert.equal(hasHistoryGap(chain), false); assert.deepEqual(chain.map(item => item.id), ['z', 'a', 'y']);
  assert.equal(hasHistoryGap([chain[0], chain[2]]), true);
  assert.equal(hasHistoryGap(chain.slice(1)), true); assert.equal(hasHistoryGap([]), false);
});
