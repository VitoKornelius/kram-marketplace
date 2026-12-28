import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { test } from 'node:test';
import ts from 'typescript';

class ApiError extends Error { constructor(status, code, message = code) { super(message); this.status = status; this.code = code; } }
const plain = value => JSON.parse(JSON.stringify(value));
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const tick = () => new Promise(resolve => setImmediate(resolve));
function load(path, dependencies = {}) {
  const exports = {};
  runInNewContext(ts.transpileModule(readFileSync(new URL(path, import.meta.url), 'utf8'), { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX,
  } }).outputText, { exports, URLSearchParams, queueMicrotask,
    require: name => { assert.ok(name in dependencies, `Unexpected dependency ${name}`); return dependencies[name]; },
  });
  return exports;
}
const moduleFor = apiRequest => load('../src/comparison/state.ts', { '../auth': { ApiError, apiRequest, safeReturnUrl: value => value } });
const membership = (productId = 'p', selectedVariantId = null, categoryId = 'c') => ({ productId, selectedVariantId, categoryId });
const row = (productId = 'p', selectedVariantId = null, product = null) => ({ productId, selectedVariantId, position: 0, addedAt: '2026-10-26T12:00:00Z', state: product ? 'PUBLIC' : 'UNAVAILABLE', product });
const detail = (items = [], categoryId = 'c') => ({ categoryId, category: null, unavailable: true, count: items.length, totalCount: items.length, items, attributes: [] });
const index = (count = 0, categoryId = 'c') => ({ count, lists: count ? [{ categoryId, category: null, unavailable: true, count }] : [] });
const summary = (items = []) => ({ count: items.length, items });
function responder({ items = [], details = detail(), count = items.length } = {}) {
  return async path => path === '/comparisons' ? index(count) : path.startsWith('/comparisons/summary') ? summary(items) : details;
}

test('visible comparison buttons deduplicate membership reads and split requests at 100 products', async () => {
  const calls = []; const { createComparisonStore } = moduleFor(async path => {
    if (path === '/comparisons') return index(205);
    const ids = new URL(path, 'https://example.test').searchParams.get('productIds').split(','); calls.push(ids);
    return summary(ids.filter(id => Number(id.slice(1)) % 2 === 0).map(id => membership(id)));
  });
  const store = createComparisonStore(); store.setUser('A');
  for (let i = 0; i < 205; i += 1) { store.watchProduct(`p${i}`); store.watchProduct(`p${i}`); }
  assert.equal(store.snapshot().membership.p0, undefined); await store.refresh();
  assert.deepEqual(calls.map(ids => ids.length), [100, 100, 5]); assert.equal(new Set(calls.flat()).size, 205);
  assert.equal(store.snapshot().membership.p204.productId, 'p204'); assert.equal(store.snapshot().membership.p203, null); assert.equal(store.snapshot().count, 205);
});

test('post-write GETs replace count, index, detail and explicit selection; receipt fields are never trusted', async () => {
  const write = deferred(); const reads = deferred(); const calls = []; let changed = false;
  const { createComparisonStore } = moduleFor(async (path, method, body) => {
    calls.push({ path, method, body });
    if (method) { changed = true; return write.promise; }
    if (changed) await reads.promise;
    return responder({ items: [membership('p', changed ? 'new' : 'old')], details: detail([row('p', changed ? 'new' : 'old')]) })(path);
  });
  const store = createComparisonStore(); store.setUser('A'); store.watchProduct('p'); store.setPage('c'); await store.refresh();
  const operation = store.run({ kind: 'replace', categoryId: 'c', productId: 'p', selectedVariantId: 'new', expectedSelectedVariantId: 'old' });
  assert.equal(await store.run({ kind: 'clear', categoryId: 'c' }), false); assert.equal(store.snapshot().count, null);
  write.resolve({ count: 999, changed: true }); await tick(); assert.equal(store.snapshot().count, null);
  reads.resolve(); assert.equal(await operation, true);
  assert.equal(store.snapshot().count, 1); assert.equal(store.snapshot().detail.items[0].selectedVariantId, 'new');
  assert.equal(store.snapshot().membership.p.selectedVariantId, 'new');
  assert.deepEqual(plain(calls.filter(call => call.method)), [{ path: '/comparisons/c/items/p', method: 'PATCH', body: { selectedVariantId: 'new', expectedSelectedVariantId: 'old' } }]);
});

