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
function load(path, dependencies = {}, expose = []) {
  const exports = {};
  const source = readFileSync(new URL(path, import.meta.url), 'utf8');
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  runInNewContext(compiled + expose.map(name => `\nexports.${name} = ${name};`).join(''), { exports, Blob, URLSearchParams, crypto: { randomUUID }, require(name) { if (name === "../status-page-query") return load("../src/status-page-query.ts", { "react-router-dom": { useSearchParams: () => [new URLSearchParams(), () => {}] } }); assert.ok(name in dependencies, `Unexpected dependency ${name}`); return dependencies[name]; }, localStorage: { setItem() { assert.fail('Return intents must remain private in memory'); } }, sessionStorage: { setItem() { assert.fail('Return intents must remain private in memory'); } } });
  return exports;
}
const stateFor = apiRequest => load('../src/resolution/state.ts', { '../auth': { ApiError, apiRequest } });
const returnsState = load('../src/returns/state.ts');
const stamp = '2026-10-24T12:00:00.000Z';
const uploadId = '11111111-1111-4111-8111-111111111111';
const upload = { uploadId, previewPath: `/disputes/dispute-A/uploads/${uploadId}`, contentType: 'image/webp', byteSize: 10, width: 2, height: 2 };
const receipt = { action: 'REFUND', returnId: 'return-A', storeOrderId: 'order-A', status: 'REFUNDED', version: 5, refundAmountMinor: '9007199254740993' };
function dispute(extra = {}) {
  return { id: 'dispute-A', publicNumber: '12', storeOrderId: 'order-A', orderPublicNumber: '123-1', status: 'RESOLVED', version: 7, decision: 'BUYER', returnRequired: true, reason: 'DAMAGED', openedAt: stamp, resolvedAt: stamp, description: 'Пошкоджено', decisionReason: 'Потрібне повернення', returnWorkflowAvailable: true, requiredReturnPending: true, requiredReturnOutcome: 'PENDING', activeEvidencePhase: 'RETURN_RECEIPT', returnRequest: null, canAddEvidence: true, availableAdminActions: [], evidence: [{ id: 'proof-A', authorContext: 'BUYER', phase: 'DISPUTE', description: 'Первинний доказ', imagePath: null, imageUnavailable: false, createdAt: stamp }], evidencePhases: [{ phase: 'DISPUTE', ownEntries: 100, ownImages: 30, ownEntryLimit: 100, ownImageLimit: 30, totalEntries: 100, totalImages: 30, totalEntryLimit: 200, totalImageLimit: 60 }, { phase: 'RETURN_RECEIPT', ownEntries: 0, ownImages: 0, ownEntryLimit: 30, ownImageLimit: 10, totalEntries: 0, totalImages: 0, totalEntryLimit: 60, totalImageLimit: 20 }], order: { status: 'DISPUTED', allocationStatus: 'DISPUTED', version: 6, itemsSubtotalMinor: '9007199254740993', currency: 'UAH', shipment: null }, ...extra };
}
function detail(extra = {}) {
  return { id: 'return-A', publicNumber: '99', storeOrderId: 'order-A', orderPublicNumber: '123-1', status: 'RETURN_SHIPPED', version: 3, reason: 'DAMAGED', requestedAt: stamp, disputeId: 'dispute-A', mode: 'DISPUTE_REQUIRED', comment: 'Пошкоджено', decisionReason: null, approvedAt: stamp, rejectedAt: null, returnShippedAt: stamp, returnReceivedAt: null, refundedAt: null, restockedAt: null, returnCarrier: 'Пошта', returnTrackingNumber: 'reverse-42', restockDecision: 'PENDING', receiptAdjudication: null, order: { status: 'DISPUTED', allocationStatus: 'DISPUTED', version: 6, currency: 'UAH', itemsSubtotalMinor: '9007199254740993', shipment: { carrier: 'Пошта', trackingNumber: 'outbound-17' }, items: [] }, dispute: dispute(), history: [], availableActions: ['RECEIVE_AND_REFUND', 'DENY_RECEIPT_AND_RELEASE'], availableRestockDecisions: ['DO_NOT_RESTOCK'], actionBlockReason: null, ...extra };
}
const childrenOnly = ({ children }) => React.createElement('div', null, children);
const link = ({ to, children, ...props }) => React.createElement('a', { ...props, href: to }, children);
const idle = { phase: 'idle', denied: false, command: null, staged: {} };
const baseAuth = { ApiError, errorMessage: String, apiBlob: async () => null, useAuth: () => ({ status: 'authenticated', user: { id: 'A', status: 'ACTIVE', role: 'ADMIN' } }) };
function commonFor(stateModule, state = idle) {
  return load('../src/resolution/common.tsx', { react: React, 'react/jsx-runtime': jsxRuntime, 'react-router-dom': { Link: link }, '../auth': baseAuth, '../components': { Notice: childrenOnly, Loading: childrenOnly }, './hooks': { useResolution: () => state, resolutionStore: {} }, './state': stateModule });
}
function panelsFor(calls, react = React, fulfillmentStore = null, fulfillmentModule = null) {
  const stateModule = stateFor(async () => receipt); const common = commonFor(stateModule);
  return load('../src/returns/panels.tsx', { react, 'react/jsx-runtime': jsxRuntime, '../auth': baseAuth, '../components': { Field: () => null, Notice: childrenOnly, Loading: childrenOnly }, '../checkout/hooks': { usePrivateRead: () => ({ data: dispute(), status: 'ready', refresh: async () => {} }) }, '../fulfillment/hooks': { useFulfillment: () => fulfillmentStore?.snapshot() ?? idle }, '../fulfillment/state': fulfillmentModule ?? { fulfillmentLocked: () => false }, '../products/money': load('../src/products/money.ts'), '../resolution/common': common, '../resolution/hooks': { useResolution: () => idle, resolutionStore: { run: command => { calls.push(command); return Promise.resolve(true); } } }, '../resolution/state': stateModule, './state': returnsState });
}
function fulfillmentUiFor(store, stateModule) {
  const resolution = stateFor(async () => receipt);
  return load('../src/fulfillment/index.tsx', { '../chat': { ChatStartButton: ({ children }) => React.createElement('button', { type: 'button' }, children ?? 'Написати повідомлення') }, react: React, 'react/jsx-runtime': jsxRuntime, 'react-router-dom': { Link: link, useParams: () => ({ orderId: 'order-other' }) }, '../auth': baseAuth, '../components': { Notice: childrenOnly, Loading: childrenOnly, Field: () => null }, '../checkout/hooks': { usePrivateRead: () => ({ data: null, status: 'ready', refresh: async () => {} }) }, '../products/money': load('../src/products/money.ts'), './hooks': { fulfillmentStore: store, useFulfillment: store.snapshot, useFulfillmentReconcile: store.snapshot }, './state': stateModule, '../resolution/panels': { OrderResolutionPanel: () => null }, '../resolution/common': commonFor(resolution), '../resolution/hooks': { useResolution: () => idle, useResolutionReconcile: () => idle }, '../resolution/state': resolution, '../checkout/checkout.css': {}, './progress': { OrderProgress: () => null }, './fulfillment.css': {} });
}
function pagesFor({ fulfillmentStore, fulfillmentModule, returnDetail = detail() } = {}) {
  const stateModule = stateFor(async () => receipt);
  fulfillmentModule ??= load('../src/fulfillment/state.ts', { '../auth': { ApiError, apiRequest: async () => ({}) } });
  fulfillmentStore ??= fulfillmentModule.createFulfillmentStore();
  const fulfillment = fulfillmentUiFor(fulfillmentStore, fulfillmentModule);
  return load('../src/returns/pages.tsx', { react: React, 'react/jsx-runtime': jsxRuntime, 'react-router-dom': { Link: link, useParams: () => ({ returnId: 'return-A' }) }, '../auth': baseAuth, '../components': { Notice: childrenOnly, Loading: childrenOnly }, '../checkout/hooks': { usePrivateRead: path => ({ data: path.includes('?') ? { items: [returnDetail], page: 1, pageSize: 20, total: 1 } : returnDetail, status: 'ready', refresh: async () => {} }) }, '../fulfillment': fulfillment, '../fulfillment/hooks': { useFulfillment: fulfillmentStore.snapshot }, '../products/money': load('../src/products/money.ts'), '../resolution/common': commonFor(stateModule), '../resolution/hooks': { useResolution: () => idle, useResolutionReconcile: () => idle }, '../resolution/state': stateModule, './panels': panelsFor([], React, fulfillmentStore, fulfillmentModule), './state': returnsState });
}
function resolutionPagesFor(current, calls = [], react = React) {
  const stateModule = stateFor(async () => receipt); const common = commonFor(stateModule);
  return load('../src/resolution/pages.tsx', { react, 'react/jsx-runtime': jsxRuntime, 'react-router-dom': { Link: link, useParams: () => ({ disputeId: current.id }) }, '../auth': baseAuth, '../components': { Notice: childrenOnly, Loading: childrenOnly, Field: ({ label, hint, error, ...props }) => React.createElement('input', props) }, '../checkout/hooks': { usePrivateRead: () => ({ data: current, status: 'ready', revision: 1, refresh: async () => {} }) }, '../fulfillment': { FulfillmentHistory: () => null }, '../products/money': load('../src/products/money.ts'), './common': common, './hooks': { useResolution: () => idle, useResolutionReconcile: () => idle, resolutionStore: { run: command => { calls.push(command); return Promise.resolve(true); } } }, './panels': { OrderResolutionPanel: () => null }, './state': stateModule }, ['ResolveDialog', 'EvidenceForm']);
}
function hookHarness() {
  const cells = []; let cursor = 0;
  return { react: { ...React, useState(initial) { const index = cursor++; if (!(index in cells)) cells[index] = typeof initial === 'function' ? initial() : initial; return [cells[index], value => { cells[index] = typeof value === 'function' ? value(cells[index]) : value; }]; } }, render(component, props) { cursor = 0; return component(props); } };
}
function find(element, predicate) {
  if (!element || typeof element !== 'object') return null;
  if (predicate(element)) return element;
  for (const child of React.Children.toArray(element.props?.children)) { const found = find(child, predicate); if (found) return found; }
  return null;
}
const byId = (tree, id) => { const node = find(tree, item => item.props?.id === id); assert.ok(node, id); return node; };
const submit = tree => { const form = find(tree, item => item.type === 'form'); assert.ok(form); form.props.onSubmit({ preventDefault() {} }); };

