import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { test } from 'node:test';
import ts from 'typescript';

class ApiError extends Error { constructor(status, code, message) { super(message); this.status = status; this.code = code; } }
function load(path, dependencies = {}, extra = {}) {
  const exports = {};
  const source = readFileSync(new URL(path, import.meta.url), 'utf8');
  runInNewContext(ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText, {
    exports, URLSearchParams, URL, queueMicrotask, window: { location: { origin: 'https://market.example' } }, ...extra,
    require: name => { assert.ok(name in dependencies, `Unexpected dependency: ${name}`); return dependencies[name]; },
  });
  return exports;
}
function moduleFor(apiRequest) {
  return load('../src/favorites/state.ts', { '../auth': { ApiError, apiRequest, safeReturnUrl: value => value } });
}
const plain = value => JSON.parse(JSON.stringify(value));
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const tick = () => new Promise(resolve => setImmediate(resolve));
const summary = (count, savedProductIds = []) => ({ count, savedProductIds });
const receipt = (productId, isFavorite, count) => ({ productId, isFavorite, count });
const list = (items = [], count = items.length, page = 1, sort = 'recent') => ({ items, count, sort, pagination: { page, pageSize: 24, total: count, totalPages: Math.ceil(count / 24) } });
const unavailable = productId => ({ productId, state: 'UNAVAILABLE', product: null, addedAt: '2026-10-24T10:00:00.000Z' });
const query = { page: 1, sort: 'recent' };

test('initial membership and count remain unknown; duplicate visible hearts use a single batched read', async () => {
  const pending = deferred(); const calls = [];
  const { createFavoritesStore } = moduleFor(async path => { calls.push(path); return pending.promise; });
  const store = createFavoritesStore(); store.setUser('A');
  const first = store.watchProduct('p1'); const second = store.watchProduct('p1'); store.watchProduct('p2');
  assert.equal(store.snapshot().count, null); assert.equal(store.snapshot().membership.p1, undefined);
  await tick(); assert.equal(calls.length, 1);
  assert.equal(new URL(calls[0], 'https://market.example').searchParams.get('productIds'), 'p1,p2');
  assert.equal(store.snapshot().status, 'loading'); assert.equal(store.snapshot().membership.p2, undefined);
  const reading = store.refresh(); pending.resolve(summary(7, ['p1'])); await reading;
  assert.equal(store.snapshot().count, 7); assert.equal(store.snapshot().membership.p1, true); assert.equal(store.snapshot().membership.p2, false);
  first(); await store.refresh(); assert.equal(calls.length, 2); assert.match(calls[1], /p1/);
  second(); await store.refresh(); assert.equal(new URL(calls[2], 'https://market.example').searchParams.get('productIds'), 'p2');
});

test('large visible sets are deduplicated and split into bounded summaries instead of per-card reads', async () => {
  const calls = [];
  const { createFavoritesStore } = moduleFor(async path => {
    const ids = new URL(path, 'https://market.example').searchParams.get('productIds')?.split(',') ?? [];
    calls.push(ids); return summary(205, ids.filter(id => Number(id.slice(1)) % 2 === 0));
  });
  const store = createFavoritesStore(); store.setUser('A');
  for (let index = 0; index < 205; index += 1) { store.watchProduct(`p${index}`); store.watchProduct(`p${index}`); }
  await store.refresh(); assert.deepEqual(calls.map(ids => ids.length), [100, 100, 5]);
  assert.equal(new Set(calls.flat()).size, 205); assert.equal(store.snapshot().membership.p204, true); assert.equal(store.snapshot().membership.p203, false);
});