test('older refresh cannot overwrite a later mutation reconciliation', async () => {
  const stale = deferred(); let read = 0; let changed = false;
  const { createComparisonStore } = moduleFor(async (path, method) => {
    if (method) { changed = true; return { count: 300 }; }
    if (path === '/comparisons' && ++read === 2) return stale.promise;
    return responder({ items: changed ? [membership()] : [] })(path);
  });
  const store = createComparisonStore(); store.setUser('A'); store.watchProduct('p'); await store.refresh();
  const earlier = store.refresh(true); await store.run({ kind: 'add', categoryId: 'c', productId: 'p', selectedVariantId: null });
  stale.resolve(index(99)); await earlier;
  assert.equal(store.snapshot().count, 1); assert.equal(store.snapshot().membership.p.productId, 'p');
});

test('read and write responses from a previous account are discarded, and render-time selectors mask private state', async () => {
  const readA = deferred(); const writeA = deferred(); let readingA = true; const publications = [];
  const { createComparisonStore, comparisonForUser, emptyComparisonState } = moduleFor(async (path, method) => {
    if (method) return writeA.promise;
    if (readingA && path === '/comparisons') return readA.promise;
    return responder({ items: [membership('b')] })(path);
  });
  const store = createComparisonStore(user => publications.push(user)); store.setUser('A'); store.watchProduct('a');
  const oldRead = store.refresh(); const oldWrite = store.run({ kind: 'remove', categoryId: 'c', productId: 'a' });
  const privateState = { ...store.snapshot(), detail: detail([row('secret')]), membership: { secret: membership('secret') }, count: 1 };
  assert.equal(comparisonForUser(privateState, 'A'), privateState);
  assert.equal(comparisonForUser(privateState, 'B'), emptyComparisonState); assert.equal(comparisonForUser(privateState, null), emptyComparisonState);
  store.setUser(null); assert.equal(store.snapshot().detail, null); assert.equal(store.snapshot().count, null);
  readingA = false; store.setUser('B'); store.watchProduct('b'); await store.refresh();
  readA.resolve(index(80)); writeA.resolve({ count: 90 }); await Promise.all([oldRead, oldWrite]);
  assert.equal(store.snapshot().userId, 'B'); assert.equal(store.snapshot().count, 1); assert.equal(store.snapshot().membership.a, null);
  assert.equal(store.snapshot().membership.b.productId, 'b'); assert.deepEqual(publications, []);
});

test('blocked or expired account clears every private field and stops further calls', async () => {
  for (const error of [new ApiError(401, 'AUTH_REQUIRED'), new ApiError(403, 'ACCOUNT_BLOCKED')]) {
    let denied = false; let calls = 0;
    const { createComparisonStore } = moduleFor(async (path, method) => { calls += 1; if (method || denied) { denied = true; throw error; } return responder({ items: [membership()] })(path); });
    const store = createComparisonStore(); store.setUser('A'); store.watchProduct('p'); await store.refresh();
    await store.run({ kind: 'remove', categoryId: 'c', productId: 'p' });
    const state = store.snapshot(); assert.equal(state.denied, true); assert.equal(state.detail, null); assert.equal(state.index, null);
    assert.equal(state.count, null); assert.deepEqual(plain(state.membership), {}); assert.equal(state.operationError, null);
    const before = calls; await store.refresh(true); await store.run({ kind: 'clear', categoryId: 'c' }); assert.equal(calls, before);
  }
});