test('ordinary and administrative return commands use scoped endpoints with exact shared bodies', async () => {
  const calls = []; const module = stateFor(async (...args) => { calls.push(args); return receipt; }); const store = module.createResolutionStore(); store.setActor('A', true, true);
  const commands = [
    [{ action: 'REQUEST_RETURN', context: 'BUYER', targetId: 'order-A', body: { expectedVersion: 4, reason: 'DAMAGED', comment: 'Пошкодження' } }, '/orders/order-A/returns', 'order'],
    [{ action: 'APPROVE_RETURN', context: 'SELLER', targetId: 'return-A', body: { expectedVersion: 0, decisionReason: 'Погоджено' } }, '/seller/returns/return-A/approve', 'return'],
    [{ action: 'REJECT_RETURN', context: 'SELLER', targetId: 'return-A', body: { expectedVersion: 0, decisionReason: 'Відхилено' } }, '/seller/returns/return-A/reject', 'return'],
    [{ action: 'CANCEL_RETURN', context: 'BUYER', targetId: 'return-A', body: { expectedVersion: 1, reason: 'Вирішено' } }, '/returns/return-A/cancel', 'return'],
    [{ action: 'SHIP_RETURN', context: 'BUYER', targetId: 'return-A', body: { expectedVersion: 1, returnCarrier: 'Пошта', returnTrackingNumber: 'back-1' } }, '/returns/return-A/ship', 'return'],
    [{ action: 'RECEIVE_RETURN', context: 'SELLER', targetId: 'return-A', body: { expectedVersion: 2, restockDecision: 'RESTOCK', reason: 'Отримано' } }, '/seller/returns/return-A/receive-and-refund', 'return'],
    [{ action: 'RECEIVE_RETURN', context: 'ADMIN', targetId: 'return-A', body: { expectedVersion: 3, expectedDisputeVersion: 7, restockDecision: 'DO_NOT_RESTOCK', reason: 'Докази отримання', evidenceIds: ['proof-A'], evidenceReviewed: true } }, '/admin/returns/return-A/receive-and-refund', 'return'],
    [{ action: 'DENY_RETURN_RECEIPT', context: 'ADMIN', targetId: 'return-A', body: { expectedVersion: 3, expectedDisputeVersion: 7, finding: 'RECEIPT_NOT_PROVEN', reason: 'Отримання не встановлено', evidenceIds: [], evidenceReviewed: true } }, '/admin/returns/return-A/deny-receipt-and-release', 'return'],
  ];
  for (const [command, path, resource] of commands) { assert.equal(await store.run(command), true); const [sentPath, method, body, headers] = calls.at(-1); assert.equal(sentPath, path); assert.equal(method, 'POST'); assert.deepEqual(plain(body), command.body); assert.ok(headers['Idempotency-Key']); assert.equal(module.commandResource(command), resource); if (resource === 'return') assert.match(module.commandHref(command), /\/returns\/return-A$/); store.acknowledge(); }
  assert.equal(new Set(calls.map(call => call[3]['Idempotency-Key'])).size, commands.length);
});

