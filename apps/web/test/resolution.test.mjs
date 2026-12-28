import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { test } from 'node:test';
import React from 'react';
import * as jsxRuntime from 'react/jsx-runtime';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';

class ApiError extends Error {
  constructor(status, code) { super(code); Object.assign(this, { status, code }); }
}
const plain = value => JSON.parse(JSON.stringify(value));
const deferred = () => { let resolve; const promise = new Promise(yes => { resolve = yes; }); return { promise, resolve }; };
function load(path, dependencies) {
  const exports = {};
  const source = readFileSync(new URL(path, import.meta.url), 'utf8');
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  runInNewContext(compiled, { exports, Blob, URLSearchParams, crypto: { randomUUID },
    require(name) { if (name === "../status-page-query") return load("../src/status-page-query.ts", { "react-router-dom": { useSearchParams: () => [new URLSearchParams(), () => {}] } }); assert.ok(name in dependencies, `Unexpected dependency ${name}`); return dependencies[name]; },
    localStorage: { setItem() { assert.fail('Private resolution commands must stay in memory'); } },
    sessionStorage: { setItem() { assert.fail('Private resolution commands must stay in memory'); } },
  });
  return exports;
}
const moduleFor = apiRequest => load('../src/resolution/state.ts', { '../auth': { ApiError, apiRequest } });
const cancel = (context = 'BUYER') => ({ action: 'CANCEL_ORDER', context, targetId: 'order-A', body: { expectedVersion: 3, reason: context === 'ADMIN' ? 'ADMIN_DECISION' : context === 'SELLER' ? 'SELLER_OUT_OF_STOCK' : 'BUYER_CHANGED_MIND', comment: 'Пояснення' } });
const receipt = () => ({ action: 'CANCEL', storeOrderId: 'order-A', status: 'CANCELLED', version: 4, refundAmountMinor: '9007199254740993' });
const upload = () => ({ uploadId: '11111111-1111-4111-8111-111111111111', previewPath: '/disputes/dispute-A/uploads/11111111-1111-4111-8111-111111111111', contentType: 'image/webp', byteSize: 10, width: 2, height: 2 });

test('whole-checkout cancellation and paid role actions send direct shared wire bodies to distinct endpoints', async () => {
  const calls = [];
  const { createResolutionStore } = moduleFor(async (...args) => { calls.push(args); return receipt(); });
  const store = createResolutionStore(); store.setActor('A', true, true);
  const commands = [
    [{ action: 'CANCEL_CHECKOUT', context: 'BUYER', targetId: 'checkout-A', body: { expectedVersion: 0 } }, '/checkouts/checkout-A/cancel'],
    [cancel(), '/orders/order-A/cancel'], [cancel('SELLER'), '/seller/orders/order-A/cancel'], [cancel('ADMIN'), '/admin/orders/order-A/cancel'],
    [{ action: 'OPEN_DISPUTE', context: 'BUYER', targetId: 'order-A', body: { expectedVersion: 4, reason: 'NOT_RECEIVED', description: 'Не отримано' } }, '/orders/order-A/disputes'],
    [{ action: 'TAKE', context: 'ADMIN', targetId: 'dispute-A', body: { expectedVersion: 0, reason: 'Перевіряю докази' } }, '/admin/disputes/dispute-A/take'],
    [{ action: 'RESOLVE', context: 'ADMIN', targetId: 'dispute-A', body: { expectedVersion: 1, decision: 'BUYER', returnRequired: false, decisionReason: 'Товар не надійшов' } }, '/admin/disputes/dispute-A/resolve'],
  ];
  for (const [command, path] of commands) {
    assert.equal(await store.run(command), true);
    const [sentPath, method, body, headers] = calls.at(-1);
    assert.equal(sentPath, path); assert.equal(method, 'POST'); assert.deepEqual(plain(body), command.body);
    assert.ok(headers['Idempotency-Key']); assert.equal(store.snapshot().result.refundAmountMinor, '9007199254740993');
    assert.equal(store.acknowledge(), true);
  }
  assert.equal(new Set(calls.map(call => call[3]['Idempotency-Key'])).size, commands.length);
});

