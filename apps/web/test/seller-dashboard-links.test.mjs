import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { test } from 'node:test';
import ts from 'typescript';

function load(path, dependencies) {
  const exports = {};
  runInNewContext(ts.transpileModule(readFileSync(new URL(path, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText, { exports, URLSearchParams, require: name => {
    assert.ok(name in dependencies, `Unexpected dependency ${name}`); return dependencies[name];
  } });
  return exports;
}
test('attention deep links survive reload, status changes, pagination and browser back', () => {
  let query = new URLSearchParams('status=UNDER_REVIEW&page=3');
  const { useStatusPageQuery } = load('../src/status-page-query.ts', {
    'react-router-dom': { useSearchParams: () => [query, next => { query = new URLSearchParams(next); }] },
  });
  const read = () => useStatusPageQuery(['OPEN', 'UNDER_REVIEW', 'RESOLVED']);
  assert.equal(read().status, 'UNDER_REVIEW'); assert.equal(read().page, 3);
  read().setStatus('OPEN'); assert.equal(read().status, 'OPEN'); assert.equal(read().page, 1);
  read().setPage(2); assert.equal(read().status, 'OPEN'); assert.equal(read().page, 2);
  query = new URLSearchParams('status=UNDER_REVIEW&page=3');
  assert.equal(read().status, 'UNDER_REVIEW'); assert.equal(read().page, 3);
  read().setStatus(''); assert.equal(read().status, ''); assert.equal(read().page, 1);
  for (const page of ['0', '01', '1e2', '-1', '100001']) {
    query = new URLSearchParams({ page, status: 'BAD' });
    assert.equal(read().page, 1); assert.equal(read().status, '');
  }
  query = new URLSearchParams(); assert.equal(useStatusPageQuery(['OPEN'], 'OPEN').status, 'OPEN');
});
test('awaiting reply dashboard link reaches the seller API with its exact filters', () => {
  const { parseReviewFilters, reviewListPath } = load('../src/reviews/state.ts', { '../auth': { ApiError: class extends Error {}, apiRequest() {} } });
  const search = '?type=STORE_REVIEW&status=PUBLISHED&reply=ABSENT&page=2';
  const filters = parseReviewFilters(search, false, true);
  assert.equal(filters.reply, 'ABSENT'); assert.equal(filters.page, 2);
  const url = new URL(reviewListPath('SELLER', filters), 'http://local.test');
  assert.equal(url.pathname, '/seller/reviews');
  assert.equal(url.searchParams.get('reply'), 'ABSENT');
  assert.equal(url.searchParams.get('status'), 'PUBLISHED');
  assert.equal(url.searchParams.get('type'), 'STORE_REVIEW');
  assert.equal(url.searchParams.get('page'), '2');
  assert.throws(() => parseReviewFilters(search));
  assert.throws(() => parseReviewFilters(search, true));
  for (const reply of ['UNKNOWN', '', 'ABSENT&reply=PRESENT'])
    assert.throws(() => parseReviewFilters(`?reply=${reply}`, false, true));
  const selected = parseReviewFilters('?type=STORE_REVIEW&reply=ABSENT&reviewId=aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', false, true);
  assert.equal(new URL(reviewListPath('SELLER', selected), 'http://local.test').searchParams.has('reply'), false);
});