test('lost return response retains exact evidence selection, versions and key across account and role changes', async () => {
  const calls = []; const module = stateFor(async (...args) => { calls.push(args); if (calls.length === 1) throw new ApiError(0, 'NETWORK_ERROR'); return receipt; }); const store = module.createResolutionStore(); store.setActor('A', true, true);
  const command = { action: 'RECEIVE_RETURN', context: 'ADMIN', targetId: 'return-A', body: { expectedVersion: 3, expectedDisputeVersion: 7, restockDecision: 'DO_NOT_RESTOCK', reason: 'Отримання доведено', evidenceIds: ['proof-A'], evidenceReviewed: true } };
  await store.run(command); command.body.evidenceIds.push('foreign-proof'); command.body.expectedDisputeVersion = 99;
  assert.equal(store.snapshot().phase, 'uncertain'); assert.equal(store.acknowledge(), false);
  store.setActor('B', true, true); assert.equal(store.snapshot().command, null); assert.equal(await store.retry(), false);
  store.setActor('A', true, false); assert.equal(await store.retry(), false); store.setActor('A', true, true); assert.equal(await store.retry(), true);
  assert.deepEqual(plain(calls[1]), plain(calls[0])); assert.deepEqual(plain(calls[1][2].evidenceIds), ['proof-A']); assert.equal(calls[1][2].expectedDisputeVersion, 7);
});

test('new required-return payload is deeply retained while a lost response is resolved', async () => {
  const calls = []; const module = stateFor(async (...args) => { calls.push(args); if (calls.length === 1) throw new ApiError(0, 'NETWORK_ERROR'); return {}; }); const store = module.createResolutionStore(); store.setActor('A', true, true);
  const command = { action: 'RESOLVE', context: 'ADMIN', targetId: 'dispute-A', body: { expectedVersion: 5, decision: 'BUYER', returnRequired: true, decisionReason: 'Повернення потрібне', expectedReturnVersion: null, returnRequest: { reason: 'OTHER', comment: 'Конкретні обставини' } } };
  await store.run(command); command.body.returnRequest.reason = 'WRONG_ITEM'; command.body.returnRequest.comment = 'Changed'; await store.retry();
  assert.deepEqual(plain(calls[1]), plain(calls[0])); assert.equal(calls[1][2].returnRequest.reason, 'OTHER');
});