test('blocked participants retain paid actions while unpaid cancellation and admin actions remain unavailable', async () => {
  let calls = 0; const { createResolutionStore } = moduleFor(async () => { calls++; return receipt(); });
  const store = createResolutionStore(); store.setActor('A', false, true);
  assert.equal(await store.run({ action: 'CANCEL_CHECKOUT', context: 'BUYER', targetId: 'checkout-A', body: { expectedVersion: 0 } }), false);
  assert.equal(await store.run(cancel('ADMIN')), false);
  assert.equal(await store.run(cancel()), true); store.acknowledge();
  assert.equal(await store.run(cancel('SELLER')), true); store.acknowledge();
  store.setActor('A', true, false); assert.equal(await store.run(cancel('ADMIN')), false);
  assert.equal(calls, 2);
});

test('an unknown cancellation retains its exact key and immutable payload only for the originating account', async () => {
  const calls = [];
  const { createResolutionStore } = moduleFor(async (...args) => { calls.push(args); if (calls.length === 1) throw new ApiError(0, 'NETWORK_ERROR'); return receipt(); });
  const store = createResolutionStore(); store.setActor('A'); const command = cancel(); await store.run(command);
  command.body.reason = 'OTHER'; command.body.comment = 'Changed after send';
  assert.equal(store.snapshot().phase, 'uncertain'); assert.equal(store.acknowledge(), false);
  store.setActor(null); store.setActor('B'); assert.equal(store.snapshot().command, null); assert.equal(await store.retry(), false);
  store.setActor('A'); assert.equal(await store.run(cancel()), false); assert.equal(await store.retry(), true);
  assert.deepEqual(plain(calls[1]), plain(calls[0])); assert.equal(calls[1][2].reason, 'BUYER_CHANGED_MIND');
  assert.equal(store.snapshot().phase, 'confirmed'); assert.equal(await store.run(cancel()), false);
  store.acknowledge(); assert.equal(store.snapshot().phase, 'idle');
});

test('A to B to A ignores a late response and requires replay of the original unresolved action', async () => {
  const first = deferred(); const calls = [];
  const { createResolutionStore } = moduleFor(async (...args) => { calls.push(args); return calls.length === 1 ? first.promise : receipt(); });
  const store = createResolutionStore(); store.setActor('A'); const pending = store.run(cancel());
  store.setActor('B'); assert.equal(store.snapshot().result, null); store.setActor('A');
  assert.equal(store.snapshot().phase, 'uncertain'); first.resolve(receipt()); assert.equal(await pending, false);
  assert.equal(store.snapshot().result, null); assert.equal(await store.retry(), true);
  assert.deepEqual(plain(calls[1]), plain(calls[0]));
});

test('authentication and nonfinal errors never discard a previously ambiguous result or create a new key', async () => {
  const failures = [[0, 'NETWORK_ERROR'], [401, 'SESSION_EXPIRED'], [400, 'VALIDATION_ERROR'], [409, 'IDEMPOTENCY_KEY_EXPIRED'], [404, 'RESOURCE_NOT_FOUND']];
  const calls = [];
  const { createResolutionStore } = moduleFor(async (...args) => { calls.push(args); const failure = failures.shift(); throw new ApiError(...failure); });
  const store = createResolutionStore(); store.setActor('A'); await store.run(cancel()); await store.retry();
  assert.equal(store.snapshot().denied, true); assert.equal(await store.retry(), false);
  store.setActor(null); store.setActor('A');
  for (let i = 0; i < 3; i++) { await store.retry(); assert.equal(store.snapshot().phase, 'uncertain'); assert.equal(store.acknowledge(), false); }
  assert.equal(new Set(calls.map(call => call[3]['Idempotency-Key'])).size, 1);
});