test('repeated click sends one explicit PUT, shares membership, and ignores receipt count until reconciliation', async () => {
  const write = deferred(); const reconciliation = deferred(); const calls = []; let reads = 0; let notifications = 0;
  const { createFavoritesStore } = moduleFor(async (path, method) => {
    calls.push({ path, method }); return method === 'PUT' ? write.promise : ++reads === 1 ? summary(0) : reconciliation.promise;
  });
  const publications = []; const store = createFavoritesStore(userId => publications.push(userId)); store.setUser('A');
  store.watchProduct('p'); store.watchProduct('p'); await store.refresh();
  const unsubscribe = store.subscribe(() => { notifications += 1; });
  const first = store.setFavorite('p', true); assert.equal(store.snapshot().pending.p, true);
  assert.equal(await store.setFavorite('p', true), false); await tick();
  assert.equal(calls.filter(call => call.method === 'PUT').length, 1); assert.equal(store.snapshot().count, null);
  write.resolve(receipt('p', true, 999)); await tick();
  assert.equal(store.snapshot().membership.p, true); assert.equal(store.snapshot().count, null);
  reconciliation.resolve(summary(1, ['p'])); assert.equal(await first, true);
  assert.equal(store.snapshot().count, 1); assert.equal(store.snapshot().pending.p, undefined);
  assert.deepEqual(publications, ['A']); assert.ok(notifications >= 3); unsubscribe();
});

test('a pre-mutation summary arriving after the settled mutation cannot restore old membership or count', async () => {
  const stale = deferred(); let reads = 0;
  const { createFavoritesStore } = moduleFor(async (_path, method) => method === 'PUT' ? receipt('p', true, 100)
    : ++reads === 1 ? summary(0) : reads === 2 ? stale.promise : summary(1, ['p']));
  const store = createFavoritesStore(); store.setUser('A'); store.watchProduct('p'); await store.refresh();
  const earlier = store.refresh(true); await store.setFavorite('p', true);
  stale.resolve(summary(70)); await earlier;
  assert.equal(store.snapshot().membership.p, true); assert.equal(store.snapshot().count, 1);
});

test('logout and account switch immediately clear data and discard old read and mutation completions', async () => {
  const readA = deferred(); const writeA = deferred(); let reads = 0;
  const { createFavoritesStore } = moduleFor(async (_path, method) => method === 'PUT' ? writeA.promise : ++reads === 1 ? readA.promise : summary(2, ['b']));
  const store = createFavoritesStore(); store.setUser('A'); store.watchProduct('a');
  const oldRead = store.refresh(); const oldWrite = store.setFavorite('a', true); await tick();
  store.setUser(null); assert.equal(store.snapshot().count, null); assert.deepEqual(plain(store.snapshot().membership), {}); assert.deepEqual(plain(store.snapshot().pending), {});
  store.setUser('B'); store.watchProduct('b'); await store.refresh();
  readA.resolve(summary(55, ['a'])); writeA.resolve(receipt('a', true, 56)); await Promise.all([oldRead, oldWrite]);
  assert.equal(store.snapshot().userId, 'B'); assert.equal(store.snapshot().count, 2); assert.equal(store.snapshot().membership.a, false); assert.equal(store.snapshot().membership.b, true);
});

test('render-time identity selector masks old private state before layout effects on logout, switch, and block', () => {
  const { createFavoritesStore, favoritesForUser, emptyFavoritesState } = moduleFor(async () => summary(0));
  const store = createFavoritesStore(); store.setUser('A');
  const privateState = { ...store.snapshot(), count: 4, membership: { secret: true }, errors: { secret: 'private error' }, list: { query, data: list([unavailable('secret')]), status: 'ready', error: null } };
  assert.equal(favoritesForUser(privateState, 'A'), privateState);
  for (const activeUserId of [null, 'B']) {
    const visible = favoritesForUser(privateState, activeUserId); assert.equal(visible, emptyFavoritesState);
    assert.equal(visible.count, null); assert.equal(visible.list.data, null); assert.deepEqual(plain(visible.errors), {});
  }
  let auth = { status: 'authenticated', user: { id: 'A', status: 'ACTIVE' } };
  const hooks = load('../src/favorites/hooks.ts', {
    react: { useEffect() {}, useLayoutEffect() {}, useSyncExternalStore: () => privateState },
    '../auth': { useAuth: () => auth }, './state': { createFavoritesStore, favoritesForUser },
  });
  assert.equal(hooks.useFavorites().count, 4);
  auth = { status: 'authenticated', user: { id: 'A', status: 'BLOCKED' } }; assert.equal(hooks.useFavorites().count, null);
  auth = { status: 'anonymous', user: null }; assert.equal(hooks.useFavorites().list.data, null);
  auth = { status: 'authenticated', user: { id: 'B', status: 'ACTIVE' } }; assert.equal(hooks.useFavorites().membership.secret, undefined);
});

