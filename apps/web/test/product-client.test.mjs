import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { test } from 'node:test';
import ts from 'typescript';

const source = readFileSync(new URL('../src/products/client.ts', import.meta.url), 'utf8');
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
class ApiError extends Error { constructor(status, code, message) { super(message); this.status = status; this.code = code; this.details = []; } }
function client(apiRequest) {
  const exports = {};
  runInNewContext(compiled, { exports, require: id => { assert.equal(id, '../auth'); return { ApiError, apiRequest }; }, crypto: { randomUUID }, Blob, URLSearchParams });
  return exports;
}
const create = () => ({ path: '/seller/products', method: 'POST', body: { name: 'Ваза', slug: 'vaza', priceMinor: '12005', attributes: [{ attributeId: 'size', value: '12' }] }, label: 'Створення', kind: 'create' });

test('a response lost after commit retains the exact JSON/key and refuses a second create after navigation', async () => {
  const calls = []; const commits = new Map();
  const module = client(async (path, method, body, headers) => {
    const key = headers['Idempotency-Key']; calls.push({ path, method, body: structuredClone(body), key });
    if (!commits.has(key)) { commits.set(key, { product: { id: 'committed-product' } }); throw new ApiError(0, 'NETWORK_ERROR', 'Response lost'); }
    return commits.get(key);
  });
  const attempt = module.getProductOperation('owner-A:create'); const request = create();
  await assert.rejects(attempt.run(request)); request.body.slug = 'changed'; request.body.attributes[0].value = '999';
  assert.equal(attempt.reconcile(), false, 'a read alone cannot prove a create failed');
  const returnedPage = module.getProductOperation('owner-A:create'); assert.equal(returnedPage, attempt);
  await assert.rejects(returnedPage.run(request), error => error.code === 'UNRESOLVED_OPERATION');
  await returnedPage.retry(); assert.equal(calls.length, 2); assert.deepEqual(calls[1], calls[0]); assert.equal(commits.size, 1);
  assert.equal(returnedPage.snapshot().result.product.id, 'committed-product');
  await assert.rejects(returnedPage.run(create()), error => error.code === 'UNRESOLVED_OPERATION');
});

test('uncertain uploads retain the original immutable File/Blob object and content type', async () => {
  const calls = []; const module = client(async (path, method, body, headers) => { calls.push({ path, method, body, key: headers['Idempotency-Key'] }); if (calls.length === 1) throw new ApiError(503, 'TEMPORARY_FAILURE', 'Lost upload response'); return { upload: { id: 'upload-1' } }; });
  const file = new Blob(['original image bytes'], { type: 'image/png' });
  const operation = module.getProductOperation('owner-A:product-1');
  await assert.rejects(operation.run({ path: '/seller/products/product-1/uploads', method: 'POST', body: file, label: 'Фото', kind: 'upload' }));
  await assert.rejects(operation.run({ path: '/seller/products/product-1/uploads', method: 'POST', body: new Blob(['replacement']), label: 'Changed' }));
  await operation.retry(); assert.equal(calls.length, 2); assert.equal(calls[0].body, file); assert.equal(calls[1].body, file); assert.equal(calls[1].key, calls[0].key); assert.equal(calls[1].body.type, 'image/png');
});

test('stale version never auto retries with a new version and requires explicit reconciliation', async () => {
  let calls = 0; const module = client(async () => { calls += 1; throw new ApiError(409, 'VERSION_CONFLICT', 'Stale'); });
  const operation = module.getProductOperation('owner-A:product-1');
  await assert.rejects(operation.run({ path: '/seller/products/product-1', method: 'PATCH', body: { expectedVersion: 2, name: 'New' }, label: 'Edit' }));
  assert.equal(operation.snapshot().phase, 'conflict');
  await assert.rejects(operation.retry(), error => error.code === 'NO_UNRESOLVED_OPERATION');
  await assert.rejects(operation.run({ path: '/seller/products/product-1', method: 'PATCH', body: { expectedVersion: 3, name: 'New' }, label: 'Edit' }));
  assert.equal(calls, 1); assert.equal(operation.reconcile(), true); assert.equal(operation.snapshot().phase, 'idle');
});

test('owner scopes isolate retained results and staged upload IDs across account changes', async () => {
  const module = client(async () => ({ product: { id: 'private-A' } }));
  await module.getProductOperation('owner-A:create').run(create());
  assert.equal(module.getProductOperation('owner-B:create').snapshot().phase, 'idle');
  module.retainUpload('owner-A:product-1', { id: 'upload-A', previewPath: '/media/upload-A/private' });
  assert.equal(module.getStagedUpload('owner-B:product-1'), undefined);
  assert.equal(module.getStagedUpload('owner-A:product-1').id, 'upload-A');
});

test('in-progress response keeps the key; a definite refusal releases it for a corrected action', async () => {
  let failure = new ApiError(409, 'IDEMPOTENCY_IN_PROGRESS', 'Busy'); const keys = [];
  const module = client(async (_path, _method, _body, headers) => { keys.push(headers['Idempotency-Key']); if (failure) throw failure; return { product: { id: 'new' } }; });
  const operation = module.getProductOperation('owner-A:create');
  await assert.rejects(operation.run(create())); failure = new ApiError(409, 'PRODUCT_SLUG_EXISTS', 'Taken');
  await assert.rejects(operation.retry()); assert.equal(keys[0], keys[1]); failure = null;
  await operation.run({ ...create(), body: { ...create().body, slug: 'corrected' } }); assert.notEqual(keys[2], keys[0]);
});