test('finalized resolution refusals end uncertainty without fabricating a receipt or automatic next action', async () => {
  for (const code of ['RETURN_WORKFLOW_UNAVAILABLE', 'DISPUTE_ALREADY_EXISTS', 'EVIDENCE_LIMIT_REACHED', 'EVIDENCE_ALREADY_ATTACHED', 'UPLOAD_NOT_AVAILABLE']) {
    let calls = 0;
    const { createResolutionStore } = moduleFor(async () => { throw ++calls === 1 ? new ApiError(0, 'NETWORK_ERROR') : new ApiError(409, code); });
    const store = createResolutionStore(); store.setActor('A'); await store.run(cancel()); await store.retry();
    assert.equal(store.snapshot().phase, 'error'); assert.equal(store.snapshot().result, null);
    assert.equal(store.hasUnresolved(), false); assert.equal(await store.retry(), false); assert.equal(calls, 2);
  }
});

test('private upload is staged separately, survives an attachment refusal, and is consumed only by successful attachment', async () => {
  const calls = []; let rejectAttach = true;
  const { createResolutionStore, stagedScope } = moduleFor(async (...args) => {
    calls.push(args);
    if (args[0].endsWith('/uploads')) return upload();
    if (rejectAttach) throw new ApiError(409, 'VERSION_CONFLICT');
    return { disputeId: 'dispute-A', evidenceId: 'evidence-A', version: 5, status: 'OPEN' };
  });
  const store = createResolutionStore(); store.setActor('A');
  const blob = new Blob(['original-image'], { type: 'image/png' });
  await store.run({ action: 'UPLOAD_EVIDENCE', context: 'BUYER', targetId: 'dispute-A', body: blob });
  const scope = stagedScope('BUYER', 'dispute-A');
  assert.equal(calls.length, 1); assert.equal(calls[0][0], '/disputes/dispute-A/uploads');
  assert.equal(await calls[0][2].text(), 'original-image'); assert.equal(calls[0][2].type, 'image/png');
  assert.equal(store.snapshot().staged[scope].uploadId, upload().uploadId);
  assert.equal(store.snapshot().result.evidenceId, undefined, 'staging is not evidence submission');
  store.acknowledge(); store.setActor('B'); assert.deepEqual(plain(store.snapshot().staged), {});
  store.setActor('A');
  const attach = { action: 'ADD_EVIDENCE', context: 'BUYER', targetId: 'dispute-A', body: { expectedVersion: 3, uploadId: upload().uploadId, description: 'Пошкоджене пакування' } };
  await store.run(attach); assert.equal(store.snapshot().staged[scope].uploadId, upload().uploadId);
  rejectAttach = false; await store.run({ ...attach, body: { ...attach.body, expectedVersion: 4 } });
  assert.equal(calls[2][0], '/disputes/dispute-A/evidence'); assert.equal(store.snapshot().result.evidenceId, 'evidence-A');
  assert.equal(store.snapshot().staged[scope], undefined); assert.notEqual(calls[1][3]['Idempotency-Key'], calls[2][3]['Idempotency-Key']);
});

test('unknown image upload replays the same MIME, bytes and key after account restoration', async () => {
  const calls = [];
  const { createResolutionStore } = moduleFor(async (...args) => { calls.push(args); if (calls.length === 1) throw new ApiError(0, 'NETWORK_ERROR'); return upload(); });
  const store = createResolutionStore(); store.setActor('A');
  await store.run({ action: 'UPLOAD_EVIDENCE', context: 'SELLER', targetId: 'dispute-A', body: new Blob(['private-photo-A'], { type: 'image/webp' }) });
  store.setActor('B'); assert.equal(store.snapshot().command, null); store.setActor('A'); await store.retry();
  assert.equal(calls[0][0], '/seller/disputes/dispute-A/uploads');
  assert.equal(calls[1][3]['Idempotency-Key'], calls[0][3]['Idempotency-Key']);
  assert.equal(await calls[1][2].text(), await calls[0][2].text()); assert.equal(calls[1][2].type, 'image/webp');
});

