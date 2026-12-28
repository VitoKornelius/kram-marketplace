import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { test } from 'node:test';
import ts from 'typescript';

const jsx = (type, props, key) => ({ type, props: props ?? {}, key });
const runtime = { jsx, jsxs: jsx, Fragment: 'fragment' };
const signedIn = (id = 'buyer', status = 'ACTIVE', role = 'USER') => ({ status: 'authenticated', user: { id, status, role } });
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
function load(file, dependencies, globals = {}) {
  const exports = {};
  runInNewContext(ts.transpileModule(readFileSync(new URL(file, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText, { exports, ...globals, require(name) { assert.ok(name in dependencies, `Unexpected dependency ${name} in ${file}`); return dependencies[name]; } });
  return exports;
}
const state = load('../src/navigation-state.ts', {});
function nodes(tree, visible = false) {
  if (tree == null || typeof tree !== 'object') return [];
  if (Array.isArray(tree)) return tree.flatMap(child => nodes(child, visible));
  if (visible && tree.props.hidden) return [];
  return [tree, ...nodes(tree.children, visible)];
}
function text(tree) {
  if (tree == null || typeof tree === 'boolean') return '';
  if (Array.isArray(tree)) return tree.map(text).join('');
  return typeof tree === 'object' ? text(tree.children) : String(tree);
}

// Real header + existing counter components, with deterministic hook commits,
// keyed unmounts, refs and focus/outside events. Browser layout is checked separately.
function header(initialAuth = signedIn()) {
  let auth = initialAuth, location = { key: 'initial', pathname: '/', search: '', hash: '' };
  let notificationCount = null, cart = { status: 'ready', data: { unitCount: 4 } };
  let favorites = { count: 3, denied: false }, comparison = { count: 2, denied: false };
  const instances = new Map(), types = new Map(), listeners = new Map(), pollers = new Map(), requests = [];
  let owner, cursor = 0, pending = [], dirty = false, seen, tree;
  const document = { activeElement: null,
    addEventListener(name, listener) { if (!listeners.has(name)) listeners.set(name, new Set()); listeners.get(name).add(listener); },
    removeEventListener(name, listener) { listeners.get(name)?.delete(listener); },
  };
  const react = {
    useState(initial) {
      const instance = owner, index = cursor++;
      if (!(index in instance.slots)) instance.slots[index] = { value: typeof initial === 'function' ? initial() : initial };
      return [instance.slots[index].value, next => {
        const value = typeof next === 'function' ? next(instance.slots[index].value) : next;
        if (!Object.is(value, instance.slots[index].value)) { instance.slots[index].value = value; dirty = true; }
      }];
    },
    useRef(initial) { const index = cursor++; return owner.slots[index] ??= { current: initial }; },
    useId() { const index = cursor++; return owner.slots[index] ??= `header-id-${instances.size}-${index}`; },
    useEffect(effect, dependencies) {
      const instance = owner, index = cursor++, previous = instance.slots[index];
      if (!previous || dependencies.some((value, n) => !Object.is(value, previous.dependencies[n]))) {
        const slot = { dependencies, cleanup: previous?.cleanup }; instance.slots[index] = slot;
        pending.push(() => { slot.cleanup?.(); slot.cleanup = effect(); });
      }
    },
  };
  const actor = () => auth.status === 'authenticated' ? `${auth.user.id}:${auth.user.status}:${auth.user.role}` : null;
  const authModule = { useAuth: () => auth, apiRequest(path) { const request = deferred(); requests.push({ path, ...request }); return request.promise; } };
  const chatHooks = { useChatActor: actor, useChatPolling(refresh, enabled) {
    const current = react.useRef(refresh); current.current = refresh; const identity = owner.identity;
    react.useEffect(() => { if (enabled) pollers.set(identity, current); return () => pollers.delete(identity); }, [enabled]);
  } };
  const notificationHooks = { useNotificationActor: actor, useNotifications: () => ({ general: { unread: notificationCount === null ? null : { total: notificationCount } }, admin: { unread: { total: 999 } } }) };
  const common = { react, 'react/jsx-runtime': runtime, 'react-router-dom': { Link: 'a', useLocation: () => location },
    'lucide-react': Object.fromEntries(['ChevronDown', 'Inbox', 'LayoutGrid', 'Store', 'UserRound', 'MessageCircle', 'Bell', 'Heart', 'Columns3', 'ShoppingBag'].map(icon => [icon, 'svg'])), '../auth': authModule };
  const chatHeader = load('../src/chat/header.tsx', { ...common, './hooks': chatHooks, './state': {}, './chat.css': {} });
  const Header = load('../src/site-header.tsx', { ...common, './auth': authModule,
    './platform-info': { usePlatformInfo: () => ({ marketplaceName: 'Крам' }) },
    './catalog/search': { CatalogSearch: () => jsx('form', { role: 'search', 'aria-label': 'Пошук товарів' }) },
    './cart/header': load('../src/cart/header.tsx', { ...common, './hooks': { useCart: () => cart }, './cart.css': {} }),
    './favorites/header': load('../src/favorites/header.tsx', { ...common, './hooks': { useFavorites: () => favorites }, './favorites.css': {} }),
    './comparison/header': load('../src/comparison/header.tsx', { ...common, './hooks': { useComparison: () => comparison }, './comparison.css': {} }),
    './chat/header': chatHeader, './chat/hooks': chatHooks,
    './notifications/header': load('../src/notifications/header.tsx', { ...common, './hooks': notificationHooks, './notifications.css': {} }),
    './notifications/hooks': notificationHooks, './navigation-state': state,
  }, { document }).SiteHeader;
  function walk(node, path) {
    if (node == null || typeof node === 'boolean') return null;
    if (Array.isArray(node)) return node.map((child, index) => walk(child, `${path}/${child?.key ?? index}`));
    if (typeof node !== 'object') return node;
    const keyed = `${path}:${node.key ?? ''}`;
    if (typeof node.type === 'function') {
      if (!types.has(node.type)) types.set(node.type, types.size);
      const identity = `${keyed}:component-${types.get(node.type)}`; seen.add(identity);
      if (!instances.has(identity)) instances.set(identity, { identity, slots: [] });
      owner = instances.get(identity); cursor = 0;
      return walk(node.type(node.props), `${identity}/render`);
    }
    const element = { type: node.type, props: node.props, children: walk(node.props.children, `${keyed}/children`) };
    element.contains = target => element === target || nodes(element.children).includes(target);
    element.focus = () => { document.activeElement = element; };
    if (node.props.ref) node.props.ref.current = element;
    return element;
  }
  function render(commit = true) {
    let attempts = 0;
    do {
      dirty = false; seen = new Set(); tree = walk(jsx(Header, {}), 'root');
      for (const [identity, instance] of instances) if (!seen.has(identity)) { for (const slot of instance.slots) slot?.cleanup?.(); instances.delete(identity); }
      if (!commit) break;
      const effects = pending; pending = []; for (const effect of effects) effect();
      assert.ok(++attempts < 25, 'render effects should settle');
    } while (dirty);
    return tree;
  }
  const find = predicate => nodes(tree, true).find(predicate);
  return {
    render, document, requests, listeners, pollers,
    all: () => nodes(tree, true),
    button: name => find(node => node.type === 'button' && node.props['aria-label']?.startsWith(name)),
    link: to => find(node => node.type === 'a' && node.props.to === to),
    panel: button => nodes(tree).find(node => node.props.id === button.props['aria-controls']),
    activate(button) { assert.equal(button.type, 'button'); assert.equal(button.props.type, 'button'); button.props.onClick(); render(); },
    escape() { let prevented = false; find(node => node.props.onKeyDown).props.onKeyDown({ key: 'Escape', preventDefault() { prevented = true; } }); render(); return prevented; },
    blur(button, target) { const root = nodes(tree).find(node => node.props.onBlur && node.contains(button)); root.props.onBlur({ currentTarget: root, relatedTarget: target }); render(); },
    outside(target = {}) { for (const listener of listeners.get('pointerdown') ?? []) listener({ target }); render(); },
    changeAuth(next) { auth = next; notificationCount = null; },
    navigate(next) { location = { ...location, ...next }; },
    setCounts(next) { if ('notifications' in next) notificationCount = next.notifications; if ('cart' in next) cart = next.cart; if ('favorites' in next) favorites = next.favorites; if ('comparison' in next) comparison = next.comparison; },
    poll() { return Promise.all([...pollers.values()].map(ref => ref.current())); },
  };
}

test('header keeps shopping/search direct and groups account routes without duplicate seller orders', () => {
  const view = header(); view.render();
  for (const route of ['/', '/catalog', '/stores', '/cart']) assert.ok(view.link(route), route);
  assert.ok(view.all().some(node => node.props.role === 'search'));
  assert.equal(view.link('/orders'), undefined);
  view.activate(view.button('Мій кабінет'));
  for (const route of ['/account', '/profile', '/favorites', '/compare', '/orders', '/returns', '/disputes', '/account/reviews', '/account/reports', '/seller']) assert.ok(view.link(route), route);
  assert.equal(view.link('/seller/orders'), undefined);
  assert.equal(view.link('/admin'), undefined);
  assert.equal(view.all().filter(node => node.props.role === 'menu' || node.props.role === 'menuitem').length, 0);
});

test('disclosures are exclusive; Escape restores trigger focus; outside and focus leave dismiss', () => {
  const view = header(); view.render();
  view.activate(view.button('Мій кабінет'));
  assert.equal(view.button('Мій кабінет').props['aria-expanded'], true);
  view.activate(view.button('Вхідні'));
  assert.equal(view.button('Мій кабінет').props['aria-expanded'], false);
  assert.equal(view.button('Вхідні').props['aria-expanded'], true);
  const inbox = view.button('Вхідні');
  view.blur(inbox, view.link('/notifications'));
  assert.equal(view.button('Вхідні').props['aria-expanded'], true, 'Tab within the disclosure keeps it open');
  assert.equal(view.escape(), true);
  assert.equal(view.document.activeElement.props['aria-label'], inbox.props['aria-label']);
  assert.equal(view.button('Вхідні').props['aria-expanded'], false);
  view.activate(view.button('Мій кабінет')); view.outside(view.link('/profile'));
  assert.equal(view.button('Мій кабінет').props['aria-expanded'], true, 'pointer inside must not dismiss before navigation');
  view.outside(); assert.equal(view.button('Мій кабінет').props['aria-expanded'], false);
  view.activate(view.button('Мій кабінет')); view.blur(view.button('Мій кабінет'), view.link('/cart'));
  assert.equal(view.button('Мій кабінет').props['aria-expanded'], false, 'Tab or Shift+Tab leaving dismisses');
  assert.equal(view.listeners.get('pointerdown').size, 0, 'dismiss removes document listener');
});

test('navigation and account/role/status changes hide the old disclosure before effects', () => {
  const view = header(signedIn('admin', 'ACTIVE', 'ADMIN')); view.render();
  view.activate(view.button('Мій кабінет')); assert.ok(view.link('/admin'));
  view.navigate({ pathname: '/catalog', key: 'next' }); view.render(false);
  assert.equal(view.button('Мій кабінет').props['aria-expanded'], false); view.render();
  view.activate(view.button('Мій кабінет'));
  view.changeAuth(signedIn('admin', 'BLOCKED', 'ADMIN')); view.render(false);
  assert.equal(view.button('Мій кабінет').props['aria-expanded'], false); view.render();
  view.activate(view.button('Мій кабінет')); assert.equal(view.link('/admin'), undefined);
  for (const route of ['/orders', '/returns', '/disputes']) assert.ok(view.link(route), 'paid-order routes remain reachable');
  view.changeAuth(signedIn('other')); view.render(false);
  assert.equal(view.button('Мій кабінет').props['aria-expanded'], false);
});

test('guest and loading account entries retain public shopping links and expose no workspace', () => {
  for (const status of ['anonymous', 'loading', 'unavailable']) {
    const view = header({ status, user: null }); view.render();
    assert.equal(view.button('Вхідні'), undefined);
    view.activate(view.button('Вхід і особисті розділи'));
    for (const route of ['/catalog', '/stores', '/cart', '/favorites', '/compare']) assert.ok(view.link(route), `${status}: ${route}`);
    assert.equal(view.link('/seller'), undefined); assert.equal(view.link('/admin'), undefined);
    if (status === 'loading') { assert.equal(view.link('/login'), undefined); assert.ok(view.all().some(node => node.props.role === 'status')); }
    else { assert.ok(view.link('/login')); assert.ok(view.link('/register')); }
    assert.equal(view.pollers.size, 0);
  }
});

test('one chat poll feeds hidden Inbox and both buyer/store scope plus personal notification count', async () => {
  const view = header(); view.render(); assert.equal(view.pollers.size, 1);
  assert.match(view.button('Вхідні').props['aria-label'], /уточнюється/);
  const request = view.poll(); assert.equal(view.requests.length, 1);
  view.requests[0].resolve({ buyer: 2, store: 4, total: 6 }); await request; view.render();
  assert.match(view.button('Вхідні').props['aria-label'], /уточнюється/, 'unknown notifications must not become zero');
  view.setCounts({ notifications: 3 }); view.render();
  assert.equal(view.button('Вхідні').props['aria-label'], 'Вхідні: 9 непрочитаних');
  view.activate(view.button('Вхідні'));
  assert.equal(view.link('/messages').props['aria-label'], 'Повідомлення покупця: 2 непрочитаних');
  assert.equal(view.link('/seller/messages').props['aria-label'], 'Повідомлення магазину: 4 непрочитаних');
  assert.equal(view.link('/notifications').props['aria-label'], 'Сповіщення: 3 непрочитаних');
  view.activate(view.button('Мій кабінет')); assert.equal(view.pollers.size, 1, 'opening/closing must not create a second poller');
  const failed = view.poll(); view.requests[1].reject(new Error('offline')); await failed; view.render();
  assert.match(view.button('Вхідні').props['aria-label'], /уточнюється/);
});

test('old-account unread responses cannot affect the new actor, including late errors', async () => {
  const view = header(signedIn('A')); view.render(); const oldRequest = view.poll();
  view.changeAuth(signedIn('B')); view.render(); const newRequest = view.poll();
  view.requests[1].resolve({ buyer: 0, store: 0, total: 0 }); await newRequest;
  view.setCounts({ notifications: 0 }); view.render(); assert.equal(view.button('Вхідні').props['aria-label'], 'Вхідні: 0 непрочитаних');
  view.requests[0].resolve({ buyer: 9, store: 10, total: 19 }); await oldRequest; view.render();
  assert.equal(view.button('Вхідні').props['aria-label'], 'Вхідні: 0 непрочитаних');
  const staleFailure = view.poll(); view.changeAuth(signedIn('C')); view.render(); const newest = view.poll();
  view.requests[3].resolve({ buyer: 1, store: 0, total: 1 }); await newest; view.setCounts({ notifications: 2 }); view.render();
  view.requests[2].reject(new Error('old forbidden')); await staleFailure; view.render();
  assert.equal(view.button('Вхідні').props['aria-label'], 'Вхідні: 3 непрочитаних'); assert.equal(view.pollers.size, 1);
});

test('existing cart/favorite/comparison counters retain unknown and blocked/denied semantics inside groups', () => {
  const view = header(); view.render(); view.activate(view.button('Мій кабінет'));
  assert.match(view.link('/cart').props['aria-label'], /4 шт/);
  assert.match(view.link('/favorites').props['aria-label'], /товарів — 3/);
  assert.match(view.link('/compare').props['aria-label'], /товарів — 2/);
  view.setCounts({ cart: { status: 'loading', data: null }, favorites: { count: 3, denied: true }, comparison: { count: 2, denied: true } }); view.render();
  assert.match(view.link('/cart').props['aria-label'], /уточнюється/); assert.match(view.link('/favorites').props['aria-label'], /уточнюється/);
  assert.equal(view.link('/compare').props['aria-label'], 'Порівняння');
  view.changeAuth(signedIn('buyer', 'BLOCKED')); view.render(); view.activate(view.button('Мій кабінет'));
  assert.equal(view.link('/cart').props['aria-label'], 'Кошик'); assert.equal(view.link('/favorites').props['aria-label'], 'Обране'); assert.equal(view.link('/compare').props['aria-label'], 'Порівняння');
  assert.equal(text(view.link('/cart')), 'Кошик'); assert.equal(text(view.link('/favorites')), 'Обране'); assert.equal(text(view.link('/compare')), 'Порівняння');
});

test('Inbox aggregate accepts true zero and rejects incomplete, inconsistent or unsafe totals', () => {
  const count = state.inboxUnreadCount;
  assert.equal(count({ buyer: 0, store: 0, total: 0 }, 0), 0);
  assert.equal(count({ buyer: 2, store: 5, total: 7 }, 3), 10);
  for (const [chat, notifications] of [[null, 0], [{ buyer: 0, store: 0, total: 0 }, null], [{ buyer: 2, store: 5, total: 0 }, 0], [{ buyer: -1, store: 1, total: 0 }, 0], [{ buyer: 0, store: 0, total: 0 }, NaN], [{ buyer: Number.MAX_SAFE_INTEGER, store: 0, total: Number.MAX_SAFE_INTEGER }, 1]]) assert.equal(count(chat, notifications), null);
});