test('auth or block denial removes all private display data, errors, and queued writes', async () => {
  for (const [status, code] of [[401, 'AUTH_REQUIRED'], [403, 'ACCOUNT_BLOCKED']]) {
    let writes = 0;
    const { createFavoritesStore } = moduleFor(async (_path, method) => {
      if (!method) return summary(2, ['p', 'q']); writes += 1; throw new ApiError(status, code, 'Denied');
    });
    const store = createFavoritesStore(); store.setUser('A'); store.watchProduct('p'); await store.refresh();
    await Promise.all([store.setFavorite('p', false), store.setFavorite('q', false)]);
    assert.equal(writes, 1); assert.equal(store.snapshot().denied, true); assert.equal(store.snapshot().count, null);
    assert.equal(store.snapshot().list.data, null); assert.deepEqual(plain(store.snapshot().membership), {}); assert.deepEqual(plain(store.snapshot().errors), {});
    await store.refresh(true); assert.equal(writes, 1);
  }
});

test('ambiguous mutation failure stays unknown when reconciliation fails and a read retry restores authoritative membership', async () => {
  let reads = 0; let writes = 0;
  const { createFavoritesStore } = moduleFor(async (_path, method) => {
    if (method) { writes += 1; throw new ApiError(0, 'NETWORK_ERROR', 'Receipt lost'); }
    reads += 1; if (reads === 1) return summary(0); if (reads === 2) throw new ApiError(0, 'NETWORK_ERROR', 'Offline');
    return summary(1, ['p']);
  });
  const store = createFavoritesStore(); store.setUser('A'); store.watchProduct('p'); await store.refresh();
  assert.equal(await store.setFavorite('p', true), false);
  assert.equal(store.snapshot().membership.p, undefined); assert.equal(store.snapshot().count, null); assert.equal(store.snapshot().status, 'error');
  assert.equal(store.snapshot().errors.p.message, 'Receipt lost'); assert.equal(store.snapshot().pending.p, undefined);
  await store.refresh(true); assert.equal(store.snapshot().membership.p, true); assert.equal(store.snapshot().count, 1); assert.equal(writes, 1);
});

test('queued writes settle in order; older receipts never supply the shared count', async () => {
  const first = deferred(); const second = deferred(); const finalRead = deferred(); const calls = []; let reads = 0;
  const { createFavoritesStore } = moduleFor(async (path, method) => {
    if (!method) return ++reads === 1 ? summary(0) : finalRead.promise;
    calls.push(path); return path.endsWith('/p') ? first.promise : second.promise;
  });
  const store = createFavoritesStore(); store.setUser('A'); store.watchProduct('p'); store.watchProduct('q'); await store.refresh();
  const p = store.setFavorite('p', true); const q = store.setFavorite('q', true); await tick();
  assert.deepEqual(calls, ['/favorites/p']); first.resolve(receipt('p', true, 99)); await tick();
  assert.deepEqual(calls, ['/favorites/p', '/favorites/q']); assert.equal(store.snapshot().count, null); assert.equal(reads, 1);
  second.resolve(receipt('q', true, 100)); await tick(); assert.equal(store.snapshot().count, null);
  finalRead.resolve(summary(2, ['p', 'q'])); await Promise.all([p, q]);
  assert.equal(store.snapshot().count, 2); assert.equal(store.snapshot().membership.p, true); assert.equal(store.snapshot().membership.q, true);
});

test('unavailable row removal is DELETE by Product and refreshes list plus every shared count', async () => {
  let removed = false; const calls = [];
  const { createFavoritesStore } = moduleFor(async (path, method, body) => {
    calls.push({ path, method, body });
    if (method === 'DELETE') { removed = true; return receipt('hidden', false, 777); }
    if (path.startsWith('/favorites/summary')) return summary(removed ? 0 : 1, removed ? [] : ['hidden']);
    return list(removed ? [] : [unavailable('hidden')]);
  });
  const store = createFavoritesStore(); store.setUser('A'); store.watchProduct('hidden'); store.setListQuery(query); await store.refresh();
  assert.equal(store.snapshot().list.data.items[0].product, null); assert.equal(store.snapshot().count, 1);
  await store.setFavorite('hidden', false);
  assert.equal(store.snapshot().count, 0); assert.equal(store.snapshot().membership.hidden, false); assert.deepEqual(plain(store.snapshot().list.data.items), []);
  const writes = calls.filter(call => call.method); assert.deepEqual(writes, [{ path: '/favorites/hidden', method: 'DELETE', body: undefined }]);
});