test('lost response followed by auth, blocked or limiter errors still recovers the original create', async () => {
  for (const [status, code] of [[401, 'AUTH_REQUIRED'], [403, 'ACCOUNT_BLOCKED'], [429, 'RATE_LIMITED']]) {
    const calls = []; const committed = { product: { id: 'already-created' } };
    const module = client(async (_path, _method, body, headers) => {
      calls.push({ body: structuredClone(body), key: headers['Idempotency-Key'] });
      if (calls.length === 1) throw new ApiError(0, 'NETWORK_ERROR', 'Committed response lost');
      if (calls.length === 2) throw new ApiError(status, code, 'Request stopped before business replay');
      return committed;
    });
    const operation = module.getProductOperation('owner-A:create');
    await assert.rejects(operation.run(create())); await assert.rejects(operation.retry());
    assert.equal(operation.snapshot().phase, 'uncertain', code); assert.equal(operation.reconcile(), false, code);
    await assert.rejects(operation.run({ ...create(), body: { ...create().body, slug: 'duplicate' } }), error => error.code === 'UNRESOLVED_OPERATION');
    await operation.retry(); assert.deepEqual(calls[1], calls[0]); assert.deepEqual(calls[2], calls[0]);
    assert.equal(operation.snapshot().result.product.id, 'already-created');
  }
});

test('expired idempotency tombstones and preflight validation never prove an unknown write failed', async () => {
  for (const [status, code] of [[409, 'IDEMPOTENCY_KEY_EXPIRED'], [409, 'IDEMPOTENCY_CONFLICT'], [400, 'VALIDATION_ERROR'], [404, 'RESOURCE_NOT_FOUND']]) {
    let calls = 0; const module = client(async () => { calls += 1; throw calls === 1 ? new ApiError(0, 'NETWORK_ERROR', 'Lost') : new ApiError(status, code, 'Cannot replay'); });
    const operation = module.getProductOperation('owner-A:create');
    await assert.rejects(operation.run(create())); await assert.rejects(operation.retry());
    assert.equal(operation.snapshot().phase, 'uncertain', code); assert.equal(operation.reconcile(), false, code);
    await assert.rejects(operation.run(create()), error => error.code === 'UNRESOLVED_OPERATION');
    assert.equal(calls, 2);
  }
});

test('finalized storefront refusals resolve an uncertain request while preserving its original key', async () => {
  for (const [status, code] of [[409, 'COLLECTION_SLUG_EXISTS'], [409, 'DRAFT_EXISTS'], [409, 'DESIGN_REFERENCES_INVALID'], [400, 'DESIGN_INCOMPLETE']]) {
    const keys = []; let recovered = false;
    const module = client(async (_path, _method, _body, headers) => {
      keys.push(headers['Idempotency-Key']);
      if (keys.length === 1) throw new ApiError(0, 'NETWORK_ERROR', 'Lost final refusal');
      if (!recovered) throw new ApiError(status, code, 'Finalized business refusal');
      return { published: { id: 'design-new' } };
    });
    const operation = module.getProductOperation('owner-A:design-A');
    const action = { path: '/seller/store/designs/design-A/publish', method: 'POST', body: { expectedRevision: 2, configVersion: 1, expectedPublishedDesignId: null }, label: 'Publish' };
    await assert.rejects(operation.run(action)); await assert.rejects(operation.retry());
    assert.equal(keys[0], keys[1], code); assert.equal(operation.snapshot().phase, 'error', code);
    assert.equal(operation.reconcile(), true, code); recovered = true;
    await operation.run({ ...action, body: { ...action.body, expectedRevision: 3 } });
    assert.notEqual(keys[2], keys[0], code);
  }
});


test('store settings retry keeps its owner scope and resolves only persisted settings refusals', async () => {
  for (const [status, code] of [[409, 'SLUG_ALREADY_EXISTS'], [409, 'VERSION_CONFLICT'], [400, 'CATEGORY_UNAVAILABLE']]) {
    const calls = []; let recovered = false;
    const module = client(async (path, method, body, headers) => {
      calls.push({ path, method, body: structuredClone(body), key: headers['Idempotency-Key'] });
      if (calls.length === 1) throw new ApiError(0, 'NETWORK_ERROR', 'Lost');
      if (!recovered) throw new ApiError(status, code, 'Saved refusal');
      return { store: { version: 9 }, changed: true };
    });
    const owner = module.getProductOperation('owner-A:store-settings'); const other = module.getProductOperation('owner-B:store-settings');
    const request = { path: '/seller/store/settings', method: 'PATCH', body: { expectedVersion: 7, name: 'Початкова назва' }, label: 'Settings' };
    await assert.rejects(owner.run(request)); request.body.name = 'Changed';
    await assert.rejects(other.retry(), error => error.code === 'NO_UNRESOLVED_OPERATION'); assert.equal(calls.length, 1);
    await assert.rejects(owner.retry()); assert.deepEqual(calls[1], calls[0]); assert.equal(owner.snapshot().phase, code === 'VERSION_CONFLICT' ? 'conflict' : 'error');
    assert.equal(owner.reconcile(), true); recovered = true; await owner.run({ ...request, body: { ...request.body, expectedVersion: 8 } }); assert.notEqual(calls[2].key, calls[0].key);
  }
});
