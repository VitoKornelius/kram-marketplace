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
function load(file, modules) {
  modules = { '../reports/button': { ReportButton: () => null }, '../platform-info': { usePlatformInfo: () => ({ marketplaceName: 'Крам' }) }, ...modules };
  const exports = {}; const source = readFileSync(new URL(file, import.meta.url), 'utf8');
  runInNewContext(ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText,
    { exports, URLSearchParams, crypto: { randomUUID }, require(name) { assert.ok(name in modules, `Unexpected dependency ${name}`); return modules[name]; }, localStorage: { setItem() { assert.fail('Review content must stay in memory'); } }, sessionStorage: { setItem() { assert.fail('Review content must stay in memory'); } } });
  return exports;
}
const stateFor = apiRequest => load('../src/reviews/state.ts', { '../auth': { ApiError, apiRequest } });
const command = () => ({ action: 'CREATE_PRODUCT', context: 'BUYER', targetId: 'product-A', body: { verifiedOrderItemId: 'item-A', rating: 4, comment: 'Добра якість' } });
const receipt = () => ({ type: 'PRODUCT_REVIEW', id: 'review-A', version: 0, status: 'PUBLISHED', action: 'CREATE', changed: true, occurredAt: '2026-10-24T10:00:00.000Z' });

test('review and reply mutations use their own methods, direct DTO bodies and exact moderation target types', () => {
  const { reviewRequest } = stateFor(() => assert.fail('No network for route selection'));
  const cases = [
    ['CREATE_PRODUCT', '/products/a%2Fb/reviews', 'POST'], ['CREATE_STORE', '/orders/a%2Fb/store-review', 'POST'],
    ['EDIT_PRODUCT', '/product-reviews/a%2Fb', 'PATCH'], ['EDIT_STORE', '/store-reviews/a%2Fb', 'PATCH'],
    ['DELETE_PRODUCT', '/product-reviews/a%2Fb', 'DELETE'], ['DELETE_STORE', '/store-reviews/a%2Fb', 'DELETE'],
    ['CREATE_REPLY', '/seller/review-replies', 'POST'], ['EDIT_REPLY', '/seller/review-replies/a%2Fb', 'PATCH'],
    ['HIDE_REVIEW', '/admin/reviews/a%2Fb/hide', 'POST'], ['RESTORE_REVIEW', '/admin/reviews/a%2Fb/restore', 'POST'],
    ['HIDE_REPLY', '/admin/review-replies/a%2Fb/hide', 'POST'], ['RESTORE_REPLY', '/admin/review-replies/a%2Fb/restore', 'POST'],
  ];
  for (const [action, path, method] of cases) assert.deepEqual(plain(reviewRequest({ action, targetId: 'a/b' })), { path, method });
});

test('an uncertain review keeps the original immutable payload and key while blocking new intents', async () => {
  const calls = []; let resolve; const pending = new Promise(yes => { resolve = yes; });
  const { createReviewStore } = stateFor(async (...args) => { calls.push(args); if (calls.length === 1) { await pending; throw new ApiError(0, 'NETWORK_ERROR'); } return receipt(); });
  const store = createReviewStore(); store.setActor('buyer'); const original = command(); const run = store.run(original);
  original.body.rating = 1; original.body.comment = 'Changed draft';
  assert.equal(await store.run(command()), false); assert.equal(calls.length, 1); resolve(); await run;
  assert.equal(store.snapshot().phase, 'uncertain'); assert.equal(store.acknowledge(), false);
  assert.equal(await store.run(command()), false); await store.retry();
  assert.deepEqual(plain(calls[1][2]), { verifiedOrderItemId: 'item-A', rating: 4, comment: 'Добра якість' });
  assert.equal(calls[1][3]['Idempotency-Key'], calls[0][3]['Idempotency-Key']); assert.equal(store.snapshot().phase, 'confirmed');
  assert.equal(await store.run(command()), false, 'current resource must be reconciled before another write');
  assert.equal(store.acknowledge(), true); assert.equal(store.snapshot().phase, 'idle');
});

