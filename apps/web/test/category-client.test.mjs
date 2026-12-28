import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { test } from 'node:test';
import ts from 'typescript';

// Run the actual client module with only its HTTP dependency replaced. This
// models a committed server mutation whose response is lost, without a browser.
const source = readFileSync(new URL('../src/category-client.ts', import.meta.url), 'utf8');
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
class ApiError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; this.details = []; }
}
function client(apiRequest) {
  const exports = {};
  runInNewContext(compiled, { exports, require: id => {
    assert.equal(id, './auth'); return { ApiError, apiRequest };
  }, crypto: { randomUUID }, structuredClone });
  return exports;
}
const create = (slug = 'electronics') => ({ path: '/admin/categories', method: 'POST', body: { name: 'Електроніка', slug, reason: 'Test category' } });

test('lost successful response refuses changed fields and retries the original create key and body', async () => {
  const committed = new Map(), calls = [];
  const { createCategoryAttempt } = client(async (path, method, body, headers) => {
    const key = headers['Idempotency-Key']; calls.push({ path, method, body: structuredClone(body), key });
    if (committed.has(key)) { assert.equal(committed.get(key), JSON.stringify(body)); return; }
    committed.set(key, JSON.stringify(body));
    if (calls.length === 1) throw new ApiError(0, 'NETWORK_ERROR', 'Response lost after commit');
  });
  const attempt = createCategoryAttempt();
  await assert.rejects(attempt.run(create()));
  await assert.rejects(attempt.run(create('changed-after-timeout')), error => error.code === 'UNRESOLVED_OPERATION');
  assert.equal(calls.length, 1);
  await attempt.retry();
  assert.equal(committed.size, 1);
  assert.equal(calls[1].key, calls[0].key);
  assert.equal(calls[1].body.slug, 'electronics');
  await attempt.run(create('new-confirmed-operation'));
  assert.equal(committed.size, 2);
  assert.notEqual(calls[2].key, calls[0].key);
});

test('uncertain request snapshot is independent of later changes to the caller object', async () => {
  const calls = [];
  const { createCategoryAttempt } = client(async (path, method, body, headers) => {
    calls.push({ path, method, body: structuredClone(body), key: headers['Idempotency-Key'] });
    if (calls.length === 1) throw new ApiError(503, 'TEMPORARY_FAILURE', 'Retry later');
  });
  const attempt = createCategoryAttempt(), request = create();
  request.body.extra = { nested: 'original' };
  await assert.rejects(attempt.run(request));
  request.path = '/admin/categories/another'; request.body.slug = 'changed'; request.body.extra.nested = 'changed';
  await assert.rejects(attempt.run(request), error => error.code === 'UNRESOLVED_OPERATION');
  assert.equal(calls.length, 1);
  await attempt.retry();
  assert.deepEqual(calls[1], calls[0]);
});

test('server-in-progress keeps the original attempt while a definitive refusal permits a corrected operation', async () => {
  const calls = []; let failure = new ApiError(409, 'IDEMPOTENCY_IN_PROGRESS', 'Busy');
  const { createCategoryAttempt } = client(async (_path, _method, body, headers) => {
    calls.push({ body: structuredClone(body), key: headers['Idempotency-Key'] });
    if (failure) throw failure;
  });
  const attempt = createCategoryAttempt();
  await assert.rejects(attempt.run(create()));
  failure = new ApiError(409, 'CATEGORY_SLUG_EXISTS', 'Already exists');
  await assert.rejects(attempt.retry(), error => error.code === 'CATEGORY_SLUG_EXISTS');
  assert.equal(calls[1].key, calls[0].key); assert.equal(calls[1].body.slug, 'electronics');
  failure = null;
  await attempt.run(create('corrected-after-refusal'));
  assert.notEqual(calls[2].key, calls[0].key); assert.equal(calls[2].body.slug, 'corrected-after-refusal');
});

test('explicit reconciliation clear releases an unresolved attempt for a new operation', async () => {
  const keys = []; let fail = true;
  const { createCategoryAttempt } = client(async (_path, _method, _body, headers) => {
    keys.push(headers['Idempotency-Key']); if (fail) throw new ApiError(0, 'NETWORK_ERROR', 'Lost');
  });
  const attempt = createCategoryAttempt();
  await assert.rejects(attempt.run(create()));
  // The UI invokes clear only after its explicit live reload succeeds.
  attempt.clear(); fail = false;
  await attempt.run(create('after-reconciliation'));
  assert.notEqual(keys[1], keys[0]);
});