test('resolution winning before attachment retains the staged photo without reporting an attached evidence ID', async () => {
  const stateModule = moduleFor(async path => {
    if (path.endsWith('/uploads')) return upload();
    throw new ApiError(409, 'STATUS_CONFLICT');
  });
  const { createResolutionStore, stagedScope, stagedEvidenceStatus } = stateModule;
  const store = createResolutionStore(); store.setActor('A');
  await store.run({ action: 'UPLOAD_EVIDENCE', context: 'BUYER', targetId: 'dispute-A', body: new Blob(['image'], { type: 'image/png' }) }); store.acknowledge();
  await store.run({ action: 'ADD_EVIDENCE', context: 'BUYER', targetId: 'dispute-A', body: { expectedVersion: 2, uploadId: upload().uploadId } });
  assert.equal(store.snapshot().phase, 'error'); assert.equal(store.snapshot().result, null);
  assert.equal(store.snapshot().staged[stagedScope('BUYER', 'dispute-A')].uploadId, upload().uploadId);
  const detail = resolvedDispute([]);
  assert.equal(stagedEvidenceStatus(store.snapshot(), 'BUYER', detail).status, 'NOT_ATTACHED');
  const html = renderDisputeDetail(stateModule, store, detail);
  assert.match(html, /Фото не додано до доказів: спір уже вирішено/);
  assert.match(html, /залишається приватним для його автора/);
});

test('attachment commit, lost response and later resolution show current evidence without falsely declaring the photo unattached', async () => {
  const calls = []; let evidenceWrites = 0;
  const originalReceipt = { disputeId: 'dispute-A', evidenceId: 'evidence-A', version: 3, status: 'OPEN' };
  const stateModule = moduleFor(async (...args) => {
    if (args[0].endsWith('/uploads')) return upload();
    calls.push(args);
    if (calls.length === 1) { evidenceWrites++; throw new ApiError(0, 'NETWORK_ERROR'); }
    return originalReceipt;
  });
  const store = stateModule.createResolutionStore(); store.setActor('A');
  await store.run({ action: 'UPLOAD_EVIDENCE', context: 'BUYER', targetId: 'dispute-A', body: new Blob(['image'], { type: 'image/png' }) }); store.acknowledge();
  const attachment = store.run({ action: 'ADD_EVIDENCE', context: 'BUYER', targetId: 'dispute-A', body: { expectedVersion: 2, uploadId: upload().uploadId } });
  const detail = resolvedDispute([{ id: 'evidence-A', authorContext: 'BUYER', description: null, imagePath: `/api/v1${upload().previewPath}`, imageUnavailable: false, createdAt: '2026-10-24T10:00:00Z' }]);
  assert.equal(store.snapshot().phase, 'pending');
  assert.equal(stateModule.stagedEvidenceStatus(store.snapshot(), 'BUYER', detail).status, 'UNRESOLVED');
  await attachment;
  const status = stateModule.stagedEvidenceStatus(store.snapshot(), 'BUYER', detail);
  assert.equal(status.attached, true); assert.equal(status.status, 'UNRESOLVED');
  let html = renderDisputeDetail(stateModule, store, detail);
  assert.match(html, /Результат додавання цього фото ще не підтверджено/);
  assert.match(html, /Фото вже є в актуальному списку доказів/);
  assert.doesNotMatch(html, /Фото не додано до доказів|залишається приватним для його автора|бачите лише ви/);
  assert.equal(store.acknowledge(), false, 'a fresh GET does not discard the unresolved command');
  assert.equal(await store.run(cancel()), false);
  assert.equal(await store.retry(), true);
  assert.deepEqual(plain(calls[1]), plain(calls[0])); assert.equal(evidenceWrites, 1);
  assert.equal(store.snapshot().result, originalReceipt); assert.equal(store.snapshot().phase, 'confirmed');
  assert.equal(stateModule.stagedEvidenceStatus(store.snapshot(), 'BUYER', detail), null);
  assert.equal(detail.status, 'RESOLVED'); assert.equal(detail.version, 4, 'the replay receipt does not replace the current resolved detail');
  html = renderDisputeDetail(stateModule, store, detail);
  assert.doesNotMatch(html, /Фото не додано до доказів|залишається приватним для його автора/);
});