test('old sort/page reads do not replace current query or hydrate membership from a different page', async () => {
  const earlier = deferred(); const current = deferred();
  const { createFavoritesStore } = moduleFor(async path => path.startsWith('/favorites/summary') ? summary(25)
    : path.includes('sort=recent') ? earlier.promise : current.promise);
  const store = createFavoritesStore(); store.setUser('A'); store.setListQuery(query); const oldRead = store.refresh();
  store.setListQuery({ page: 2, sort: 'price_desc' }); const newRead = store.refresh();
  current.resolve(list([unavailable('new')], 25, 2, 'price_desc')); await newRead;
  earlier.resolve(list([unavailable('old')], 25)); await oldRead;
  assert.equal(store.snapshot().list.query.sort, 'price_desc'); assert.equal(store.snapshot().list.data.pagination.page, 2);
  assert.equal(store.snapshot().membership.new, true); assert.equal(store.snapshot().membership.old, undefined);
});

test('older summary cannot overwrite the newer list count or membership when responses cross', async () => {
  const earlier = deferred(); const newer = deferred();
  const { createFavoritesStore } = moduleFor(async path => path.startsWith('/favorites/summary') ? earlier.promise : newer.promise);
  const store = createFavoritesStore(); store.setUser('A'); store.watchProduct('p'); store.setListQuery(query); const reading = store.refresh();
  newer.resolve(list([unavailable('p')], 5)); await tick(); assert.equal(store.snapshot().count, 5);
  earlier.resolve(summary(0)); await reading;
  assert.equal(store.snapshot().count, 5); assert.equal(store.snapshot().membership.p, true);
});

test('new visible cards supersede an older summary in one batch; removed cards need no further request', async () => {
  const earlier = deferred(); const newer = deferred(); const calls = [];
  const { createFavoritesStore } = moduleFor(async path => { calls.push(path); return calls.length === 1 ? earlier.promise : newer.promise; });
  const store = createFavoritesStore(); store.setUser('A'); store.watchProduct('p'); const oldRead = store.refresh();
  store.watchProduct('q'); store.watchProduct('r'); await tick();
  assert.equal(calls.length, 2); assert.equal(new URL(calls[1], 'https://market.example').searchParams.get('productIds'), 'p,q,r');
  const newRead = store.refresh(); newer.resolve(summary(1, ['r'])); await newRead;
  earlier.resolve(summary(90, ['p'])); await oldRead;
  assert.equal(store.snapshot().count, 1); assert.equal(store.snapshot().membership.p, false); assert.equal(store.snapshot().membership.r, true);
});

test('same-user invalidation refreshes visible state; foreign-user broadcast is ignored', async () => {
  let count = 1; let reads = 0;
  const { createFavoritesStore } = moduleFor(async () => { reads += 1; return summary(count, count ? ['p'] : []); });
  const store = createFavoritesStore(); store.setUser('A'); store.watchProduct('p'); await store.refresh();
  count = 0; store.invalidate('B'); await tick(); assert.equal(reads, 1); assert.equal(store.snapshot().count, 1);
  store.invalidate('A'); await tick(); assert.equal(reads, 2); assert.equal(store.snapshot().count, 0); assert.equal(store.snapshot().membership.p, false);
});