test('ambiguous failure reconciles by GET only; offline reads leave unknown membership until explicit refresh', async () => {
  let writes = 0; let offline = false;
  const { createComparisonStore } = moduleFor(async (path, method) => {
    if (method) { writes += 1; offline = true; throw new ApiError(0, 'NETWORK_ERROR'); }
    if (offline) throw new ApiError(0, 'NETWORK_ERROR');
    return responder({ items: writes ? [membership()] : [] })(path);
  });
  const store = createComparisonStore(); store.setUser('A'); store.watchProduct('p'); await store.refresh();
  assert.equal(await store.run({ kind: 'add', categoryId: 'c', productId: 'p', selectedVariantId: null }), false);
  assert.equal(store.snapshot().membership.p, undefined); assert.equal(store.snapshot().count, null); assert.equal(store.snapshot().status, 'error');
  assert.equal(store.snapshot().operationError.code, 'NETWORK_ERROR'); offline = false; await store.refresh(true);
  assert.equal(store.snapshot().membership.p.productId, 'p'); assert.equal(writes, 1);
});

test('CAS conflict refreshes selected variant but never retries PATCH with a changed expected value', async () => {
  let changed = false; const writes = [];
  const { createComparisonStore } = moduleFor(async (path, method, body) => {
    if (method) { writes.push(body); changed = true; throw new ApiError(409, 'COMPARISON_SELECTION_CHANGED'); }
    return responder({ items: [membership('p', changed ? 'other-tab' : 'old')] })(path);
  });
  const store = createComparisonStore(); store.setUser('A'); store.watchProduct('p'); await store.refresh();
  await store.run({ kind: 'replace', categoryId: 'c', productId: 'p', selectedVariantId: 'new', expectedSelectedVariantId: 'old' });
  assert.deepEqual(plain(writes), [{ selectedVariantId: 'new', expectedSelectedVariantId: 'old' }]);
  assert.equal(store.snapshot().membership.p.selectedVariantId, 'other-tab'); assert.equal(store.snapshot().operationError.code, 'COMPARISON_SELECTION_CHANGED');
});

test('switching categories discards a late old detail response', async () => {
  const oldDetail = deferred(); const { createComparisonStore } = moduleFor(async path => path === '/comparisons' ? index(1)
    : path.startsWith('/comparisons/summary') ? summary() : path.endsWith('/old') ? oldDetail.promise : detail([row('new')], 'new'));
  const store = createComparisonStore(); store.setUser('A'); store.setPage('old'); const earlier = store.refresh(); await tick();
  store.setPage('new'); await store.refresh(); oldDetail.resolve(detail([row('old')], 'old')); await earlier;
  assert.equal(store.snapshot().categoryId, 'new'); assert.equal(store.snapshot().detail.items[0].productId, 'new'); assert.equal(store.snapshot().membership.old, undefined);
});

test('last hidden row removal and clear tolerate category disappearance while keeping other categories', async () => {
  for (const kind of ['remove', 'clear']) {
    let removed = false; const writes = [];
    const { createComparisonStore } = moduleFor(async (path, method, body) => {
      if (method) { removed = true; writes.push({ path, method, body }); return { count: 999 }; }
      if (path === '/comparisons') return removed ? index(1, 'other') : { count: 2, lists: [...index(1).lists, ...index(1, 'other').lists] };
      if (path.startsWith('/comparisons/summary')) return summary(removed ? [] : [membership('hidden')]);
      if (removed) throw new ApiError(404, 'NOT_FOUND'); return detail([row('hidden')]);
    });
    const store = createComparisonStore(); store.setUser('A'); store.watchProduct('hidden'); store.setPage('c'); await store.refresh();
    await store.run({ kind, categoryId: 'c', productId: 'hidden' });
    assert.equal(store.snapshot().status, 'ready'); assert.equal(store.snapshot().detail, null); assert.equal(store.snapshot().count, 1);
    assert.equal(store.snapshot().index.lists[0].categoryId, 'other'); assert.equal(store.snapshot().membership.hidden, null);
    assert.deepEqual(writes, [{ path: kind === 'clear' ? '/comparisons/c' : '/comparisons/c/items/hidden', method: 'DELETE', body: undefined }]);
  }
});