test('an uncommitted attachment stays uncertain after a resolved GET until same-key replay establishes refusal', async () => {
  const calls = [];
  const stateModule = moduleFor(async (...args) => {
    if (args[0].endsWith('/uploads')) return upload();
    calls.push(args); throw calls.length === 1 ? new ApiError(0, 'NETWORK_ERROR') : new ApiError(409, 'STATUS_CONFLICT');
  });
  const store = stateModule.createResolutionStore(); store.setActor('A');
  await store.run({ action: 'UPLOAD_EVIDENCE', context: 'BUYER', targetId: 'dispute-A', body: new Blob(['image'], { type: 'image/png' }) }); store.acknowledge();
  await store.run({ action: 'ADD_EVIDENCE', context: 'BUYER', targetId: 'dispute-A', body: { expectedVersion: 2, uploadId: upload().uploadId } });
  const detail = resolvedDispute([]);
  let status = stateModule.stagedEvidenceStatus(store.snapshot(), 'BUYER', detail);
  assert.equal(status.attached, false); assert.equal(status.status, 'UNRESOLVED');
  let html = renderDisputeDetail(stateModule, store, detail);
  assert.match(html, /Результат додавання цього фото ще не підтверджено/);
  assert.doesNotMatch(html, /Фото не додано до доказів|залишається приватним для його автора/);
  await store.retry(); assert.deepEqual(plain(calls[1]), plain(calls[0]));
  assert.equal(store.snapshot().phase, 'error'); assert.equal(store.snapshot().result, null);
  status = stateModule.stagedEvidenceStatus(store.snapshot(), 'BUYER', detail);
  assert.equal(status.status, 'NOT_ATTACHED');
  html = renderDisputeDetail(stateModule, store, detail);
  assert.match(html, /Фото не додано до доказів: спір уже вирішено/);
  assert.match(html, /залишається приватним для його автора/);
  assert.equal(detail.evidence.length, 0);
});

test('staged-photo evidence matching requires the exact scoped upload UUID, including legacy availability', async () => {
  const stateModule = moduleFor(async () => upload()); const store = stateModule.createResolutionStore(); store.setActor('A');
  await store.run({ action: 'UPLOAD_EVIDENCE', context: 'BUYER', targetId: 'dispute-A', body: new Blob(['image'], { type: 'image/png' }) }); store.acknowledge();
  for (const imagePath of [upload().previewPath, `/api/v1${upload().previewPath}`]) {
    const detail = resolvedDispute([{ imagePath, imageUnavailable: false }]);
    assert.equal(stateModule.stagedEvidenceStatus(store.snapshot(), 'BUYER', detail).status, 'ATTACHED');
  }
  for (const item of [
    { imagePath: upload().previewPath, imageUnavailable: true },
    { imagePath: `https://example.invalid${upload().previewPath}`, imageUnavailable: false },
    { imagePath: `${upload().previewPath}?download=1`, imageUnavailable: false },
    { imagePath: upload().previewPath.replace('dispute-A', 'dispute-B'), imageUnavailable: false },
    { imagePath: upload().previewPath.replace(upload().uploadId, '22222222-2222-4222-8222-222222222222'), imageUnavailable: false },
  ]) assert.equal(stateModule.stagedEvidenceStatus(store.snapshot(), 'BUYER', resolvedDispute([item])).attached, false);
});

test('exact admin lookup preserves compound and large public numbers and encodes them as one query value', () => {
  const { exactOrderLookup } = moduleFor(async () => {});
  for (const number of ['123-1', '900719925474099312345-2', 'abc&status=PAID']) {
    const path = exactOrderLookup(number); const params = new URLSearchParams(path.split('?')[1]);
    assert.equal(path.split('?')[0], '/admin/orders'); assert.equal(params.get('publicNumber'), number); assert.equal([...params].length, 1);
  }
  assert.equal(exactOrderLookup(''), null); assert.equal(exactOrderLookup('a'.repeat(65)), null);
});