test('late return response cannot leak into another account or bypass same-key replay', async () => {
  let resolve; const wait = new Promise(yes => { resolve = yes; }); let count = 0; const calls = [];
  const module = stateFor(async (...args) => { calls.push(args); return ++count === 1 ? wait : receipt; }); const store = module.createResolutionStore(); store.setActor('A');
  const pending = store.run({ action: 'SHIP_RETURN', context: 'BUYER', targetId: 'return-A', body: { expectedVersion: 1, returnCarrier: 'Пошта', returnTrackingNumber: 'back-1' } }); store.setActor('B'); resolve(receipt); assert.equal(await pending, false); assert.equal(store.snapshot().result, null);
  store.setActor('A'); assert.equal(store.snapshot().phase, 'uncertain'); await store.retry(); assert.deepEqual(plain(calls[1]), plain(calls[0]));
});

test('new finalized return errors end uncertainty but never invent successful financial effects', async () => {
  for (const code of ['RETURN_ALREADY_EXISTS', 'RETURN_DETAILS_REQUIRED', 'RETURN_DISPATCHED_REQUIRES_ADJUDICATION']) { let count = 0; const module = stateFor(async () => { throw ++count === 1 ? new ApiError(0, 'NETWORK_ERROR') : new ApiError(409, code); }); const store = module.createResolutionStore(); store.setActor('A'); await store.run({ action: 'REQUEST_RETURN', context: 'BUYER', targetId: 'order-A', body: { expectedVersion: 4, reason: 'DAMAGED' } }); await store.retry(); assert.equal(store.snapshot().phase, 'error'); assert.equal(store.snapshot().result, null); assert.equal(store.hasUnresolved(), false); }
});

test('same-key EVIDENCE_NOT_AVAILABLE replay definitively refuses Admin return commands and refreshes current detail', async () => {
  for (const action of ['RECEIVE_RETURN', 'DENY_RETURN_RECEIPT']) {
    const calls = []; const module = stateFor(async (...args) => { calls.push(args); throw calls.length === 1 ? new ApiError(0, 'NETWORK_ERROR') : new ApiError(409, 'EVIDENCE_NOT_AVAILABLE'); });
    const refs = []; let cursor = 0; let effects = []; let refreshed = 0;
    const hooks = load('../src/resolution/hooks.ts', { react: { useEffect: callback => effects.push(callback), useLayoutEffect: callback => effects.push(callback), useRef: value => refs[cursor++] ??= { current: value }, useSyncExternalStore: (_subscribe, snapshot) => snapshot() }, '../auth': baseAuth, './state': module });
    const store = hooks.resolutionStore; store.setActor('A', true, true);
    const body = { expectedVersion: 3, expectedDisputeVersion: 7, reason: 'Переглянуті матеріали', evidenceIds: ['proof-A'], evidenceReviewed: true, ...(action === 'RECEIVE_RETURN' ? { restockDecision: 'DO_NOT_RESTOCK' } : { finding: 'RECEIPT_NOT_PROVEN' }) };
    await store.run({ action, context: 'ADMIN', targetId: 'return-A', body }); assert.equal(store.snapshot().phase, 'uncertain'); assert.equal(store.acknowledge(), false);
    await store.retry(); assert.deepEqual(plain(calls[1]), plain(calls[0])); assert.equal(store.snapshot().phase, 'error'); assert.equal(store.snapshot().error.code, 'EVIDENCE_NOT_AVAILABLE'); assert.equal(store.snapshot().result, null); assert.equal(store.hasUnresolved(), false); assert.equal(module.resolutionLocked(store.snapshot()), false);
    const resource = { revision: 4, status: 'ready', refresh: async fresh => { assert.equal(fresh, true); refreshed++; } };
    const render = () => { cursor = 0; effects = []; hooks.useResolutionReconcile('return', 'return-A', 'ADMIN', resource); effects.forEach(callback => callback()); };
    render(); assert.equal(refreshed, 1); render(); assert.equal(refreshed, 1, 'the same refusal refreshes detail only once'); assert.equal(await store.retry(), false); assert.equal(calls.length, 2);
  }
});