test('switching accounts masks private intent and preserves it only for the originating account', async () => {
  const calls = []; const { createReviewStore } = stateFor(async (...args) => { calls.push(args); if (calls.length === 1) throw new ApiError(0, 'NETWORK_ERROR'); return receipt(); });
  const store = createReviewStore(); store.setActor('A'); await store.run(command());
  store.setActor('B'); assert.equal(store.snapshot().command, null); assert.equal(store.snapshot().error, null); assert.equal(await store.retry(), false);
  store.setActor(null, false); assert.equal(store.snapshot().command, null); assert.equal(store.hasUnresolved(), true);
  store.setActor('A'); assert.equal(store.snapshot().phase, 'uncertain'); await store.retry(); assert.equal(calls[1][3]['Idempotency-Key'], calls[0][3]['Idempotency-Key']);
});

test('an account switch during dispatch ignores the late receipt and requires original replay', async () => {
  let resolve; const pending = new Promise(yes => { resolve = yes; }); const calls = [];
  const { createReviewStore } = stateFor(async (...args) => { calls.push(args); return calls.length === 1 ? pending : receipt(); });
  const store = createReviewStore(); store.setActor('A'); const flight = store.run(command()); store.setActor('B'); resolve(receipt()); await flight;
  assert.equal(store.snapshot().command, null); assert.equal(store.snapshot().result, null);
  store.setActor('A'); assert.equal(store.snapshot().phase, 'uncertain'); await store.retry(); assert.equal(calls[1][3]['Idempotency-Key'], calls[0][3]['Idempotency-Key']);
});

test('blocked accounts and downgraded admins cannot write or replay retained commands', async () => {
  const calls = []; const { createReviewStore } = stateFor(async (...args) => { calls.push(args); throw new ApiError(0, 'NETWORK_ERROR'); }); const store = createReviewStore();
  store.setActor('A', false); assert.equal(await store.run(command()), false);
  store.setActor('A', true, true); await store.run({ action: 'HIDE_REVIEW', context: 'ADMIN', targetId: 'review-A', body: { type: 'PRODUCT_REVIEW', expectedVersion: 2, reason: 'Обґрунтування' } });
  store.setActor('A', true, false); assert.equal(await store.retry(), false); assert.equal(store.snapshot().phase, 'uncertain');
  store.setActor('A', false, true); assert.equal(await store.retry(), false); assert.equal(calls.length, 1);
});

test('only finalized review refusals settle a previously uncertain result', async () => {
  for (const code of ['REVIEW_NOT_ELIGIBLE', 'REVIEW_ALREADY_EXISTS', 'REVIEW_REPLY_ALREADY_EXISTS', 'VERSION_CONFLICT', 'STATUS_CONFLICT']) {
    let calls = 0; const { createReviewStore } = stateFor(async () => { throw ++calls === 1 ? new ApiError(0, 'NETWORK_ERROR') : new ApiError(409, code); });
    const store = createReviewStore(); store.setActor('A'); await store.run(command()); await store.retry(); assert.equal(store.snapshot().phase, 'error'); assert.equal(store.hasUnresolved(), false);
  }
  for (const [status, code] of [[403, 'ACCOUNT_BLOCKED'], [404, 'RESOURCE_NOT_FOUND'], [429, 'RATE_LIMITED'], [409, 'IDEMPOTENCY_KEY_EXPIRED'], [400, 'VALIDATION_ERROR']]) {
    let calls = 0; const { createReviewStore } = stateFor(async () => { throw ++calls === 1 ? new ApiError(0, 'NETWORK_ERROR') : new ApiError(status, code); });
    const store = createReviewStore(); store.setActor('A'); await store.run(command()); await store.retry(); assert.equal(store.snapshot().phase, 'uncertain', code); assert.equal(store.acknowledge(), false);
  }
});