test('private image paths add the API prefix exactly once and reject wrong scopes and arbitrary destinations', () => {
  const { privateEvidencePath } = moduleFor(async () => {});
  const id = '11111111-1111-4111-8111-111111111111';
  for (const [context, prefix] of [['BUYER', ''], ['SELLER', '/seller'], ['ADMIN', '/admin']]) {
    const relative = `${prefix}/disputes/dispute-A/uploads/${id}`;
    for (const path of [relative, `/api/v1${relative}`]) assert.equal(`/api/v1${privateEvidencePath(path, context, 'dispute-A')}`, `/api/v1${relative}`);
    for (const path of [`https://example.invalid${relative}`, `//example.invalid${relative}`, `${relative}?token=private`, `/api/v1/api/v1${relative}`, relative.replace('dispute-A', 'foreign'), `${relative}/extra`, '/media/' + id]) assert.equal(privateEvidencePath(path, context, 'dispute-A'), null);
  }
  assert.equal(privateEvidencePath(`/seller/disputes/dispute-A/uploads/${id}`, 'BUYER', 'dispute-A'), null);
});

test('confirmed receipt reconciliation refreshes a replacement reader and never merges an old receipt into current detail', async () => {
  const refs = []; let cursor = 0; let effects = []; let readsA = 0; let readsB = 0;
  const stateModule = moduleFor(async () => receipt());
  const auth = { useAuth: () => ({ status: 'authenticated', user: { id: 'A', status: 'ACTIVE', role: 'BUYER' } }) };
  const hooks = load('../src/resolution/hooks.ts', {
    react: { useEffect: callback => effects.push(callback), useLayoutEffect: callback => effects.push(callback), useRef: value => refs[cursor++] ??= { current: value }, useSyncExternalStore: (_subscribe, snapshot) => snapshot() },
    '../auth': auth, './state': stateModule,
  });
  hooks.resolutionStore.setActor('A'); await hooks.resolutionStore.run(cancel());
  const readerA = { revision: 9, status: 'ready', refresh: async fresh => { assert.equal(fresh, true); readsA++; } };
  const readerB = { revision: 0, status: 'ready', refresh: async fresh => { assert.equal(fresh, true); readsB++; } };
  const render = reader => { cursor = 0; effects = []; hooks.useResolutionReconcile('order', 'order-A', 'BUYER', reader); effects.forEach(callback => callback()); };
  render(readerA); assert.equal(readsA, 1); assert.equal(hooks.resolutionStore.snapshot().phase, 'confirmed');
  render(readerB); assert.equal(readsB, 1); assert.equal(hooks.resolutionStore.snapshot().phase, 'confirmed');
  render({ ...readerB, revision: 1 }); assert.equal(hooks.resolutionStore.snapshot().phase, 'idle');
});