test('return list and detail expose fulfillment recovery after navigation during a pending shipment or receipt', async () => {
  for (const action of ['SHIP', 'CONFIRM_RECEIPT']) {
    let rejectFirst; const pendingResponse = new Promise((_resolve, reject) => { rejectFirst = reject; }); const calls = [];
    const fulfillmentModule = load('../src/fulfillment/state.ts', { '../auth': { ApiError, apiRequest: async (...args) => { calls.push(args); return calls.length === 1 ? pendingResponse : { orderId: 'order-other', status: 'COMPLETED', version: 5 }; } } });
    const fulfillmentStore = fulfillmentModule.createFulfillmentStore(); fulfillmentStore.setUser('A');
    const body = action === 'SHIP' ? { expectedVersion: 4, carrier: 'Пошта', trackingNumber: 'outbound-other' } : { expectedVersion: 4, acknowledged: true };
    const original = fulfillmentStore.run({ action, orderId: 'order-other', body });
    const context = action === 'SHIP' ? 'SELLER' : 'BUYER'; const returnDetail = detail({ status: context === 'BUYER' ? 'APPROVED' : 'RETURN_SHIPPED', mode: 'ORDINARY', dispute: null, disputeId: null, availableActions: context === 'BUYER' ? ['SHIP'] : ['RECEIVE_AND_REFUND'], availableRestockDecisions: ['RESTOCK', 'DO_NOT_RESTOCK'] });
    const ui = pagesFor({ fulfillmentStore, fulfillmentModule, returnDetail });
    let html = renderToStaticMarkup(React.createElement(ui.ReturnDetailPage, { context }));
    assert.match(html, /Дочекайтеся відповіді перед наступною дією/); assert.match(html, /<button[^>]*disabled=""[^>]*>(Я відправив товари магазину|Підтвердити отримання та повернути суму)/);
    rejectFirst(new ApiError(0, 'NETWORK_ERROR')); await original; assert.equal(fulfillmentStore.snapshot().phase, 'uncertain');
    const expectedHref = `${context === 'SELLER' ? '/seller' : ''}/orders/order-other`;
    for (const Page of [ui.ReturnListPage, ui.ReturnDetailPage]) { html = renderToStaticMarkup(React.createElement(Page, { context })); assert.match(html, /Уточнити результат початкової дії/); assert.ok(html.includes(`href="${expectedHref}"`), 'recovery points to the original fulfillment order'); assert.match(html, /тим самим ключем та даними/); }
    const fulfillmentUi = fulfillmentUiFor(fulfillmentStore, fulfillmentModule); let retryPromise; const originalRetry = fulfillmentStore.retry; fulfillmentStore.retry = () => { retryPromise = originalRetry(); return retryPromise; };
    const notice = fulfillmentUi.FulfillmentNotice({ state: fulfillmentStore.snapshot() }); const retryButton = find(notice, node => node.type === 'button'); assert.ok(retryButton); assert.equal(retryButton.props.disabled, false); retryButton.props.onClick(); await retryPromise;
    assert.deepEqual(plain(calls[1]), plain(calls[0]), 'the visible recovery action retries the original payload with its original key'); assert.equal(fulfillmentStore.snapshot().phase, 'confirmed');
    html = renderToStaticMarkup(React.createElement(ui.ReturnDetailPage, { context })); assert.match(html, /Дію підтверджено/); assert.ok(html.includes(`href="${expectedHref}"`)); assert.match(html, /<button[^>]*disabled=""[^>]*>(Я відправив товари магазину|Підтвердити отримання та повернути суму)/, 'return actions stay locked until the original order is reconciled');
  }
});

test('resolved required-return evidence remains staged until attached or final closure, with lost-response priority', async () => {
  let attachmentCalls = 0;
  const module = stateFor(async path => { if (path.endsWith('/uploads')) return upload; throw ++attachmentCalls === 1 ? new ApiError(0, 'NETWORK_ERROR') : new ApiError(409, 'STATUS_CONFLICT'); }); const store = module.createResolutionStore(); store.setActor('A');
  await store.run({ action: 'UPLOAD_EVIDENCE', context: 'BUYER', targetId: 'dispute-A', body: new Blob(['photo'], { type: 'image/png' }) }); store.acknowledge();
  const pending = dispute(); assert.equal(module.stagedEvidenceStatus(store.snapshot(), 'BUYER', pending).status, 'STAGED');
  await store.run({ action: 'ADD_EVIDENCE', context: 'BUYER', targetId: 'dispute-A', body: { expectedVersion: pending.version, uploadId } });
  for (const outcome of ['REFUNDED', 'DENIED_RECEIPT']) { const closed = dispute({ requiredReturnPending: false, activeEvidencePhase: null, requiredReturnOutcome: outcome }); assert.equal(module.stagedEvidenceStatus(store.snapshot(), 'BUYER', closed).status, 'UNRESOLVED'); }
  await store.retry(); assert.equal(module.stagedEvidenceStatus(store.snapshot(), 'BUYER', dispute({ requiredReturnPending: false, activeEvidencePhase: null, requiredReturnOutcome: 'DENIED_RECEIPT' })).status, 'NOT_ATTACHED');
  store.setActor('B'); assert.deepEqual(plain(store.snapshot().staged), {}); store.setActor('A'); assert.ok(store.snapshot().staged['BUYER:dispute-A']);
});

test('canonical timeline orders simultaneous receipt before refund by Return version and preserves source array', () => {
  const received = { id: 'zzzz', action: 'RECEIVE', version: 4, actorType: 'STORE', reason: 'Отримано', occurredAt: stamp, restockDecision: 'DO_NOT_RESTOCK', finding: null };
  const refunded = { ...received, id: 'aaaa', action: 'REFUND', version: 5 };
  const history = [refunded, received]; assert.deepEqual(plain(returnsState.orderedReturnEvents(history)).map(item => item.action), ['RECEIVE', 'REFUND']); assert.equal(history[0], refunded);
  const ui = pagesFor(); const html = renderToStaticMarkup(React.createElement(ui.ReturnTimeline, { history })); assert.ok(html.indexOf('Отримано повернення') < html.indexOf('Повернено повну суму'));
});