test('same-user cross-tab invalidation refreshes while a foreign account notification is ignored', async () => {
  let count = 1; let reads = 0; const { createComparisonStore } = moduleFor(async path => { reads += 1; return responder({ count })(path); });
  const store = createComparisonStore(); store.setUser('A'); await store.refresh(); const baseline = reads;
  count = 0; store.invalidate('B'); await tick(); assert.equal(reads, baseline);
  store.invalidate('A'); await tick(); assert.equal(store.snapshot().count, 0); assert.equal(reads, baseline + 2);
});

test('differences use canonical values, keep false/zero distinct from missing, ignore hidden columns and normalize multiselect order', () => {
  const { differentAttributes } = moduleFor(async () => {});
  const attributes = [
    ['equal', 'same', 'same', 'different'], ['missing', null, null, 'hidden'], ['false', false, null, null],
    ['zero', '0', null, null], ['multi', ['b', 'a'], ['a', 'b'], ['c']], ['optionIds', 'id1', 'id2', null],
  ].map(([id, a, b, hidden]) => ({ id, values: { a: { value: a, displayValue: 'label' }, b: { value: b, displayValue: 'label' }, hidden: { value: hidden } } }));
  const items = [row('a', null, {}), row('b', null, {}), row('hidden')];
  assert.deepEqual(plain(differentAttributes(attributes, items).map(attribute => attribute.id)), ['false', 'zero', 'optionIds']);
  assert.equal(differentAttributes(attributes, [items[0], items[2]]).length, 0);
});

test('category query is strict and login returns to path, query and fragment without mutation instructions', () => {
  const { parseComparisonCategory, comparisonHref, comparisonLoginHref } = moduleFor(async () => {});
  const category = 'A1234567-1234-1234-1234-123456789ABC';
  assert.equal(parseComparisonCategory(''), null); assert.equal(parseComparisonCategory(`?categoryId=${category}`), category.toLowerCase());
  for (const query of ['?categoryId=', '?categoryId=foreign', `?categoryId=${category}&categoryId=${category}`, '?userId=A']) assert.throws(() => parseComparisonCategory(query));
  assert.equal(comparisonHref('c'), '/compare?categoryId=c');
  const location = { pathname: '/search', search: '?q=lamp', hash: '#results' };
  assert.equal(new URL(comparisonLoginHref(location), 'https://example.test').searchParams.get('returnUrl'), '/search?q=lamp#results');
});

