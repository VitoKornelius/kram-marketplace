import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { test } from 'node:test';
import ts from 'typescript';

const defer = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const tick = () => new Promise(resolve => setImmediate(resolve));
const signedIn = id => ({ status: 'authenticated', user: { id, status: 'ACTIVE', role: 'USER' } });

// Execute the actual component with deterministic hook commits so renders before
// passive effects and out-of-order network responses can be inspected separately.
function entry(initialAuth = signedIn('buyer')) {
  let auth = initialAuth, position = 0, pending = [];
  const slots = [], requests = [];
  const react = {
    useState(initial) {
      const index = position++;
      if (!slots[index]) slots[index] = { value: initial };
      return [slots[index].value, value => { slots[index].value = typeof value === 'function' ? value(slots[index].value) : value; }];
    },
    useEffect(effect, dependencies) {
      const index = position++, previous = slots[index];
      if (!previous || dependencies.some((value, n) => !Object.is(value, previous.dependencies[n]))) {
        slots[index] = { dependencies, cleanup: previous?.cleanup };
        pending.push(() => { slots[index].cleanup?.(); slots[index].cleanup = effect(); });
      }
    },
  };
  const modules = {
    react,
    'react/jsx-runtime': { jsx: (type, props) => ({ type, props }), jsxs: (type, props) => ({ type, props }) },
    'react-router-dom': { Link: 'a' },
    'lucide-react': { MessageCircle: 'svg' },
    '../auth': { useAuth: () => auth, apiRequest: path => { const request = defer(); requests.push({ path, ...request }); return request.promise; } },
    './hooks': { useChatActor: () => auth.status === 'authenticated' ? `${auth.user.id}:${auth.user.status}:${auth.user.role}` : null },
    './state': { chatHref: scope => scope === 'STORE' ? '/seller/messages' : '/messages' },
    './chat.css': {},
  };
  const exports = {};
  runInNewContext(ts.transpileModule(readFileSync(new URL('../src/chat/header.tsx', import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText, { exports, URLSearchParams, require(name) { assert.ok(name in modules, `Unexpected dependency ${name}`); return modules[name]; } });
  return {
    requests,
    authenticate(next) { auth = next; },
    render(props = { storeId: 'shop' }) { position = 0; return exports.ChatStartButton(props); },
    commit() { const effects = pending; pending = []; for (const effect of effects) effect(); },
  };
}

test('public chat entry waits for ownership and hides the owner of the target store', async () => {
  const view = entry(signedIn('owner'));
  assert.equal(view.render(), null); view.commit();
  assert.equal(view.requests[0].path, '/seller/store');
  view.requests[0].resolve({ store: { id: 'shop' } }); await tick();
  assert.equal(view.render(), null);
});

for (const store of [null, { id: 'another-shop' }]) test(`public chat entry allows buyer with ${store ? 'another store' : 'no store'}`, async () => {
  const view = entry();
  assert.equal(view.render(), null); view.commit();
  view.requests[0].resolve({ store }); await tick();
  const link = view.render();
  assert.equal(link.type, 'a');
  assert.equal(link.props.to, '/messages?storeId=shop');
});

test('account switch masks established ownership before effects and ignores old pending responses', async () => {
  const view = entry(signedIn('A'));
  view.render(); view.commit(); view.requests[0].resolve({ store: null }); await tick();
  assert.ok(view.render());
  view.authenticate(signedIn('B'));
  assert.equal(view.render(), null, 'previous account result must be hidden before effects commit');
  view.commit();
  view.authenticate(signedIn('C'));
  assert.equal(view.render(), null); view.commit();
  view.requests[2].resolve({ store: { id: 'shop' } }); await tick();
  assert.equal(view.render(), null);
  view.requests[1].resolve({ store: null }); await tick();
  assert.equal(view.render(), null, 'late previous-account response must not expose the self-chat link');
});

test('switching the target store masks the old result and requires fresh ownership', async () => {
  const view = entry();
  view.render(); view.commit(); view.requests[0].resolve({ store: { id: 'owned-shop' } }); await tick();
  assert.ok(view.render());
  assert.equal(view.render({ storeId: 'owned-shop' }), null); view.commit();
  view.requests[1].resolve({ store: { id: 'owned-shop' } }); await tick();
  assert.equal(view.render({ storeId: 'owned-shop' }), null);
});

test('guest chat entry preserves product context through login without ownership request', () => {
  const view = entry({ status: 'anonymous', user: null });
  const link = view.render({ storeId: 'shop', productId: 'product' }); view.commit();
  assert.equal(view.requests.length, 0);
  const login = new URL(link.props.to, 'https://marketplace.test');
  assert.equal(login.pathname, '/login');
  assert.equal(login.searchParams.get('returnUrl'), '/messages?storeId=shop&productId=product');
});

test('failed ownership lookup keeps public action unavailable; order context avoids that lookup', async () => {
  const view = entry();
  view.render(); view.commit(); view.requests[0].reject(new Error('network')); await tick();
  assert.equal(view.render(), null);
  const order = view.render({ storeId: 'shop', storeOrderId: 'order' }); view.commit();
  assert.equal(order.props.to, '/messages?storeId=shop&storeOrderId=order');
  assert.equal(view.requests.length, 1);
});