test('list query accepts four sorts and safe offsets; malformed, duplicate, and unsupported inputs fail', () => {
  const { parseFavoriteQuery, favoritesHref, favoriteLoginHref } = moduleFor(async () => {});
  for (const sort of ['recent', 'price_asc', 'price_desc', 'rating_desc']) assert.deepEqual(plain(parseFavoriteQuery(`?page=2&sort=${sort}`)), { page: 2, sort });
  assert.equal(parseFavoriteQuery('?page=100000000').page, 100000000);
  for (const search of ['?page=0', '?page=-1', '?page=1.5', '?page=1e3', '?page=9007199254740991', '?sort=newest', '?page=1&page=2', '?sort=recent&sort=price_asc', '?userId=foreign']) assert.throws(() => parseFavoriteQuery(search), undefined, search);
  assert.equal(favoritesHref({ page: 2, sort: 'rating_desc' }), '/favorites?page=2&sort=rating_desc');
  const location = { pathname: '/catalog/home', search: '?q=lamp&sale=1', hash: '#results' };
  assert.equal(new URL(favoriteLoginHref(location), 'https://market.example').searchParams.get('returnUrl'), '/catalog/home?q=lamp&sale=1#results');
});

test('guest heart returns to full current route and does not claim or perform an automatic save', () => {
  let destination = null; let writes = 0;
  const jsx = (type, props) => ({ type, props }); const location = { pathname: '/search', search: '?q=lamp&sale=1', hash: '#results' };
  const { favoriteLoginHref } = moduleFor(async () => {});
  const { FavoriteButton } = load('../src/favorites/button.tsx', {
    react: { useId: () => 'test-heart' }, 'react/jsx-runtime': { jsx, jsxs: jsx },
    'react-router-dom': { useLocation: () => location, useNavigate: () => value => { destination = value; } },
    'lucide-react': { Heart: 'heart', LoaderCircle: 'loader', RefreshCw: 'refresh', Trash2: 'trash' },
    '../auth': { useAuth: () => ({ status: 'anonymous', user: null }), errorMessage: String },
    './hooks': { useFavorite: () => ({ membership: {}, pending: {}, errors: {}, denied: false, status: 'idle' }), favoritesStore: { setFavorite() { writes += 1; } } },
    './state': { favoriteLoginHref }, './favorites.css': {},
  });
  const tree = FavoriteButton({ productId: 'p' }); const button = tree.props.children[0];
  assert.equal(button.props['aria-pressed'], undefined); assert.equal(button.props.disabled, false); button.props.onClick();
  assert.equal(new URL(destination, 'https://market.example').searchParams.get('returnUrl'), '/search?q=lamp&sale=1#results'); assert.equal(writes, 0);
});

test('unknown, pending, saved, and unavailable removal controls expose honest accessible states', () => {
  const jsx = (type, props) => ({ type, props }); let state = { membership: {}, pending: {}, errors: {}, denied: false, status: 'loading' }; const calls = [];
  const { FavoriteButton } = load('../src/favorites/button.tsx', {
    react: { useId: () => 'test-heart' }, 'react/jsx-runtime': { jsx, jsxs: jsx },
    'react-router-dom': { useLocation: () => ({ pathname: '/favorites', search: '', hash: '' }), useNavigate: () => () => {} },
    'lucide-react': { Heart: 'heart', LoaderCircle: 'loader', RefreshCw: 'refresh', Trash2: 'trash' },
    '../auth': { useAuth: () => ({ status: 'authenticated', user: { id: 'A', status: 'ACTIVE' } }), errorMessage: String },
    './hooks': { useFavorite: () => state, favoritesStore: { setFavorite: (id, present) => calls.push({ id, present }), refresh: () => {} } },
    './state': { favoriteLoginHref: () => '/login' }, './favorites.css': {},
  });
  let button = FavoriteButton({ productId: 'p' }).props.children[0]; assert.equal(button.props['aria-pressed'], undefined); assert.equal(button.props.disabled, true);
  state = { ...state, membership: { p: true }, status: 'ready' }; button = FavoriteButton({ productId: 'p' }).props.children[0];
  assert.equal(button.props['aria-pressed'], true); assert.equal(button.props.disabled, false);
  state = { ...state, pending: { p: true } }; button = FavoriteButton({ productId: 'p' }).props.children[0]; assert.equal(button.props.disabled, true); assert.equal(button.props['aria-busy'], true);
  state = { ...state, pending: {} }; button = FavoriteButton({ productId: 'p', removeOnly: true }).props.children[0]; button.props.onClick();
  assert.deepEqual(calls, [{ id: 'p', present: false }]);
});