function fulfillmentComponents(order, resolution) {
  const stateModule = moduleFor(async () => {});
  const fulfillmentState = load('../src/fulfillment/state.ts', { '../auth': { ApiError, apiRequest: async () => {} } });
  const idle = { phase: 'idle', denied: false, command: null };
  const auth = { ApiError, errorMessage: String, useAuth: () => ({ status: 'authenticated', user: { id: 'seller-A', status: 'ACTIVE', role: 'USER' } }) };
  const childrenOnly = ({ children }) => React.createElement('div', null, children);
  return load('../src/fulfillment/index.tsx', {
    react: React, 'react/jsx-runtime': jsxRuntime,
    '../chat': { ChatStartButton: ({ children }) => React.createElement('button', { type: 'button' }, children ?? 'Написати повідомлення') },
    'react-router-dom': { Link: ({ to, children, ...props }) => React.createElement('a', { ...props, href: to }, children), useParams: () => ({ orderId: 'order-A' }) },
    '../auth': auth, '../components': { Notice: childrenOnly, Loading: childrenOnly, Field: () => null },
    '../checkout/hooks': { usePrivateRead: () => ({ data: order, status: 'ready', revision: 1, refresh: async () => {} }) },
    '../products/money': load('../src/products/money.ts', {}), './state': fulfillmentState,
    './hooks': { useFulfillment: () => idle, useFulfillmentReconcile: () => idle },
    '../resolution/panels': { OrderResolutionPanel: () => null },
    '../resolution/common': { ResolutionNavigation: () => null, ResolutionNotice: () => null },
    '../resolution/hooks': { useResolution: () => resolution ?? idle, useResolutionReconcile: () => resolution ?? idle },
    '../resolution/state': stateModule, '../checkout/checkout.css': {}, './progress': { OrderProgress: () => null }, './fulfillment.css': {},
  });
}
test('shipment, buyer receipt and seller completion render the recorded authority without invented buyer acknowledgement', () => {
  const shipment = { status: 'RECEIVED_CONFIRMED', carrier: 'Перевізник', trackingNumber: 'ABC-1', shippedAt: '2026-10-20T10:00:00Z', receivedConfirmedAt: '2026-10-24T10:00:00Z' };
  for (const authority of ['BUYER', 'ADMIN', 'UNKNOWN', null]) {
    const order = { id: 'order-A', publicNumber: '123-1', status: 'COMPLETED', version: 6, completionAuthority: authority, paidAt: '2026-10-19T10:00:00Z', availableActions: [], items: [], history: [], shipment, allocationStatus: 'RELEASED', allocation: { status: 'RELEASED' }, itemsSubtotalMinor: '9007199254740993', delivery: { requestedCarrier: 'Перевізник' }, financial: { commissionRateBps: 500, platformFeeMinor: '450359962737050', sellerAmountMinor: '8556839292003943' } };
    const ui = fulfillmentComponents(order);
    const shipmentHtml = renderToStaticMarkup(React.createElement(ui.ShipmentPanel, { shipment, requestedCarrier: 'Перевізник', completionAuthority: authority }));
    const buyerHtml = renderToStaticMarkup(React.createElement(ui.BuyerReceiptPanel, { order, ready: true }));
    const sellerHtml = renderToStaticMarkup(React.createElement(ui.SellerOrderDetailPage));
    assert.match(sellerHtml, /123-1/);
    assert.match(sellerHtml, /90 071 992 547 409,93/, 'exact monetary strings are formatted without Number coercion');
    for (const html of [shipmentHtml, buyerHtml, sellerHtml]) {
      if (authority === 'BUYER') assert.match(html, /[Пп]окупц|Покупець/);
      else {
        assert.doesNotMatch(html, /Отримання підтверджене покупцем|Покупець підтвердив отримання/);
        if (authority === 'ADMIN') assert.match(html, /рішенням адміністратора/);
      }
    }
    assert.doesNotMatch(buyerHtml, /<button/, 'a completed order cannot create new buyer receipt consent');
  }
});

test('cancelled, refunded and expired orders explain receipt unavailability without promising future dispatch', () => {
  for (const [status, explanation] of [['CANCELLED', /Замовлення скасовано/], ['REFUNDED', /Суму в обліку за замовленням повернено/], ['EXPIRED', /Строк оплати минув/]]) {
    for (const canConfirmReceipt of [false, true]) {
      const order = { id: 'order-A', status, version: 4, canConfirmReceipt, completionAuthority: null, receiptBlockReason: 'NOT_SHIPPED' };
      const ui = fulfillmentComponents(order);
      const html = renderToStaticMarkup(React.createElement(ui.BuyerReceiptPanel, { order, ready: true }));
      assert.match(html, explanation); assert.match(html, /Підтвердження отримання.*недоступне/);
      assert.doesNotMatch(html, /стане доступним після відправлення/);
      assert.doesNotMatch(html, /<button/, 'a terminal order must not offer new receipt confirmation');
    }
  }
});