test('review form validation accepts optional plain text by Unicode code points and rejects invalid ratings or controls', () => {
  const { validRating, validReviewText, parseReviewFilters, reviewListPath } = stateFor(() => {});
  for (const value of [1, 2, 3, 4, 5]) assert.equal(validRating(value), true);
  for (const value of [0, 6, 3.5, NaN, '4']) assert.equal(validRating(value), false);
  assert.equal(validReviewText(''), true); assert.equal(validReviewText(' ', 5000, true), false); assert.equal(validReviewText('🙂'.repeat(5000)), true); assert.equal(validReviewText('🙂'.repeat(5001)), false);
  assert.equal(validReviewText('text\n\tmore'), true); assert.equal(validReviewText('text\u0000more'), false); assert.equal(validReviewText('<script>alert(1)</script>'), true);
  assert.throws(() => parseReviewFilters('?type=REVIEW_REPLY')); assert.throws(() => parseReviewFilters('?type=REVIEW_REPLY&status=USER_DELETED', true)); assert.throws(() => parseReviewFilters('?page=01')); assert.throws(() => parseReviewFilters('?type=STORE_REVIEW&type=PRODUCT_REVIEW'));
  const filters = parseReviewFilters('?type=STORE_REVIEW&status=HIDDEN&page=2'); assert.equal(reviewListPath('BUYER', filters), '/reviews/mine?type=STORE_REVIEW&page=2&pageSize=20&status=HIDDEN');
  assert.throws(() => parseReviewFilters('?type=STORE_REVIEW&reviewId=invalid-id'));
});

test('public review rendering escapes buyer and seller text and derives edited label only from editedAt', () => {
  const common = load('../src/reviews/common.tsx', { 'react/jsx-runtime': jsxRuntime, '../auth': { ApiError, errorMessage: error => error.message }, '../components': { Notice: ({ children }) => React.createElement('div', null, children) }, './hooks': { useReviews: () => ({ phase: 'idle' }), reviewStore: {} }, './reviews.css': {} });
  const review = { id: 'one', type: 'PRODUCT_REVIEW', author: { name: '<Admin>' }, rating: 4, comment: '<script>alert(1)</script>', createdAt: '2026-10-20T12:00:00Z', editedAt: null, updatedAt: '2026-10-24T12:00:00Z', verified: true, reply: { id: 'reply', content: '<img src=x onerror=alert(1)>', createdAt: '2026-10-21T12:00:00Z', editedAt: null } };
  let html = renderToStaticMarkup(React.createElement(common.PublicReviewCard, { review })); assert.ok(html.includes('&lt;script&gt;')); assert.ok(html.includes('&lt;img')); assert.ok(!html.includes('<script')); assert.ok(!html.includes('<img')); assert.ok(!html.includes('Редаговано')); assert.ok(html.includes('Підтверджена покупка'));
  html = renderToStaticMarkup(React.createElement(common.PublicReviewCard, { review: { ...review, editedAt: '2026-10-22T12:00:00Z' } })); assert.equal(html.match(/Редаговано/g).length, 1);
});

test('store summary uses overall score, real independent criteria and global distribution counts', () => {
  const common = load('../src/reviews/common.tsx', { 'react/jsx-runtime': jsxRuntime, '../auth': { ApiError, errorMessage: String }, '../components': {}, './hooks': {}, './reviews.css': {} });
  const summary = { averageOverallRating: 2, averageCommunicationRating: 5, averageProcessingSpeedRating: 4, averageServiceRating: 3, reviewCount: 40, distribution: { 1: 20, 2: 10, 3: 0, 4: 0, 5: 10 } };
  const html = renderToStaticMarkup(React.createElement(common.ReviewSummary, { summary })); assert.ok(html.includes('2.0')); assert.ok(html.includes('5.0 / 5')); assert.ok(html.includes('40')); assert.ok(html.includes('max="40"')); assert.ok(html.includes('value="20"'));
});