function buttonHarness() {
  const calls = []; const destinations = [];
  let auth = { status: 'authenticated', user: { id: 'A', status: 'ACTIVE' } };
  let state = { ...moduleFor(async () => {}).emptyComparisonState, userId: 'A', status: 'ready', membership: { p: null } };
  const jsx = (type, props) => ({ type, props }); const helpers = moduleFor(async () => {});
  const { ComparisonButton } = load('../src/comparison/button.tsx', {
    react: { useId: () => 'comparison' }, 'react/jsx-runtime': { jsx, jsxs: jsx }, 'lucide-react': { Columns3: 'icon', Check: 'check' },
    'react-router-dom': { useLocation: () => ({ pathname: '/search', search: '?q=lamp', hash: '#results' }), useNavigate: () => href => destinations.push(href) },
    '../auth': { useAuth: () => auth, errorMessage: String }, './state': helpers, './comparison.css': {},
    './hooks': { useComparisonProduct: () => state, comparisonStore: { run: action => calls.push(plain(action)), refresh: () => calls.push('GET') } },
  });
  return { calls, destinations, setState: next => { state = { ...state, ...next }; }, setAuth: next => { auth = next; },
    button: (props = {}) => ComparisonButton({ productId: 'p', categoryId: 'c', hasVariants: true, ...props }).props.children[0] };
}
test('variant card with no explicit selection navigates to product, saved card to comparison, explicit different choice uses CAS', () => {
  const harness = buttonHarness(); harness.button().props.onClick(); assert.deepEqual(harness.destinations, ['/products/p']); assert.deepEqual(harness.calls, []);
  harness.button({ selectedVariantId: null }).props.onClick(); assert.equal(harness.calls.length, 0);
  harness.button({ selectedVariantId: 'chosen' }).props.onClick();
  assert.deepEqual(harness.calls[0], { kind: 'add', productId: 'p', categoryId: 'c', selectedVariantId: 'chosen' });
  harness.setState({ membership: { p: membership('p', 'saved') } }); harness.button().props.onClick();
  assert.equal(harness.destinations.at(-1), '/compare?categoryId=c');
  assert.equal(harness.button().props.children[0].type, 'check');
  assert.equal(harness.button().props.children[1].props.children, 'У порівнянні');
  assert.match(harness.button().props['aria-label'], /відкрити порівняння/);
  harness.button({ selectedVariantId: 'new' }).props.onClick();
  assert.deepEqual(harness.calls[1], { kind: 'replace', productId: 'p', categoryId: 'c', selectedVariantId: 'new', expectedSelectedVariantId: 'saved' });
  harness.button({ selectedVariantId: 'saved' }).props.onClick(); assert.equal(harness.calls.length, 2);
});
test('simple item always sends null, guest returns to full route, and pending/unknown/blocked controls cannot write', () => {
  const harness = buttonHarness(); harness.button({ hasVariants: false, selectedVariantId: 'ignored' }).props.onClick(); assert.equal(harness.calls[0].selectedVariantId, null);
  harness.setAuth({ status: 'anonymous', user: null }); harness.button().props.onClick();
  assert.equal(new URL(harness.destinations.at(-1), 'https://example.test').searchParams.get('returnUrl'), '/search?q=lamp#results'); assert.equal(harness.calls.length, 1);
  harness.setAuth({ status: 'authenticated', user: { id: 'A', status: 'ACTIVE' } });
  harness.setState({ membership: {}, status: 'loading' }); assert.equal(harness.button().props.disabled, true);
  harness.setState({ status: 'error' }); harness.button().props.onClick(); assert.equal(harness.calls.at(-1), 'GET');
  harness.setState({ status: 'ready', membership: { p: null }, pending: true }); assert.equal(harness.button().props.disabled, true);
  harness.setState({ pending: false, denied: true }); assert.equal(harness.button().props.disabled, true);
});

function pageHarness(data, differences = false) {
  const actions = []; const jsx = (type, props) => ({ type, props });
  const { ComparisonPage } = load('../src/comparison/pages.tsx', {
    react: { useEffect() {}, useId: () => 'variant', useState: initial => [typeof initial === 'boolean' ? differences : initial, () => {}] },
    'react/jsx-runtime': { jsx, jsxs: jsx, Fragment: 'fragment' },
    'react-router-dom': { Link: 'link', useLocation: () => ({ pathname: '/compare', search: '', hash: '' }) },
    'lucide-react': { Columns3: 'icon', ImageOff: 'image-off' },
    '../auth': { useAuth: () => ({ status: 'authenticated', user: { id: 'A', status: 'ACTIVE' } }), errorMessage: String },
    '../components': { Notice: 'notice', Loading: 'loading' }, '../favorites': { FavoriteButton: 'favorite' }, '../cart': { AddToCart: 'cart' },
    '../products/money': { formatMoney: value => `money:${value}` }, './comparison.css': {}, './state': moduleFor(async () => {}),
    './hooks': { useComparison: () => ({ status: 'ready', categoryId: 'c', detail: data, index: index(data.items.length), count: data.items.length }), comparisonStore: { run: action => actions.push(plain(action)) } },
  });
  const walk = node => {
    if (node === null || node === undefined || typeof node === 'boolean') return [];
    if (Array.isArray(node)) return node.flatMap(walk);
    if (typeof node !== 'object') return [node];
    if (typeof node.type === 'function') return walk(node.type(node.props));
    return [node, ...walk(node.props?.children)];
  };
  const nodes = walk(ComparisonPage()); return { nodes, actions, text: nodes.filter(node => typeof node === 'string').join(' ') };
}