test('an unresolved cancellation or dispute disables competing buyer receipt and seller fulfillment controls', () => {
  const order = { id: 'order-A', publicNumber: '123-1', status: 'SHIPPED', version: 4, canConfirmReceipt: true, completionAuthority: null, paidAt: '2026-10-19T10:00:00Z', availableActions: [], items: [], history: [], shipment: null, allocationStatus: 'HELD', allocation: { status: 'HELD' }, itemsSubtotalMinor: '10000', delivery: { requestedCarrier: 'Перевізник' }, financial: { commissionRateBps: 500, platformFeeMinor: '500', sellerAmountMinor: '9500' } };
  let ui = fulfillmentComponents(order);
  const readyBuyer = renderToStaticMarkup(React.createElement(ui.BuyerReceiptPanel, { order, ready: true }));
  assert.match(readyBuyer, /<button/); assert.doesNotMatch(readyBuyer, /disabled=""/);
  for (const phase of ['pending', 'uncertain', 'confirmed']) {
    ui = fulfillmentComponents(order, { phase, denied: false });
    const buyer = renderToStaticMarkup(React.createElement(ui.BuyerReceiptPanel, { order, ready: true }));
    assert.match(buyer, /<button[^>]*disabled=""/);
    const sellerOrder = { ...order, status: 'PAID', availableActions: ['CONFIRM'] };
    ui = fulfillmentComponents(sellerOrder, { phase, denied: false });
    const seller = renderToStaticMarkup(React.createElement(ui.SellerOrderDetailPage));
    assert.match(seller, /<button[^>]*disabled=""[^>]*>Підтвердити замовлення/);
  }
});

function resolvedDispute(evidence) {
  return { id: 'dispute-A', publicNumber: '12', storeOrderId: 'order-A', orderPublicNumber: '123-1', status: 'RESOLVED', version: 4, reason: 'NOT_RECEIVED', openedAt: '2026-10-24T09:00:00Z', decision: 'STORE', returnRequired: false, resolvedAt: '2026-10-24T11:00:00Z', description: 'Пояснення спору', decisionReason: 'Перевірено всі докази', evidence: evidence.map(item => ({ phase: 'DISPUTE', ...item })), order: { status: 'COMPLETED', allocationStatus: 'RELEASED', version: 6, currency: 'UAH', itemsSubtotalMinor: '10000', shipment: null }, canAddEvidence: false, availableAdminActions: [], returnWorkflowAvailable: true, returnRequest: null, requiredReturnPending: false, requiredReturnOutcome: null, activeEvidencePhase: null, evidencePhases: [] };
}
function renderDisputeDetail(stateModule, store, detail) {
  const childrenOnly = ({ children }) => React.createElement('div', null, children);
  const ui = load('../src/resolution/pages.tsx', {
    react: React, 'react/jsx-runtime': jsxRuntime,
    'react-router-dom': { Link: ({ to, children, ...props }) => React.createElement('a', { ...props, href: to }, children), useParams: () => ({ disputeId: detail.id }) },
    '../auth': { useAuth: () => ({ status: 'authenticated', user: { id: 'A', status: 'ACTIVE', role: 'USER' } }) },
    '../components': { Notice: childrenOnly, Loading: childrenOnly, Field: () => null },
    '../checkout/hooks': { usePrivateRead: () => ({ data: detail, status: 'ready', revision: 1, refresh: async () => {} }) },
    '../fulfillment': { FulfillmentHistory: () => null }, '../products/money': load('../src/products/money.ts', {}),
    './common': { date: value => value, disputeReasons: { NOT_RECEIVED: 'Не отримано' }, disputeStatuses: { RESOLVED: 'Вирішено' }, evidencePhaseNames: {}, returnReasons: {}, EvidenceGroups: () => null, Modal: childrenOnly, PrivateEvidenceImage: () => null, ResolutionFailure: () => null, ResolutionPage: childrenOnly, TextArea: () => null },
    './hooks': { resolutionStore: store, useResolution: store.snapshot, useResolutionReconcile: store.snapshot },
    './panels': { OrderResolutionPanel: () => null }, './state': stateModule,
  });
  return renderToStaticMarkup(React.createElement(ui.DisputeDetailPage));
}