const activeState = { userId: 'buyer-A', active: true, admin: false, denied: false, phase: 'idle', command: null, result: null };
const bareNotice = ({ children }) => React.createElement('div', null, children);
const link = ({ to, children, ...props }) => React.createElement('a', { ...props, href: to }, children);
function privatePages(items, context = 'BUYER', active = true, options = {}) {
  const stateModule = stateFor(() => {}); const state = { ...activeState, active, admin: context === 'ADMIN' };
  const auth = { useAuth: () => ({ status: 'authenticated', user: { id: 'buyer-A', status: active ? 'ACTIVE' : 'BLOCKED', role: context === 'ADMIN' ? 'ADMIN' : 'USER' } }), ApiError, errorMessage: String };
  const hooks = { useReviews: () => state, useReviewReconcile: () => state, reviewStore: {} };
  const common = load('../src/reviews/common.tsx', { 'react/jsx-runtime': jsxRuntime, '../auth': auth, '../components': { Notice: bareNotice }, './hooks': hooks, './reviews.css': {} });
  return load('../src/reviews/pages.tsx', { react: options.action ? { ...React, useState: () => [options.action, () => {}] } : React, 'react/jsx-runtime': jsxRuntime, 'react-router-dom': { Link: link, useLocation: () => ({ pathname: '/account/reviews', search: options.search ?? '?type=PRODUCT_REVIEW' }), useNavigate: () => () => {} }, '../auth': auth, '../components': { Loading: bareNotice, Notice: bareNotice }, '../checkout/hooks': { usePrivateRead: path => { options.onRead?.(path); return { data: { items, pagination: { page: 1, pageSize: 20, totalItems: items.length, totalPages: 1 } }, status: 'ready', refresh: async () => {} }; } }, './common': common, './forms': { ReplyForm: () => React.createElement('form', { 'data-review-form': 'reply' }), ModerateReviewForm: () => React.createElement('form', { 'data-review-form': 'moderate' }), ReviewForm: () => React.createElement('form', { 'data-review-form': 'edit' }), DeleteReviewForm: () => React.createElement('form', { 'data-review-form': 'delete' }) }, './hooks': hooks, './state': stateModule });
}
function privateReview(status = 'PUBLISHED') { return { id: 'review-A', type: 'PRODUCT_REVIEW', status, version: 3, author: { name: 'Покупець' }, store: { id: 'store-A', name: 'Крамниця', slug: 'shop' }, product: { id: 'product-A', name: 'Чай' }, storeOrderId: 'order-A', verifiedOrderItemId: 'item-A', verified: true, rating: 5, scores: null, comment: 'PRIVATE BUYER TEXT', createdAt: '2026-10-20T12:00:00Z', editedAt: null, moderatedAt: '2026-10-24T12:00:00Z', moderationReason: null, actions: ['EDIT', 'DELETE'], reply: null }; }

test('buyer history keeps hidden edit actions, removes terminal deleted actions, and disables blocked writes', () => {
  let pages = privatePages([privateReview('HIDDEN')]); let html = renderToStaticMarkup(React.createElement(pages.BuyerReviewsPage)); assert.ok(html.includes('Приховано модератором')); assert.ok(html.includes('Редагувати')); assert.ok(!html.includes('Редаговано'));
  pages = privatePages([privateReview('USER_DELETED')]); html = renderToStaticMarkup(React.createElement(pages.BuyerReviewsPage)); assert.ok(html.includes('Видалено автором')); assert.ok(!html.includes('>Редагувати<')); assert.ok(!html.includes('>Видалити<'));
  pages = privatePages([privateReview()], 'BUYER', false); html = renderToStaticMarkup(React.createElement(pages.BuyerReviewsPage)); assert.match(html, /disabled="">Редагувати/); assert.match(html, /disabled="">Видалити/); assert.ok(html.includes('лише для перегляду'));
});