test('public variant column passes exact selection and available quantity to Cart, replacement keeps CAS, hidden column has removal only', () => {
  const product = { id: 'p', categoryId: 'c', name: 'Public lamp', slug: 'lamp', hasVariants: true, image: null,
    store: { id: 's', name: 'Store', slug: 'store', rating: null, reviewCount: 0 }, rating: 0, reviewCount: 1,
    effectivePriceMinor: '999', regularPriceMinor: '1200', discountPercent: 16, sku: 'CHOSEN', stockQuantity: 3, availability: 'IN_STOCK',
    selectedVariant: { id: 'v', options: [{ name: 'Color', value: 'Blue' }] }, variants: [{ id: 'v', label: 'Blue' }, { id: 'w', label: 'White' }] };
  const data = { ...detail([row('p', 'v', product), row('hidden', 'secret-variant')]), unavailable: false };
  const rendered = pageHarness(data); const cart = rendered.nodes.find(node => node?.type === 'cart');
  assert.deepEqual(plain(cart.props), { productId: 'p', variantId: 'v', available: true, availableQuantity: 3, compact: true });
  assert.equal(rendered.nodes.filter(node => node?.type === 'favorite').length, 1); assert.equal(rendered.nodes.filter(node => node?.type === 'cart').length, 1);
  assert.equal(rendered.text.includes('secret-variant'), false);
  const select = rendered.nodes.find(node => node?.type === 'select'); assert.equal(select.props.value, 'v'); select.props.onChange({ target: { value: 'w' } });
  assert.deepEqual(rendered.actions[0], { kind: 'replace', categoryId: 'c', productId: 'p', selectedVariantId: 'w', expectedSelectedVariantId: 'v' });
  const hiddenRemove = rendered.nodes.find(node => node?.type === 'button' && node.props['aria-label'] === 'Видалити недоступний товар з порівняння'); hiddenRemove.props.onClick();
  assert.deepEqual(rendered.actions[1], { kind: 'remove', categoryId: 'c', productId: 'hidden' });
  const region = rendered.nodes.find(node => node?.props?.className === 'comparison-scroll'); assert.equal(region.props.tabIndex, 0); assert.equal(region.props.role, 'region');
  const modes = rendered.nodes.filter(node => node?.type === 'button' && typeof node.props['aria-pressed'] === 'boolean');
  assert.deepEqual(modes.map(node => [node.props.children, node.props['aria-pressed']]), [['Усі характеристики', true], ['Тільки відмінності', false]]);
});

test('retired selection leaves selector unchosen and Cart disabled while active replacement options remain available', () => {
  const product = { id: 'p', categoryId: 'c', name: 'Lamp', hasVariants: true, image: null,
    store: { slug: 'store', name: 'Store', rating: null, reviewCount: 0 }, rating: null, reviewCount: 0,
    selectedVariant: null, variants: [{ id: 'replacement', label: 'Blue', availability: 'OUT_OF_STOCK' }],
    effectivePriceMinor: null, regularPriceMinor: null, discountPercent: null, sku: null, stockQuantity: null, availability: 'UNAVAILABLE' };
  const data = detail([{ ...row('p', 'retired', product), state: 'VARIANT_UNAVAILABLE' }]);
  const rendered = pageHarness(data); const selector = rendered.nodes.find(node => node?.type === 'select');
  assert.equal(selector.props.value, ''); assert.equal(selector.props.disabled, false);
  assert.equal(rendered.nodes.find(node => node?.type === 'cart').props.available, false);
  assert.ok(rendered.nodes.some(node => node?.type === 'option' && node.props.value === 'replacement'));
  selector.props.onChange({ target: { value: 'replacement' } }); assert.equal(rendered.actions[0].expectedSelectedVariantId, 'retired');
  assert.equal(rendered.actions[0].selectedVariantId, 'replacement');
});