test('final denial preserves the original conditional BUYER decision and reports actual ADMIN authority', () => {
  const denied = detail({ status: 'REJECTED', mode: 'DISPUTE_CLOSED', receiptAdjudication: { finding: 'RECEIPT_NOT_PROVEN', reason: 'Отримання не доведене після перегляду', authority: 'ADMIN', decidedAt: stamp }, order: { ...detail().order, status: 'COMPLETED', allocationStatus: 'RELEASED' } });
  const ui = pagesFor(); const html = renderToStaticMarkup(React.createElement(ui.ReturnSummary, { detail: denied, context: 'BUYER' }));
  assert.match(html, /Початкове умовне рішення/); assert.match(html, /Рішення на користь покупця/); assert.match(html, /Окреме рішення щодо отримання/); assert.match(html, /кошти в обліку передано магазину/); assert.doesNotMatch(html, /Покупець підтвердив отримання|Суму повернено покупцю/); assert.match(html, /123-1/); assert.match(html, /90 071 992 547 409,93/);
  assert.match(stateFor(async () => {}).completionText('ADMIN'), /рішенням адміністратора/);
});

test('seller receipt dialog requires an explicit whole-order stock choice and sends the reviewed version', () => {
  for (const decision of ['RESTOCK', 'DO_NOT_RESTOCK']) { const calls = []; const hooks = hookHarness(); const ui = panelsFor(calls, hooks.react); const props = { detail: detail({ dispute: null, mode: 'ORDINARY', availableRestockDecisions: ['RESTOCK', 'DO_NOT_RESTOCK'] }), context: 'SELLER', action: 'RECEIVE_AND_REFUND', onClose() {} }; let tree = hooks.render(ui.OrdinaryReturnDialog, props);
    const choices = []; const visit = node => { if (!node || typeof node !== 'object') return; if (node.props?.type === 'radio') choices.push(node); React.Children.forEach(node.props?.children, visit); }; visit(tree); assert.equal(choices.length, 2); assert.ok(choices.every(choice => choice.props.checked === false));
    byId(tree, 'return-action-reason').props.setValue('Усі товари отримано'); tree = hooks.render(ui.OrdinaryReturnDialog, props); submit(tree); assert.equal(calls.length, 0);
    find(tree, node => node.props?.type === 'radio' && node.props.value === decision).props.onChange(); tree = hooks.render(ui.OrdinaryReturnDialog, props); submit(tree); assert.equal(calls.length, 1); assert.deepEqual(plain(calls[0]), { action: 'RECEIVE_RETURN', context: 'SELLER', targetId: 'return-A', body: { expectedVersion: 3, restockDecision: decision, reason: 'Усі товари отримано' } });
  }
});

test('shipped ordinary escalation sends order and return versions without altering saved dispatch', () => {
  const calls = []; const hooks = hookHarness(); const ui = panelsFor(calls, hooks.react); const original = detail({ dispute: null, mode: 'ORDINARY', availableActions: ['ESCALATE'] }); const before = plain(original); const props = { detail: original, context: 'BUYER', action: 'ESCALATE', onClose() {} }; let tree = hooks.render(ui.OrdinaryReturnDialog, props);
  byId(tree, 'return-dispute-reason').props.onChange({ target: { value: 'OTHER' } }); byId(tree, 'return-action-reason').props.setValue('Магазин заперечує отримання'); tree = hooks.render(ui.OrdinaryReturnDialog, props); submit(tree);
  assert.deepEqual(plain(calls[0].body), { expectedVersion: 6, expectedReturnVersion: 3, reason: 'OTHER', description: 'Магазин заперечує отримання' }); assert.equal(calls[0].targetId, 'order-A'); assert.deepEqual(plain(original), before);
});

test('admin receipt requires selected attached evidence and explicit current review; never offers RESTOCK', () => {
  const calls = []; const hooks = hookHarness(); const ui = panelsFor(calls, hooks.react); const props = { detail: detail(), dispute: dispute(), action: 'receive', onClose() {} }; let tree = hooks.render(ui.AdminReceiptDialog, props);
  byId(tree, 'admin-return-reason').props.setValue('Отримання підтверджено матеріалами'); tree = hooks.render(ui.AdminReceiptDialog, props); submit(tree); assert.equal(calls.length, 0);
  find(tree, node => typeof node.props?.onSelect === 'function').props.onSelect('proof-A', true); tree = hooks.render(ui.AdminReceiptDialog, props); submit(tree); assert.equal(calls.length, 0);
  find(tree, node => node.props?.type === 'checkbox' && node.props.required).props.onChange({ target: { checked: true } }); tree = hooks.render(ui.AdminReceiptDialog, props); submit(tree); assert.equal(calls.length, 1); assert.equal(calls[0].body.restockDecision, 'DO_NOT_RESTOCK'); assert.equal(calls[0].body.expectedVersion, 3); assert.equal(calls[0].body.expectedDisputeVersion, 7); assert.equal(calls[0].body.evidenceReviewed, true); assert.deepEqual(plain(calls[0].body.evidenceIds), ['proof-A']);
  const html = renderToStaticMarkup(React.createElement(panelsFor([]).AdminReceiptDialog, props)); assert.doesNotMatch(html, /type="radio"|value="RESTOCK"/);
});

