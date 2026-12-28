import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { webcrypto } from 'node:crypto';
import { test } from 'node:test';
import ts from 'typescript';

class ApiError extends Error { constructor(status, code) { super(code); this.status = status; this.code = code; } }
const plain = value => JSON.parse(JSON.stringify(value));
const defer = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const tick = () => new Promise(resolve => setImmediate(resolve));
function load(apiRequest) {
  const exports = {};
  runInNewContext(ts.transpileModule(readFileSync(new URL('../src/chat/state.ts', import.meta.url), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText, {
    exports, URLSearchParams, crypto: webcrypto, TextEncoder, Uint8Array,
    require: name => { assert.equal(name, '../auth'); return { ApiError, apiRequest }; },
  });
  return exports;
}
const message = (id, time = id) => ({ id, conversationId: 'c', createdAt: time, cursor: `cursor-${id}`, senderType: 'BUYER', text: id, attachments: [] });
const page = (items, extra = {}) => ({ items, latestCursor: items.at(-1)?.cursor ?? null, nextBefore: null, nextAfter: null, ...extra });
const conversation = (extra = {}) => ({ id: 'c', canSend: true, imageMaxBytes: 5242880, ownLastReadMessageId: null, ...extra });
const body = { text: 'hello', uploadIds: [], productId: null, storeOrderId: null };

test('reconnect drains every after page without moving high-water to undelivered newest message', async () => {
  const calls = []; let first = true;
  const { createChatStore } = load(async path => {
    calls.push(path); if (!path.includes('/messages')) return conversation();
    if (first) { first = false; return page([message('1')], { nextBefore: 'older' }); }
    const cursor = new URL(path, 'https://test').searchParams.get('after');
    if (cursor === 'cursor-1') return page([message('2')], { nextAfter: 'cursor-2' });
    if (cursor === 'cursor-2') return page([message('3')], { nextAfter: 'cursor-3' });
    if (cursor === 'cursor-3') return page([message('4')]);
    throw Error('Unexpected cursor');
  });
  const store = createChatStore(); store.setTarget('A', 'c'); await store.refresh(); await store.refresh();
  assert.deepEqual(plain(store.snapshot().messages.map(row => row.id)), ['1', '2', '3', '4']);
  assert.equal(store.snapshot().cursor, 'cursor-4'); assert.equal(store.snapshot().nextBefore, 'older');
  assert.ok(calls.some(path => path.includes('after=cursor-3')));
});

test('empty after and before pagination preserve forward cursor; overlapping messages deduplicate', async () => {
  const { createChatStore } = load(async path => {
    if (!path.includes('/messages')) return conversation();
    if (path.includes('before=')) return page([message('1'), message('2')]);
    if (path.includes('after=')) return page([]);
    return page([message('2'), message('3')], { nextBefore: 'before-2' });
  });
  const store = createChatStore(); store.setTarget('A', 'c'); await store.refresh(); await store.older(); await store.refresh();
  assert.equal(store.snapshot().cursor, 'cursor-3'); assert.deepEqual(plain(store.snapshot().messages.map(row => row.id)), ['1', '2', '3']);
});

test('partial reconnect failure resumes at last delivered page with bounded backoff', async () => {
  let phase = 0; const paths = [];
  const { createChatStore, chatPollDelay } = load(async path => {
    paths.push(path); if (!path.includes('/messages')) return conversation();
    if (phase === 0) return page([message('1')]);
    if (path.includes('after=cursor-1')) return page([message('2')], { nextAfter: 'cursor-2' });
    if (phase === 1) throw new ApiError(0, 'NETWORK');
    return page([message('3')]);
  });
  const store = createChatStore(); store.setTarget('A', 'c'); await store.refresh(); phase = 1; await store.refresh();
  assert.equal(store.snapshot().cursor, 'cursor-2'); assert.equal(store.snapshot().failures, 1);
  phase = 2; await store.refresh(); assert.equal(store.snapshot().cursor, 'cursor-3'); assert.equal(store.snapshot().failures, 0);
  assert.deepEqual([0, 1, 2, 3, 99].map(chatPollDelay), [5000, 10000, 20000, 40000, 60000]);
});

test('account and conversation changes discard pending responses and mask private render state', async () => {
  const old = defer(); let actor = 'A'; const { createChatStore, chatForActor, emptyChatState } = load(async path => actor === 'A' ? old.promise : path.includes('/messages') ? page([message('b')]) : conversation());
  const store = createChatStore(); store.setTarget('A', 'c'); const pending = store.refresh();
  assert.equal(chatForActor(store.snapshot(), 'B', 'c'), emptyChatState); assert.equal(chatForActor(store.snapshot(), 'A', 'other'), emptyChatState);
  store.setTarget('B', 'c'); actor = 'B'; await store.refresh(); old.resolve(conversation({ secret: true })); await pending;
  assert.equal(store.snapshot().actor, 'B'); assert.equal(store.snapshot().conversation.secret, undefined); assert.equal(store.snapshot().messages[0].id, 'b');
  store.setTarget(null, null); assert.equal(store.snapshot().conversation, null); assert.equal(store.snapshot().messages.length, 0); assert.equal(store.snapshot().pending, null);
});

test('visibility read writes exactly shown message ID; unseen and hidden IDs cannot advance cursor', async () => {
  const writes = []; const { createChatStore } = load(async (path, method, input) => {
    if (method === 'PUT') { writes.push(plain(input)); return { lastReadMessageId: input.lastReadMessageId, unreadCount: 2 }; }
    return path.includes('/messages') ? page([message('1'), message('2')]) : conversation();
  });
  const store = createChatStore(); store.setTarget('A', 'c'); await store.refresh();
  await store.markVisible('2', false); await store.markVisible('future-unshown', true); assert.equal(writes.length, 0);
  await store.markVisible('1', true); assert.deepEqual(writes, [{ lastReadMessageId: '1' }]);
  await store.markVisible('2', true); await store.markVisible('1', true); await store.markVisible('2', true);
  assert.equal(writes.length, 2); assert.equal(store.snapshot().conversation.ownLastReadMessageId, '2');
});

test('failed read remains retryable after a fresh conversation poll and still requires visible loaded boundary', async () => {
  let reads = 0; let fail = true;
  const { createChatStore } = load(async (path, method, input) => {
    if (method === 'PUT') { reads += 1; if (fail) throw new ApiError(0, 'NETWORK'); return { lastReadMessageId: input.lastReadMessageId, unreadCount: 0 }; }
    return path.includes('/messages') ? page([message('1')]) : conversation();
  });
  const store = createChatStore(); store.setTarget('A', 'c'); await store.refresh(); const original = store.snapshot().conversation;
  await store.markVisible('1', true); assert.equal(reads, 1); assert.equal(store.snapshot().conversation, original);
  await store.refresh(); assert.notEqual(store.snapshot().conversation, original); fail = false;
  await store.markVisible('1', false); assert.equal(reads, 1); await store.markVisible('1', true);
  assert.equal(reads, 2); assert.equal(store.snapshot().conversation.ownLastReadMessageId, '1');
});

test('restricted pair requires explicit order context for composer and upload access', () => {
  const { chatComposerAccess } = load(() => {});
  assert.deepEqual(plain(chatComposerAccess(conversation({ requiresOrderContext: true }), null)), { allowed: false, needsOrder: true });
  assert.deepEqual(plain(chatComposerAccess(conversation({ requiresOrderContext: true }), 'eligible-order')), { allowed: true, needsOrder: false });
  assert.equal(chatComposerAccess(conversation({ canSend: false, requiresOrderContext: true }), 'order').allowed, false);
  assert.equal(chatComposerAccess(conversation({ requiresOrderContext: false }), null).allowed, true);
});

test('admin history preserves context on every page and cannot send, stage or mark read', async () => {
  const calls = []; const { createChatStore } = load(async (path, method) => { calls.push({ path, method }); return path.includes('/messages') ? page([message('1')], { nextBefore: 'older' }) : conversation(); });
  const store = createChatStore(); store.setTarget('ADMIN', 'c', { reportId: 'report' }); await store.refresh(); await store.older(); await store.markVisible('1', true);
  assert.equal(await store.send(body), false); assert.equal(await store.upload({}), null);
  assert.ok(calls.every(call => call.path.startsWith('/admin/conversations/c') && call.path.includes('reportId=report') && !call.method));
});

test('ambiguous sends retry exact frozen body and key; new confirmed intent gets a new key', async () => {
  const writes = []; let fail = true;
  const { createChatStore } = load(async (path, method, input, headers) => {
    if (method === 'POST') { writes.push({ input: plain(input), headers }); if (fail) throw new ApiError(0, 'NETWORK'); return message('sent'); }
    return path.includes('/messages') ? page([]) : conversation();
  });
  const store = createChatStore(); store.setTarget('A', 'c'); await store.refresh();
  assert.equal(await store.send(body), false); assert.ok(store.snapshot().pending); fail = false;
  assert.equal(await store.send({ ...body, text: 'must not replace frozen intent' }), true);
  assert.deepEqual(writes[0], writes[1]); assert.equal(store.snapshot().pending, null);
  await store.send(body); assert.notEqual(writes[2].headers['Idempotency-Key'], writes[1].headers['Idempotency-Key']);
});

test('unknown send survives actor switch as fingerprint/key only and recovers same intent on return', async () => {
  const pending = defer(); const writes = []; let first = true;
  const { createChatStore } = load(async (path, method, input, headers) => {
    if (method === 'POST') { writes.push({ input: plain(input), headers }); if (first) { first = false; return pending.promise; } return message('sent'); }
    return path.includes('/messages') ? page([]) : conversation();
  });
  const store = createChatStore(); store.setTarget('A', 'c'); const sent = store.send(body);
  while (!writes.length) await tick(); store.setTarget('B', 'c'); pending.resolve(message('old')); await sent;
  assert.equal(store.snapshot().pending, null); assert.equal(store.snapshot().messages.length, 0);
  store.setTarget('A', 'c'); await store.send(body); assert.deepEqual(writes[0], writes[1]);
});

test('unknown send followed by 401 or permission rejection retains exact intent across status changes', async () => {
  const writes = []; let status = 0;
  const { createChatStore } = load(async (path, method, input, headers) => {
    if (method === 'POST') { writes.push({ input: plain(input), headers }); if (status !== 200) throw new ApiError(status, 'RETRY'); return message('sent'); }
    return path.includes('/messages') ? page([]) : conversation();
  });
  const store = createChatStore(); store.setTarget('A:ACTIVE:USER', 'c'); await store.send(body);
  status = 401; await store.send(); assert.ok(store.snapshot().pending);
  status = 403; await store.send(); assert.ok(store.snapshot().pending);
  store.setTarget('A:BLOCKED:USER', 'c'); status = 200; await store.send(body);
  assert.equal(writes.length, 4); writes.forEach(write => assert.deepEqual(write, writes[0]));
});

test('send receipt never skips earlier unseen concurrent messages', async () => {
  let sent = false; const { createChatStore } = load(async (path, method) => {
    if (method === 'POST') { sent = true; return message('3'); }
    if (!path.includes('/messages')) return conversation();
    if (!sent) return page([message('1')]);
    assert.ok(path.includes('after=cursor-1')); return page([message('2'), message('3')]);
  });
  const store = createChatStore(); store.setTarget('A', 'c'); await store.refresh(); await store.send(body);
  assert.deepEqual(plain(store.snapshot().messages.map(row => row.id)), ['1', '2', '3']);
});

test('definite client rejection releases pending intent; auth/foreign read failure clears history', async () => {
  let forbidden = false; const { createChatStore } = load(async (path, method) => {
    if (method === 'POST') throw new ApiError(422, 'BAD_INPUT');
    if (forbidden) throw new ApiError(404, 'NOT_FOUND');
    return path.includes('/messages') ? page([message('private')]) : conversation();
  });
  const store = createChatStore(); store.setTarget('A', 'c'); await store.refresh(); await store.send(body); assert.equal(store.snapshot().pending, null);
  forbidden = true; await store.refresh(); assert.equal(store.snapshot().conversation, null); assert.equal(store.snapshot().messages.length, 0);
});

test('upload validates server byte cap and MIME and reuses key on uncertain retry', async () => {
  const writes = []; let fail = true; const { createChatStore } = load(async (path, method, input, headers) => {
    if (method === 'POST') { writes.push({ input, headers }); if (fail) throw new ApiError(0, 'NETWORK'); return { uploadId: 'u' }; }
    return path.includes('/messages') ? page([]) : conversation({ imageMaxBytes: 1024 });
  });
  const file = { type: 'image/png', size: 100, arrayBuffer: async () => new TextEncoder().encode('image').buffer };
  const store = createChatStore(); store.setTarget('A', 'c'); await store.refresh();
  await assert.rejects(store.upload({ ...file, size: 1025 })); await assert.rejects(store.upload({ ...file, type: 'image/svg+xml' })); assert.equal(writes.length, 0);
  await assert.rejects(store.upload(file)); fail = false; await store.upload(file); assert.equal(writes[0].headers['Idempotency-Key'], writes[1].headers['Idempotency-Key']); assert.equal(writes[1].headers['Content-Type'], 'image/png');
});

test('context parser rejects duplicate, invalid and mixed admin contexts while preserving product/order together', () => {
  const { parseChatContext } = load(() => {}); const id = '00000000-0000-4000-8000-000000000001';
  assert.deepEqual(plain(parseChatContext(`?productId=${id}&storeOrderId=${id}`)), { productId: id, storeOrderId: id });
  for (const search of ['?productId=bad', `?storeId=${id}&storeId=${id}`, '?unknown=x']) assert.throws(() => parseChatContext(search));
  for (const search of ['', `?reportId=${id}&disputeId=${id}`]) assert.throws(() => parseChatContext(search, true));
  assert.deepEqual(plain(parseChatContext(`?reportId=${id}`, true)), { reportId: id });
});

test('private media discards old-account blobs and revokes created URLs on cleanup', async () => {
  const first = defer(); const second = defer(); const effects = []; const created = []; const revoked = []; const paths = []; let actor = 'A'; let rendered = null;
  const exports = {}; const state = load(() => {});
  const dependencies = {
    react: { useLayoutEffect: effect => effects.push(effect), useState: () => [rendered, value => { rendered = value; }] },
    'react/jsx-runtime': { jsx: (type, props) => ({ type, props }), jsxs: (type, props) => ({ type, props }) },
    '../auth': { apiBlob: path => { paths.push(path); return paths.length === 1 ? first.promise : second.promise; } },
    './state': state, './hooks': { useChatActor: () => actor },
  };
  runInNewContext(ts.transpileModule(readFileSync(new URL('../src/chat/media.tsx', import.meta.url), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText, {
    exports, URL: { createObjectURL: blob => { created.push(blob); return 'blob:private'; }, revokeObjectURL: url => revoked.push(url) },
    require: name => { assert.ok(name in dependencies); return dependencies[name]; },
  });
  const props = { conversationId: 'c', uploadId: 'u', width: 10, height: 10, admin: { reportId: 'report' } };
  exports.ChatImage(props); const cleanupA = effects.shift()(); cleanupA(); actor = 'B';
  exports.ChatImage(props); const cleanupB = effects.shift()(); first.resolve({ secret: 'A' }); await tick(); assert.equal(created.length, 0);
  second.resolve({ private: 'B' }); await tick(); assert.equal(created.length, 1); assert.equal(rendered.url, 'blob:private');
  assert.ok(paths.every(path => path === '/admin/conversations/c/uploads/u?reportId=report'));
  actor = 'C'; const masked = exports.ChatImage(props); assert.equal(masked.type, 'span'); cleanupB(); assert.deepEqual(revoked, ['blob:private']);
});



test('conversation preview distinguishes an existing system event from a new empty conversation', () => {
  const { conversationPreview } = load(async () => {});
  assert.equal(conversationPreview(null), 'Нова розмова');
  assert.equal(conversationPreview({ senderType: 'SYSTEM', text: null, hasImages: false }), 'Системне повідомлення про замовлення');
  assert.equal(conversationPreview({ senderType: 'SYSTEM', text: 'Замовлення відправлено', hasImages: false }), 'Замовлення відправлено');
  assert.equal(conversationPreview({ senderType: 'BUYER', text: null, hasImages: true }), 'Зображення');
  assert.equal(conversationPreview({ senderType: 'STORE', text: 'Вітаю', hasImages: true }), 'Вітаю');
});
