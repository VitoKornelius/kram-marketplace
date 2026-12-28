import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { test } from 'node:test';
import ts from 'typescript';

class ApiError extends Error { constructor(status, code, message = code) { super(message); this.status = status; this.code = code; } }
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const tick = () => new Promise(resolve => setImmediate(resolve));
const plain = value => JSON.parse(JSON.stringify(value));
function load(path, dependencies, extra = {}) {
  const exports = {}; let keys = 0;
  runInNewContext(ts.transpileModule(readFileSync(new URL(path, import.meta.url), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText, {
    exports, URLSearchParams, crypto: { randomUUID: () => `key-${++keys}` }, ...extra,
    require: name => { assert.ok(name in dependencies, `Unexpected dependency ${name}`); return dependencies[name]; },
  }); return exports;
}
const moduleFor = apiRequest => load('../src/notifications/state.ts', { '../auth': { apiRequest, ApiError, errorMessage: error => error.message } });
const when = '2026-10-26T12:00:00.000Z';
const item = (id = 'n', readAt = null, context = 'BUYER') => ({ id, readAt, context, type: 'ORDER_PAID', title: 'Замовлення', body: 'Подія', createdAt: when, actionUrl: '/profile' });
const page = (items = [item()]) => ({ items, page: 1, pageSize: 20, total: items.length, asOf: when });
const counts = (total = 1, admin = false) => ({ total, contexts: { BUYER: admin ? 0 : total, SELLER: 0, ADMIN: admin ? total : 0, SYSTEM: 0 } });
const preferences = (version = 0) => ({ version, emailOrderUpdates: true, emailDisputeReturnUpdates: true, emailStoreModeration: true, emailReviewUpdates: true, emailLowStock: true, marketingEmail: false, inAppAlwaysEnabled: true, emailDeliveryEnabled: false });
const input = (expectedVersion = 0, marketingEmail = false) => ({ expectedVersion, emailOrderUpdates: true, emailDisputeReturnUpdates: true, emailStoreModeration: true, emailReviewUpdates: true, emailLowStock: true, marketingEmail });

test('general and admin lists use separate endpoints, counts and scopes; blocked history remains available', async () => {
  const calls = []; const mod = moduleFor(async (path, method, body) => { calls.push({ path, method, body }); return path.includes('unread-count') ? counts(path.startsWith('/admin') ? 9 : 3, path.startsWith('/admin')) : page(); });
  const store = mod.createNotificationStore(); store.setActor('a:ACTIVE:ADMIN'); await store.refresh(false, true); await store.refresh(true, true);
  assert.equal(store.snapshot().general.unread.total, 3); assert.equal(store.snapshot().admin.unread.total, 9);
  assert.match(calls.find(call => call.path.startsWith('/notifications?')).path, /context=ALL/);
  assert.doesNotMatch(calls.find(call => call.path.startsWith('/admin/notifications?')).path, /context=/);
  store.setActor('a:BLOCKED:ADMIN'); assert.equal(store.snapshot().admin.data, null); await store.refresh(true, true); await store.refresh(false, true);
  assert.equal(calls.filter(call => call.path.startsWith('/admin/')).length, 2); assert.equal(store.snapshot().general.unread.total, 3);
});

test('render-time selector masks previous account/status/role before effects run', () => {
  const mod = moduleFor(async () => counts()); const store = mod.createNotificationStore(); store.setActor('a:ACTIVE:ADMIN');
  const privateState = { ...store.snapshot(), general: { ...store.snapshot().general, data: page(), unread: counts() } };
  assert.equal(mod.notificationsForActor(privateState, 'a:ACTIVE:ADMIN'), privateState);
  for (const actor of [null, 'b:ACTIVE:ADMIN', 'a:BLOCKED:ADMIN', 'a:ACTIVE:USER']) assert.equal(mod.notificationsForActor(privateState, actor), mod.emptyNotifications);
  let auth = { status: 'authenticated', user: { id: 'a', status: 'ACTIVE', role: 'ADMIN' } };
  const hooks = load('../src/notifications/hooks.ts', { react: { useEffect() {}, useLayoutEffect() {}, useSyncExternalStore: () => privateState }, '../auth': { useAuth: () => auth }, './state': mod });
  assert.equal(hooks.useNotifications().general.data.items[0].id, 'n');
  auth.user.status = 'BLOCKED'; assert.equal(hooks.useNotifications().general.data, null);
  auth.user = { id: 'b', status: 'ACTIVE', role: 'ADMIN' }; assert.equal(hooks.useNotifications().general.unread, null);
});

test('late account A reads and writes cannot disclose or overwrite account B', async () => {
  const stale = deferred(); const write = deferred(); let phase = 'a';
  const mod = moduleFor(async (path, method) => method === 'POST' ? write.promise : phase === 'a' ? stale.promise : path.includes('unread-count') ? counts(2) : page([item('b')]));
  const store = mod.createNotificationStore(); store.setActor('a:ACTIVE:USER'); const reading = store.refresh(false, true); const writing = store.read('n');
  phase = 'b'; store.setActor('b:ACTIVE:USER'); await store.refresh(false, true); stale.resolve(page()); write.resolve({ id: 'n', readAt: when });
  await Promise.all([reading, writing]); assert.equal(store.snapshot().general.data.items[0].id, 'b'); assert.equal(store.snapshot().general.unread.total, 2);
});

test('pre-mutation GET cannot overwrite confirmed individual read or reconciled counts', async () => {
  const stale = deferred(); let generation = 0;
  const mod = moduleFor(async (path, method) => {
    if (method === 'POST') { generation = 2; return { id: 'n', readAt: when }; }
    if (generation === 1) return stale.promise;
    return path.includes('unread-count') ? counts(generation === 2 ? 0 : 1) : page([item('n', generation === 2 ? when : null)]);
  });
  const store = mod.createNotificationStore(); store.setActor('a:ACTIVE:USER'); await store.refresh(false, true); generation = 1;
  const old = store.refresh(false, true); assert.equal(await store.read('n'), true); await tick(); stale.resolve(page([item()])); await old;
  assert.equal(store.snapshot().general.data.items[0].readAt, when); assert.equal(store.snapshot().general.unread.total, 0);
});

test('bulk retry retains original key and selected context despite filter change and blocks competing reads', async () => {
  const writes = []; let attempt = 0;
  const mod = moduleFor(async (path, method, body, headers) => {
    if (method === 'POST') { writes.push({ path, body, headers }); if (++attempt === 1) throw new ApiError(0, 'NETWORK_ERROR'); return { markedCount: 4, readAt: when, context: 'SELLER' }; }
    return path.includes('unread-count') ? counts(1) : page([item('new-arrival')]);
  });
  const store = mod.createNotificationStore(); store.setActor('a:ACTIVE:USER'); store.setFilters({ ...mod.defaultFilters, context: 'SELLER', page: 3 });
  assert.equal(await store.readAll(), false); assert.equal(store.snapshot().general.pendingAll, true); assert.equal(await store.read('n'), false);
  store.setFilters({ ...mod.defaultFilters, context: 'BUYER' }); assert.equal(await store.readAll(), true);
  assert.deepEqual(plain(writes[0]), plain(writes[1])); assert.deepEqual(plain(writes[0].body), { context: 'SELLER' });
  assert.equal(store.snapshot().general.unread.total, 1); assert.equal(store.snapshot().general.data.items[0].id, 'new-arrival');
});

test('admin bulk read sends empty body and never modifies personal count', async () => {
  let posted; const mod = moduleFor(async (path, method, body, headers) => {
    if (method === 'POST') { posted = { path, body, headers }; return { markedCount: 1, readAt: when, context: 'ADMIN' }; }
    return path.includes('unread-count') ? counts(2, path.startsWith('/admin')) : page();
  });
  const store = mod.createNotificationStore(); store.setActor('a:ACTIVE:ADMIN'); await store.refresh(); await store.readAll(true);
  assert.equal(posted.path, '/admin/notifications/read-all'); assert.deepEqual(plain(posted.body), {}); assert.ok(posted.headers['Idempotency-Key']); assert.equal(store.snapshot().general.unread.total, 2);
});

test('uncertain preference save replays identical six flags/version/key even after account switch', async () => {
  const writes = []; const mod = moduleFor(async (path, method, body, headers) => {
    if (method === 'PATCH') { writes.push({ body, headers }); if (writes.length === 1) throw new ApiError(0, 'NETWORK_ERROR'); return preferences(1); }
    return preferences();
  });
  const store = mod.createNotificationStore(); store.setActor('a:ACTIVE:USER'); await store.loadPreferences(); assert.equal(await store.savePreferences(input()), false);
  store.setActor('b:ACTIVE:USER'); assert.equal(store.snapshot().preferences.pending, false); store.setActor('a:BLOCKED:USER'); assert.equal(store.snapshot().preferences.pending, true);
  await store.savePreferences(input(99, true)); assert.deepEqual(plain(writes[0]), plain(writes[1])); assert.equal(store.snapshot().preferences.data.version, 1); assert.equal(store.snapshot().preferences.pending, false);
});

test('preference conflict fetches actual version and permits a fresh reviewed command', async () => {
  let writes = 0; const bodies = []; const keys = [];
  const mod = moduleFor(async (path, method, body, headers) => {
    if (method === 'PATCH') { bodies.push(body); keys.push(headers['Idempotency-Key']); if (++writes === 1) throw new ApiError(409, 'VERSION_CONFLICT'); return preferences(8); }
    return preferences(7);
  });
  const store = mod.createNotificationStore(); store.setActor('a:ACTIVE:USER'); await store.savePreferences(input());
  assert.equal(store.snapshot().preferences.data.version, 7); assert.equal(store.snapshot().preferences.pending, false); assert.match(store.snapshot().preferences.error, /іншій вкладці/);
  await store.savePreferences(input(7, true)); assert.notEqual(keys[0], keys[1]); assert.equal(bodies[1].expectedVersion, 7);
});

test('late preference GET cannot overwrite confirmed saved preferences', async () => {
  const stale = deferred(); const mod = moduleFor(async (_path, method) => method === 'PATCH' ? preferences(1) : stale.promise);
  const store = mod.createNotificationStore(); store.setActor('a:ACTIVE:USER'); const old = store.loadPreferences(); await store.savePreferences(input()); stale.resolve(preferences()); await old;
  assert.equal(store.snapshot().preferences.data.version, 1); assert.equal(store.snapshot().preferences.saved, true);
});

test('permission denial clears private data and prevents more requests', async () => {
  let fail = false; let requests = 0; const mod = moduleFor(async path => { requests++; if (fail) throw new ApiError(403, 'DENIED'); return path.includes('unread-count') ? counts() : page(); });
  const store = mod.createNotificationStore(); store.setActor('a:ACTIVE:ADMIN'); await store.refresh(false, true); fail = true; await store.refresh(true, true);
  assert.equal(store.snapshot().denied, true); assert.equal(store.snapshot().general.data, null); const previous = requests; await store.refresh(); assert.equal(requests, previous);
});

test('safe links allow only implemented exact routes and preserve selected review', () => {
  const { safeNotificationUrl: safe } = moduleFor(async () => {}); const id = '11111111-1111-4111-8111-111111111111';
  assert.equal(safe('/account'), '/profile'); assert.equal(safe(`/seller/products/${id}`), `/seller/products/${id}`);
  assert.equal(safe(`/admin/orders/${id}`), `/admin/orders/${id}`);
  const review = `/account/reviews?type=PRODUCT_REVIEW&reviewId=${id}`; assert.equal(safe(review), review);
  for (const value of [null, 'https://evil.test', '//evil.test', '/\\evil.test', '/%2f%2fevil.test', '/profile?next=//evil.test', '/profile#x', '/admin/settings', '/orders/../profile', '/orders/no-such-id', '/profile\n', `${review}&next=/profile`]) assert.equal(safe(value), null, String(value));
});

test('poll delays grow with failures and stay bounded', () => {
  const { notificationPollDelay: delay } = moduleFor(async () => {}); assert.deepEqual([0, 1, 2, 8].map(delay), [30000, 60000, 120000, 120000]);
});

function viewHarness(state, overrides = {}) {
  const jsx = (type, props) => ({ type, props: props ?? {} }); const effects = []; const navigations = [];
  const calls = []; const store = { watch: () => () => {}, setFilters() {}, refresh() {}, loadPreferences() {}, read: async (...args) => { calls.push(args); return false; }, readAll() {}, savePreferences: (...args) => { calls.push(args); }, ...overrides };
  const viewDependencies = {
    react: { useEffect: fn => effects.push(fn), useState: value => [typeof value === 'function' ? value() : value, () => {}] },
    'react/jsx-runtime': { jsx, jsxs: jsx, Fragment: 'fragment' }, 'react-router-dom': { Link: 'Link', useNavigate: () => value => navigations.push(value) }, 'lucide-react': { Bell: 'Bell' },
    '../auth': { useAuth: () => ({ status: 'authenticated', user: { id: 'a', status: 'ACTIVE', role: 'ADMIN' } }) },
    '../components': { Loading: 'Loading', Notice: 'Notice' }, './hooks': { notificationStore: store, useNotificationActor: () => 'a:ACTIVE:ADMIN', useNotifications: () => state }, './state': moduleFor(async () => {}), './notifications.css': {}, './copy': load('../src/notifications/copy.ts', {}),
  };
  const components = { ...load('../src/notifications/pages.tsx', viewDependencies), ...load('../src/notifications/header.tsx', viewDependencies) };
  return { components, calls, navigations, effects };
}
function nodes(tree) { if (tree == null || typeof tree !== 'object') return []; if (Array.isArray(tree)) return tree.flatMap(nodes); return [tree, ...nodes(tree.props?.children)]; }

test('actual header uses personal count; actual open control navigates only after successful read', async () => {
  const mod = moduleFor(async () => {}); const state = { ...mod.emptyNotifications, actor: 'a:ACTIVE:ADMIN', general: { ...mod.emptyNotifications.general, data: page(), unread: counts(2) }, admin: { ...mod.emptyNotifications.admin, unread: counts(99, true) } };
  let permitted = false; const harness = viewHarness(state, { read: async () => permitted });
  const header = harness.components.NotificationHeaderLink(); assert.match(header.props['aria-label'], /2 непрочитаних/); assert.doesNotMatch(header.props['aria-label'], /99/);
  let tree = harness.components.NotificationList({ admin: false }); let open = nodes(tree).find(node => node.type === 'button' && node.props.children === 'Відкрити');
  open.props.onClick(); await tick(); assert.deepEqual(harness.navigations, []); permitted = true; open.props.onClick(); await tick(); assert.deepEqual(harness.navigations, ['/profile']);
});

test('actual preferences form has exactly six email flags, no in-app/email-delivery toggle, and locks ambiguous draft', () => {
  const mod = moduleFor(async () => {}); const harness = viewHarness(mod.emptyNotifications);
  const tree = harness.components.NotificationPreferencesForm({ data: preferences(), busy: false, pending: true }); const controls = nodes(tree).filter(node => node.type === 'input');
  assert.equal(controls.length, 6); assert.deepEqual(controls.map(control => control.props.checked), [true, true, true, true, true, false]);
  assert.equal(nodes(tree).find(node => node.type === 'fieldset').props.disabled, true);
  tree.props.onSubmit({ preventDefault() {} }); assert.deepEqual(plain(harness.calls[0][0]), input());
});

test('bulk in-progress 409 keeps original command after delayed completion and does not read later arrivals', async () => {
  const writes = []; let lateUnread = 0; let originalKey;
  const mod = moduleFor(async (path, method, body, headers) => {
    if (method === 'POST') {
      writes.push({ body: plain(body), key: headers['Idempotency-Key'] });
      if (writes.length === 1) { originalKey = headers['Idempotency-Key']; throw new ApiError(0, 'NETWORK_ERROR'); }
      if (writes.length === 2) throw new ApiError(409, 'IDEMPOTENCY_IN_PROGRESS');
      if (headers['Idempotency-Key'] !== originalKey) lateUnread = 0;
      return { markedCount: 3, readAt: when, context: 'SELLER' };
    }
    return path.includes('unread-count') ? counts(lateUnread) : page(lateUnread ? [item('later-event')] : []);
  });
  const store = mod.createNotificationStore(); store.setActor('a:ACTIVE:USER'); store.setFilters({ ...mod.defaultFilters, context: 'SELLER' });
  await store.readAll(); await store.readAll(); assert.equal(store.snapshot().general.pendingAll, true);
  assert.equal(await store.read('later-event'), false);
  // The original server command commits, then a new notification is committed.
  lateUnread = 1; store.setFilters({ ...mod.defaultFilters, context: 'BUYER' }); await store.readAll();
  assert.equal(store.snapshot().general.pendingAll, false); assert.equal(store.snapshot().general.unread.total, 1);
  assert.equal(store.snapshot().general.data.items[0].id, 'later-event');
  assert.deepEqual(writes, Array.from({ length: 3 }, () => ({ body: { context: 'SELLER' }, key: originalKey })));
});

test('preferences in-progress 409 retains exact key and payload and does not treat it as version conflict', async () => {
  const writes = []; let reads = 0;
  const mod = moduleFor(async (_path, method, body, headers) => {
    if (method === 'PATCH') {
      writes.push({ body: plain(body), key: headers['Idempotency-Key'] });
      if (writes.length === 1) throw new ApiError(0, 'NETWORK_ERROR');
      if (writes.length === 2) throw new ApiError(409, 'IDEMPOTENCY_IN_PROGRESS');
      return preferences(1);
    }
    reads++; return preferences();
  });
  const store = mod.createNotificationStore(); store.setActor('a:ACTIVE:USER'); await store.loadPreferences();
  await store.savePreferences(input()); await store.savePreferences(input(8, true));
  assert.equal(store.snapshot().preferences.pending, true); assert.equal(store.snapshot().preferences.data.version, 0);
  assert.equal(reads, 1); assert.doesNotMatch(store.snapshot().preferences.error, /іншій вкладці/);
  await store.savePreferences(input(9, true)); assert.deepEqual(writes[0], writes[1]); assert.deepEqual(writes[1], writes[2]);
  assert.equal(store.snapshot().preferences.data.version, 1); assert.equal(store.snapshot().preferences.pending, false);
});

test('stored preferences can be retried without GET data after returning to the original account', async () => {
  const writes = []; const mod = moduleFor(async (_path, method, body, headers) => {
    if (method === 'PATCH') { writes.push({ body: plain(body), headers: plain(headers) }); if (writes.length === 1) throw new ApiError(0, 'NETWORK_ERROR'); return preferences(1); }
    throw new ApiError(503, 'UNAVAILABLE');
  });
  const store = mod.createNotificationStore(); store.setActor('a:ACTIVE:USER'); assert.equal(await store.savePreferences(), false);
  await store.savePreferences(input()); store.setActor('b:ACTIVE:USER'); store.setActor('a:ACTIVE:USER'); await store.loadPreferences();
  assert.equal(store.snapshot().preferences.data, null); assert.equal(store.snapshot().preferences.pending, true);
  assert.equal(await store.savePreferences(), true); assert.deepEqual(writes[0], writes[1]); assert.equal(store.snapshot().preferences.data.version, 1);
});

test('actual preferences page exposes retained-command retry when no preferences data can load', () => {
  const mod = moduleFor(async () => {}); const state = { ...mod.emptyNotifications, preferences: { ...mod.emptyNotifications.preferences, pending: true, status: 'error' } };
  const harness = viewHarness(state); const pageElement = harness.components.NotificationPreferencesPage();
  const content = nodes(pageElement).find(node => typeof node.type === 'function' && node.type.name === 'PreferencesContent');
  const tree = content.type(content.props); const retry = nodes(tree).find(node => node.type === 'button' && node.props.children === 'Повторити попереднє збереження');
  assert.ok(retry); assert.equal(retry.props.disabled, false); retry.props.onClick(); assert.deepEqual(harness.calls[0], []);
});

test('failed version-conflict reload truthfully reports unavailability; other 409 does not trigger reload', async () => {
  let reads = 0; let code = 'VERSION_CONFLICT';
  const mod = moduleFor(async (_path, method) => { if (method === 'PATCH') throw new ApiError(409, code); reads++; throw new ApiError(503, 'UNAVAILABLE'); });
  const store = mod.createNotificationStore(); store.setActor('a:ACTIVE:USER'); await store.savePreferences(input());
  assert.equal(reads, 1); assert.equal(store.snapshot().preferences.data, null); assert.match(store.snapshot().preferences.error, /не вдалося завантажити/);
  assert.doesNotMatch(store.snapshot().preferences.error, /Завантажено актуальну/);
  code = 'IDEMPOTENCY_KEY_REUSED'; await store.savePreferences(input()); assert.equal(reads, 1); assert.equal(store.snapshot().preferences.pending, false);
});

test('returning to an account while its original bulk command completes clears retry lock and reconciles', async () => {
  const pending = deferred(); const mod = moduleFor(async (path, method) => method === 'POST' ? pending.promise : path.includes('unread-count') ? counts(1) : page([item('new')]));
  const store = mod.createNotificationStore(); store.setActor('a:ACTIVE:USER'); const writing = store.readAll(); store.setActor('b:ACTIVE:USER'); store.setActor('a:BLOCKED:USER');
  assert.equal(store.snapshot().general.pendingAll, true); pending.resolve({ markedCount: 2, readAt: when, context: 'ALL' }); await writing; await tick();
  assert.equal(store.snapshot().general.pendingAll, false); assert.equal(store.snapshot().general.unread.total, 1); assert.equal(store.snapshot().general.data.items[0].id, 'new');
});

test('actual polling hook waits for visible online state, resumes on focus and online, backs off and cleans listeners', async () => {
  let requests = 0; let fail = false; const mod = moduleFor(async () => { requests++; if (fail) throw new ApiError(503, 'UNAVAILABLE'); return counts(); });
  const effects = []; const windowListeners = new Map(); const documentListeners = new Map(); const timers = new Map(); let serial = 0;
  const doc = { visibilityState: 'hidden', addEventListener: (event, fn) => documentListeners.set(event, fn), removeEventListener: event => documentListeners.delete(event) };
  const nav = { onLine: true };
  const hooks = load('../src/notifications/hooks.ts', {
    react: { useEffect: fn => effects.push(fn), useLayoutEffect: fn => fn(), useSyncExternalStore() {} }, '../auth': { useAuth: () => ({ status: 'authenticated', user: { id: 'a', status: 'ACTIVE', role: 'USER' } }) }, './state': mod,
  }, { document: doc, navigator: nav, window: { setTimeout: (fn, delay) => { const id = ++serial; timers.set(id, { fn, delay }); return id; }, clearTimeout: id => timers.delete(id), addEventListener: (event, fn) => windowListeners.set(event, fn), removeEventListener: event => windowListeners.delete(event) } });
  hooks.NotificationSession(); const cleanup = effects[0](); await tick(); assert.equal(requests, 0);
  doc.visibilityState = 'visible'; documentListeners.get('visibilitychange')(); await tick(); assert.equal(requests, 1); assert.equal([...timers.values()][0].delay, 30000);
  nav.onLine = false; windowListeners.get('focus')(); await tick(); assert.equal(requests, 1);
  nav.onLine = true; fail = true; windowListeners.get('online')(); await tick(); assert.equal(requests, 2); assert.equal([...timers.values()][0].delay, 60000);
  cleanup(); assert.equal(windowListeners.size, 0); assert.equal(documentListeners.size, 0); assert.equal(timers.size, 0);
});

for (const failReload of [false, true]) test(`expired bulk key reconciles without a new POST; reload failure=${failReload}`, async () => {
  const writes = []; let reads = 0;
  const mod = moduleFor(async (path, method, body, headers) => {
    if (method === 'POST') {
      writes.push({ body: plain(body), key: headers['Idempotency-Key'] });
      if (writes.length === 1) throw new ApiError(0, 'NETWORK_ERROR');
      if (writes.length === 2) throw new ApiError(409, 'IDEMPOTENCY_KEY_EXPIRED');
      return { markedCount: 1, readAt: when, context: 'ALL' };
    }
    reads++; if (failReload) throw new ApiError(503, 'RELOAD_UNAVAILABLE');
    return path.includes('unread-count') ? counts(1) : page([item('later-event')]);
  });
  const store = mod.createNotificationStore(); store.setActor('a:ACTIVE:USER'); await store.readAll(); await store.readAll();
  assert.equal(writes.length, 2); assert.equal(reads, 2); assert.equal(store.snapshot().general.pendingAll, false);
  assert.match(store.snapshot().general.notice, /Строк/); assert.match(store.snapshot().general.notice, /автоматично не надсилали/);
  assert.deepEqual(writes[0], writes[1]);
  if (failReload) {
    assert.equal(store.snapshot().general.data, null); assert.equal(store.snapshot().general.error, 'RELOAD_UNAVAILABLE');
    assert.equal(await store.readAll(), false); assert.equal(writes.length, 2);
  } else {
    assert.equal(store.snapshot().general.data.items[0].id, 'later-event'); assert.equal(store.snapshot().general.unread.total, 1);
    await store.refresh(false, true); assert.equal(writes.length, 2); assert.match(store.snapshot().general.notice, /Строк/);
    await store.readAll(); assert.equal(writes.length, 3); assert.notEqual(writes[0].key, writes[2].key);
  }
});

for (const failReload of [false, true]) test(`expired preference key fetches current version without auto PATCH; reload failure=${failReload}`, async () => {
  const writes = []; let reads = 0;
  const mod = moduleFor(async (_path, method, body, headers) => {
    if (method === 'PATCH') {
      writes.push({ body: plain(body), key: headers['Idempotency-Key'] });
      if (writes.length === 1) throw new ApiError(0, 'NETWORK_ERROR');
      if (writes.length === 2) throw new ApiError(409, 'IDEMPOTENCY_KEY_EXPIRED');
      return preferences(5);
    }
    reads++; if (failReload) throw new ApiError(503, 'RELOAD_UNAVAILABLE'); return preferences(4);
  });
  const store = mod.createNotificationStore(); store.setActor('a:ACTIVE:USER'); await store.savePreferences(input()); await store.savePreferences();
  assert.equal(writes.length, 2); assert.equal(reads, 1); assert.equal(store.snapshot().preferences.pending, false);
  assert.equal(store.snapshot().preferences.saved, false); assert.match(store.snapshot().preferences.notice, /автоматично не надсилали/);
  assert.deepEqual(writes[0], writes[1]);
  if (failReload) {
    assert.equal(store.snapshot().preferences.data, null); assert.equal(store.snapshot().preferences.error, 'RELOAD_UNAVAILABLE');
    assert.equal(await store.savePreferences(input(4)), false); assert.equal(writes.length, 2);
  } else {
    assert.equal(store.snapshot().preferences.data.version, 4); await store.loadPreferences(); assert.equal(writes.length, 2);
    assert.match(store.snapshot().preferences.notice, /Строк/); await store.savePreferences(input(4)); assert.equal(writes.length, 3);
    assert.notEqual(writes[0].key, writes[2].key); assert.equal(writes[2].body.expectedVersion, 4);
  }
});

for (const bulk of [false, true]) test(`reading final unread entries on page 2 clamps to page 1 with GET only; bulk=${bulk}`, async () => {
  let writes = 0; const pages = []; const mod = moduleFor(async (path, method) => {
    if (method === 'POST') { writes++; return bulk ? { markedCount: 21, readAt: when, context: 'ALL' } : { id: 'n', readAt: when }; }
    if (path.includes('unread-count')) return counts(writes ? 0 : 21);
    const requestedPage = Number(new URLSearchParams(path.split('?')[1]).get('page')); pages.push(requestedPage);
    return { ...page(writes ? [] : [item()]), page: requestedPage, total: writes ? 0 : 21 };
  });
  const store = mod.createNotificationStore(); store.setActor('a:ACTIVE:USER'); store.setFilters({ ...mod.defaultFilters, unreadOnly: true, page: 2 }); await store.refresh(false, true);
  if (bulk) await store.readAll(); else { await store.read('n'); await tick(); }
  assert.equal(writes, 1); assert.deepEqual(pages, [2, 2, 1]); assert.equal(store.snapshot().general.filters.page, 1);
  assert.equal(store.snapshot().general.data.page, 1); assert.equal(store.snapshot().general.data.total, 0);
  const harness = viewHarness(store.snapshot()); const tree = harness.components.NotificationList({ admin: false });
  const indicator = nodes(tree).find(node => node.type === 'span' && Array.isArray(node.props.children) && node.props.children[0] === 'Сторінка ');
  assert.equal(indicator.props.children.join(''), 'Сторінка 1 з 1');
});

test('pagination reconciliation is bounded when concurrent reads repeatedly shrink the result', async () => {
  let listReads = 0; const mod = moduleFor(async path => {
    if (path.includes('unread-count')) return counts(0);
    listReads++; return { ...page([]), page: listReads === 1 ? 3 : 2, total: listReads === 1 ? 21 : 0 };
  });
  const store = mod.createNotificationStore(); store.setActor('a:ACTIVE:USER'); store.setFilters({ ...mod.defaultFilters, page: 3 }); await store.refresh(false, true);
  assert.equal(listReads, 2); assert.equal(store.snapshot().general.filters.page, 1); assert.equal(store.snapshot().general.data, null);
  assert.equal(store.snapshot().general.status, 'error'); assert.match(store.snapshot().general.error, /Список змінився/);
});

for (const status of [401, 403, 429]) test(`uncertain bulk command survives subsequent preflight ${status} and replays exactly after recovery`, async () => {
  const writes = []; let lateUnread = 1;
  const mod = moduleFor(async (path, method, body, headers) => {
    if (method === 'POST') {
      writes.push({ body: plain(body), key: headers['Idempotency-Key'] });
      if (writes.length === 1) throw new ApiError(0, 'NETWORK_ERROR');
      if (writes.length === 2) throw new ApiError(status, status === 429 ? 'RATE_LIMITED' : 'ACCESS_DENIED');
      if (writes[0].key !== headers['Idempotency-Key']) lateUnread = 0;
      return { markedCount: 3, readAt: when, context: 'SELLER' };
    }
    return path.includes('unread-count') ? counts(lateUnread) : page(lateUnread ? [item('late')] : []);
  });
  const store = mod.createNotificationStore(); store.setActor('a:ACTIVE:USER'); store.setFilters({ ...mod.defaultFilters, context: 'SELLER' });
  await store.readAll(); await store.readAll();
  if (status !== 429) { assert.equal(store.snapshot().denied, true); store.setActor('a:ACTIVE:USER'); assert.equal(store.snapshot().denied, false); }
  assert.equal(store.snapshot().general.pendingAll, true); assert.equal(await store.read('late'), false);
  store.setFilters({ ...mod.defaultFilters, context: 'BUYER' }); await store.readAll();
  assert.equal(writes.length, 3); assert.deepEqual(writes[0], writes[1]); assert.deepEqual(writes[1], writes[2]);
  assert.equal(store.snapshot().general.unread.total, 1); assert.equal(store.snapshot().general.data.items[0].id, 'late');
});

for (const status of [401, 403, 429]) test(`uncertain preference command survives preflight ${status} and same-actor session recovery`, async () => {
  const writes = []; const mod = moduleFor(async (_path, method, body, headers) => {
    if (method === 'PATCH') {
      writes.push({ body: plain(body), key: headers['Idempotency-Key'] });
      if (writes.length === 1) throw new ApiError(0, 'NETWORK_ERROR');
      if (writes.length === 2) throw new ApiError(status, status === 429 ? 'RATE_LIMITED' : 'ACCESS_DENIED');
      return preferences(8);
    }
    return preferences(7);
  });
  const store = mod.createNotificationStore(); store.setActor('a:ACTIVE:USER'); await store.savePreferences(input(7)); await store.savePreferences(input(99, true));
  if (status !== 429) { assert.equal(store.snapshot().denied, true); store.setActor('a:ACTIVE:USER'); assert.equal(store.snapshot().denied, false); }
  assert.equal(store.snapshot().preferences.pending, true); await store.savePreferences();
  assert.equal(writes.length, 3); assert.deepEqual(writes[0], writes[1]); assert.deepEqual(writes[1], writes[2]);
  assert.equal(store.snapshot().preferences.data.version, 8); assert.equal(store.snapshot().preferences.pending, false);
});

test('first post-commit admin 403 retains its key after role recovery and leaves later notification unread', async () => {
  const writes = []; let lateUnread = 1;
  const mod = moduleFor(async (path, method, body, headers) => {
    if (method === 'POST') {
      writes.push({ body: plain(body), key: headers['Idempotency-Key'] });
      // The command committed, but the post-result identity check observed a demotion.
      if (writes.length === 1) throw new ApiError(403, 'ADMIN_REQUIRED');
      if (headers['Idempotency-Key'] !== writes[0].key) lateUnread = 0;
      return { markedCount: 3, readAt: when, context: 'ADMIN' };
    }
    return path.includes('unread-count') ? counts(lateUnread, true) : page(lateUnread ? [item('late-admin', null, 'ADMIN')] : []);
  });
  const store = mod.createNotificationStore(); store.setActor('a:ACTIVE:ADMIN'); await store.readAll(true);
  assert.equal(store.snapshot().denied, true); assert.equal(store.snapshot().admin.data, null);
  store.setActor('a:ACTIVE:ADMIN'); assert.equal(store.snapshot().admin.pendingAll, true); await store.readAll(true);
  assert.deepEqual(writes[0], writes[1]); assert.deepEqual(writes[0].body, {}); assert.equal(writes.length, 2);
  assert.equal(store.snapshot().admin.unread.total, 1); assert.equal(store.snapshot().admin.data.items[0].id, 'late-admin');
});