test('seller history suppresses deleted buyer content and only offers reply actions for published parents', () => {
  const hidden = { ...privateReview('HIDDEN'), actions: ['REPLY'] }; let pages = privatePages([hidden], 'SELLER'); let html = renderToStaticMarkup(React.createElement(pages.SellerReviewsPage)); assert.ok(!html.includes('>Відповісти<'));
  pages = privatePages([privateReview('USER_DELETED')], 'SELLER'); html = renderToStaticMarkup(React.createElement(pages.SellerReviewsPage)); assert.ok(!html.includes('PRIVATE BUYER TEXT')); assert.ok(html.includes('Автор видалив відгук'));
  const published = { ...privateReview(), actions: ['REPLY'] }; pages = privatePages([published], 'SELLER'); html = renderToStaticMarkup(React.createElement(pages.SellerReviewsPage)); assert.ok(html.includes('>Відповісти<'));
});

test('a notification for a review beyond the first twenty requests that exact authorized record and keeps a clear selection link', () => {
  const id = 'abcdef00-0000-4000-8000-000000000021'; const { parseReviewFilters, reviewListPath } = stateFor(() => {});
  const filters = parseReviewFilters(`?type=PRODUCT_REVIEW&status=HIDDEN&page=7&reviewId=${id}`);
  assert.equal(filters.page, 1);
  for (const [context, base] of [['BUYER', '/reviews/mine'], ['SELLER', '/seller/reviews'], ['ADMIN', '/admin/reviews']]) assert.equal(reviewListPath(context, filters), `${base}?type=PRODUCT_REVIEW&page=1&pageSize=20&reviewId=${id}`);
  const replyFilters = parseReviewFilters(`?type=REVIEW_REPLY&page=4&reviewId=${id}`, true); assert.equal(reviewListPath('ADMIN', replyFilters), `/admin/reviews?type=REVIEW_REPLY&page=1&pageSize=20&reviewId=${id}`);
  const calls = []; const pages = privatePages([{ ...privateReview(), id }], 'BUYER', true, { search: `?type=PRODUCT_REVIEW&page=7&reviewId=${id}`, onRead: path => calls.push(path) });
  const html = renderToStaticMarkup(React.createElement(pages.BuyerReviewsPage));
  assert.equal(calls[0], `/reviews/mine?type=PRODUCT_REVIEW&page=1&pageSize=20&reviewId=${id}`); assert.ok(html.includes('review-highlighted')); assert.ok(html.includes('Показати всі відгуки цього типу')); assert.ok(html.includes('href="/account/reviews?type=PRODUCT_REVIEW"'));
});

test('an already opened form disappears when refreshed actions change without changing the review or reply version', () => {
  const sellerReview = { ...privateReview(), actions: ['REPLY'] };
  const sellerHtml = item => { const pages = privatePages([item], 'SELLER', true, { action: 'reply' }); return renderToStaticMarkup(React.createElement(pages.SellerReviewsPage)); };
  assert.ok(sellerHtml(sellerReview).includes('data-review-form="reply"'));
  assert.ok(!sellerHtml({ ...sellerReview, actions: [] }).includes('data-review-form'));
  const reply = { id: 'reply-A', status: 'HIDDEN', version: 2, content: 'Відповідь', createdAt: '2026-10-21T12:00:00Z', editedAt: null, moderatedAt: null, moderationReason: null, actions: ['EDIT'] };
  assert.ok(sellerHtml({ ...sellerReview, actions: [], reply }).includes('data-review-form="reply"'));
  assert.ok(!sellerHtml({ ...sellerReview, actions: [], reply: { ...reply, actions: [] } }).includes('data-review-form'));
  const adminReply = { ...reply, type: 'REVIEW_REPLY', actions: ['RESTORE'], parent: { id: sellerReview.id, type: 'PRODUCT_REVIEW', status: 'PUBLISHED', version: 3 }, store: sellerReview.store, product: sellerReview.product, author: sellerReview.author };
  const adminHtml = item => { const pages = privatePages([item], 'ADMIN', true, { action: 'RESTORE' }); return renderToStaticMarkup(React.createElement(pages.AdminReviewsPage)); };
  assert.ok(adminHtml(adminReply).includes('data-review-form="moderate"'));
  assert.ok(!adminHtml({ ...adminReply, actions: [], parent: { ...adminReply.parent, status: 'HIDDEN' } }).includes('data-review-form'));
});