test('empty evidence denial needs an explicit finding, reason and acknowledgement and sends an explicit empty array', () => {
  const calls = []; const hooks = hookHarness(); const ui = panelsFor(calls, hooks.react); const props = { detail: detail(), dispute: dispute({ evidence: [] }), action: 'deny', onClose() {} }; let tree = hooks.render(ui.AdminReceiptDialog, props);
  byId(tree, 'admin-return-reason').props.setValue('Немає підтвердження отримання після перевірки'); tree = hooks.render(ui.AdminReceiptDialog, props); submit(tree); assert.equal(calls.length, 0);
  byId(tree, 'return-receipt-finding').props.onChange({ target: { value: 'RECEIPT_NOT_PROVEN' } }); tree = hooks.render(ui.AdminReceiptDialog, props); submit(tree); assert.equal(calls.length, 0);
  find(tree, node => node.props?.type === 'checkbox' && node.props.required).props.onChange({ target: { checked: true } }); tree = hooks.render(ui.AdminReceiptDialog, props); submit(tree);
  assert.equal(calls[0].action, 'DENY_RETURN_RECEIPT'); assert.equal(calls[0].body.finding, 'RECEIPT_NOT_PROVEN'); assert.equal(calls[0].body.evidenceReviewed, true); assert.deepEqual(plain(calls[0].body.evidenceIds), []);
});

test('admin review cannot bind stale versions, foreign/staged proof or an unreviewed evidence change', () => {
  const input = { reason: 'Перевірено', evidenceIds: ['proof-A'], reviewed: true };
  assert.ok(returnsState.reviewedAdminBody(detail(), dispute(), input));
  for (const changed of [dispute({ version: 8 }), dispute({ id: 'foreign' }), dispute({ evidence: [] })]) assert.equal(returnsState.reviewedAdminBody(detail(), changed, input), null);
  assert.equal(returnsState.reviewedAdminBody(detail(), dispute(), { ...input, reviewed: false }), null);
  assert.equal(returnsState.reviewedAdminBody(detail(), dispute(), { ...input, evidenceIds: [uploadId] }), null);
  assert.equal(returnsState.reviewedAdminBody(detail(), dispute(), { ...input, evidenceIds: [] }), null);
  assert.ok(returnsState.reviewedAdminBody(detail(), dispute(), { ...input, finding: 'NOT_RECEIVED', evidenceIds: [] }));
});

test('evidence groups expose separate original and receipt budgets and explicit empty-phase review', () => {
  const common = commonFor(stateFor(async () => {})); const html = renderToStaticMarkup(React.createElement(common.EvidenceGroups, { detail: dispute(), context: 'ADMIN', selectedIds: [], onSelect() {} }));
  assert.match(html, /Початковий розгляд спору/); assert.match(html, /Отримання фізичного повернення/); assert.match(html, /100 \/ 100/); assert.match(html, /0 \/ 30/); assert.match(html, /0 \/ 10/); assert.match(html, /На цьому етапі докази ще не додані/); assert.match(html, /type="checkbox"/);
});

test('terminal denial and refund never render ship, receipt, review or escalation controls', () => {
  const ui = panelsFor([]);
  for (const status of ['REFUNDED', 'REJECTED']) for (const context of ['BUYER', 'SELLER', 'ADMIN']) { const html = renderToStaticMarkup(React.createElement(ui.ReturnActions, { detail: detail({ status, mode: 'DISPUTE_CLOSED', receiptAdjudication: status === 'REJECTED' ? { finding: 'NOT_RECEIVED', reason: 'Не отримано', authority: 'ADMIN', decidedAt: stamp } : null }), context, ready: true, refreshReturn: async () => {} })); assert.match(html, /Повернення завершене/); assert.doesNotMatch(html, /<button|<input|<form/); }
});

test('exhausted original evidence budget does not disable receipt-phase text or image controls', () => {
  const current = dispute(); const ui = resolutionPagesFor(current);
  let html = renderToStaticMarkup(React.createElement(ui.DisputeDetailPage, { context: 'BUYER' }));
  assert.match(html, /до 30 записів і 10 фото/); assert.match(html, /id="evidence-description"/); assert.doesNotMatch(html, /<textarea[^>]*disabled/); assert.doesNotMatch(html, /<input[^>]*id="evidence-file"[^>]*disabled/);
  const imageLimit = dispute({ evidencePhases: current.evidencePhases.map(phase => phase.phase === 'RETURN_RECEIPT' ? { ...phase, ownImages: 10 } : phase) });
  html = renderToStaticMarkup(React.createElement(resolutionPagesFor(imageLimit).DisputeDetailPage, { context: 'BUYER' }));
  assert.match(html, /Текстове пояснення ще можна додати/); assert.doesNotMatch(html, /<textarea[^>]*disabled/); assert.match(html, /<input[^>]*id="evidence-file"[^>]*disabled/);
  for (const outcome of ['REFUNDED', 'DENIED_RECEIPT']) { const closed = dispute({ requiredReturnPending: false, requiredReturnOutcome: outcome, activeEvidencePhase: null, canAddEvidence: false }); html = renderToStaticMarkup(React.createElement(resolutionPagesFor(closed).DisputeDetailPage, { context: 'BUYER' })); assert.doesNotMatch(html, /id="evidence-description"|id="evidence-file"/); }
});