test('a catalog without a published design waits for authoritative summary and preserves rating counts or summary errors', async () => {
  const calls = []; let resolveSummary; let started; const summaryStarted = new Promise(resolve => { started = resolve; }); const summaryPending = new Promise(resolve => { resolveSummary = resolve; });
  const client = load('../src/storefront/client.ts', { '../auth': { ApiError, apiRequest: () => assert.fail('Public fallback must not use private auth') }, '../products/client': { publicRequest: async path => { calls.push(path); if (path === '/stores/shop') throw new ApiError(404, 'RESOURCE_NOT_FOUND'); started(); return summaryPending; } } });
  let settled = false; const pending = client.getStorefrontSource('shop', true).then(value => { settled = true; return value; }); await summaryStarted;
  assert.equal(settled, false); assert.deepEqual(calls, ['/stores/shop', '/stores/shop/reviews?pageSize=1']);
  const reviewPage = { store: { id: 'store-A', name: 'Крамниця', slug: 'shop' }, summary: { averageOverallRating: 4.75, reviewCount: 21 }, items: [{}] }; resolveSummary(reviewPage); const result = await pending;
  const pageModules = { '../analytics-events': { usePublicView() {} }, '../chat': { ChatStartButton: ({ children }) => React.createElement('button', { type: 'button' }, children ?? 'Написати повідомлення') }, react: React, 'react/jsx-runtime': jsxRuntime, 'react-router-dom': { Link: link, useLocation: () => ({ pathname: '/store/shop/catalog' }), useParams: () => ({ slug: 'shop' }) }, '../auth': { ApiError, errorMessage: String }, '../components': { Notice: bareNotice }, '../catalog/pages': {}, './client': client, './renderer': { fallbackConfig: (displayName, slug) => ({ displayName, slug }) }, '../reviews/public': {} };
  const pages = load('../src/storefront/pages.tsx', pageModules); const fallback = pages.catalogFallbackStorefront(result.reviewPage);
  assert.equal(fallback.store.rating, 4.75); assert.equal(fallback.store.reviewCount, 21); assert.equal(fallback.store.name, 'Крамниця'); assert.equal(fallback.design.globalConfig.displayName, 'Крамниця');
  const loading = renderToStaticMarkup(React.createElement(pages.PublicStorePage)); assert.ok(loading.includes('Завантажуємо магазин')); assert.ok(!loading.includes('Ще немає відгуків'));
  const failure = new ApiError(503, 'UNAVAILABLE'); const failing = load('../src/storefront/client.ts', { '../auth': { ApiError }, '../products/client': { publicRequest: async path => { throw path === '/stores/shop' ? new ApiError(404, 'RESOURCE_NOT_FOUND') : failure; } } });
  await assert.rejects(failing.getStorefrontSource('shop', true), error => error === failure);
  const failingPages = load('../src/storefront/pages.tsx', { ...pageModules, react: { ...React, useState: initial => [initial === null ? { key: 'shop:catalog:0', source: null, error: failure } : initial, () => {}] } });
  const errorHtml = renderToStaticMarkup(React.createElement(failingPages.PublicStorePage)); assert.ok(errorHtml.includes('Вітрина недоступна')); assert.ok(!errorHtml.includes('Ще немає відгуків'));
});