test('requiring a new return uses a deliberately chosen ReturnReason and null identity assertion', () => {
  const calls = []; const hooks = hookHarness(); const current = dispute({ status: 'OPEN', decision: null, returnRequired: false, requiredReturnPending: false, availableAdminActions: ['RESOLVE_BUYER_RETURN_REQUIRED'], reason: 'NOT_RECEIVED' }); const ui = resolutionPagesFor(current, calls, hooks.react); const props = { detail: current, onClose() {} }; let tree = hooks.render(ui.ResolveDialog, props);
  byId(tree, 'resolution-decision').props.onChange({ target: { value: 'BUYER' } }); tree = hooks.render(ui.ResolveDialog, props); byId(tree, 'resolution-return').props.onChange({ target: { value: 'YES' } }); tree = hooks.render(ui.ResolveDialog, props); byId(tree, 'decision-reason').props.setValue('За матеріалами потрібне повернення'); tree = hooks.render(ui.ResolveDialog, props); submit(tree); assert.equal(calls.length, 0);
  assert.equal(byId(tree, 'required-return-reason').props.value, ''); byId(tree, 'required-return-reason').props.onChange({ target: { value: 'OTHER' } }); tree = hooks.render(ui.ResolveDialog, props); submit(tree); assert.equal(calls.length, 0);
  byId(tree, 'required-return-comment').props.setValue('Повернення відповідно до перевірених обставин'); tree = hooks.render(ui.ResolveDialog, props); submit(tree);
  assert.equal(calls[0].body.returnRequired, true); assert.equal(calls[0].body.expectedReturnVersion, null); assert.deepEqual(plain(calls[0].body.returnRequest), { reason: 'OTHER', comment: 'Повернення відповідно до перевірених обставин' }); assert.equal(calls[0].body.expectedVersion, 7);
});

test('requiring an existing return reuses its reviewed version without replacing original reason or dispatch', () => {
  const calls = []; const hooks = hookHarness(); const current = dispute({ status: 'OPEN', decision: null, returnRequired: false, availableAdminActions: ['RESOLVE_BUYER_RETURN_REQUIRED'], returnRequest: { id: 'return-A', publicNumber: '99', reason: 'DAMAGED', version: 3, status: 'RETURN_SHIPPED' } }); const ui = resolutionPagesFor(current, calls, hooks.react); const props = { detail: current, onClose() {} }; let tree = hooks.render(ui.ResolveDialog, props);
  byId(tree, 'resolution-decision').props.onChange({ target: { value: 'BUYER' } }); tree = hooks.render(ui.ResolveDialog, props); byId(tree, 'resolution-return').props.onChange({ target: { value: 'YES' } }); tree = hooks.render(ui.ResolveDialog, props); byId(tree, 'decision-reason').props.setValue('Підтверджено обов’язок повернення'); tree = hooks.render(ui.ResolveDialog, props); submit(tree);
  assert.deepEqual(plain(calls[0].body), { expectedVersion: 7, decision: 'BUYER', returnRequired: true, decisionReason: 'Підтверджено обов’язок повернення', expectedReturnVersion: 3 }); assert.equal(current.returnRequest.reason, 'DAMAGED'); assert.equal(current.returnRequest.status, 'RETURN_SHIPPED');
});



test('return detail renders a generated variant label once and preserves a distinct saved variant name', () => {
  const options = [{ optionName: 'Колір', valueName: 'Зелений' }, { optionName: 'Розмір', valueName: 'M' }];
  const item = { productId: 'product-A', variantId: 'variant-A', productName: 'Сорочка', variantName: 'Колір: Зелений · Розмір: M', selectedOptions: options, quantity: 1, unitPriceMinor: '10000', regularUnitPriceMinor: '10000', lineTotalMinor: '10000' };
  const render = variantName => {
    const current = detail(); current.order.items = [{ ...item, variantName }];
    return renderToStaticMarkup(React.createElement(pagesFor({ returnDetail: current }).ReturnDetailPage));
  };
  assert.equal((render(item.variantName).match(/Колір: Зелений/g) ?? []).length, 1);
  const named = render('Комплект «Весна»'); assert.ok(named.includes('Комплект «Весна»')); assert.equal((named.match(/Колір: Зелений/g) ?? []).length, 1);
  options[0].valueName = 'Довгий зелений опис '.repeat(22).trim();
  const fullOptions = options.map(option => `${option.optionName}: ${option.valueName}`).join(' · '); assert.ok(fullOptions.length > 255);
  const longLabel = render(fullOptions.slice(0, 255));
  assert.ok(longLabel.includes(fullOptions), 'the complete saved options remain readable');
  assert.equal(longLabel.split(fullOptions.slice(0, 100)).length - 1, 1, 'a truncated generated name does not repeat its option prefix');
});
