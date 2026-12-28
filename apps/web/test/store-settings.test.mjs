import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { test } from 'node:test';
import React from 'react';
import * as jsxRuntime from 'react/jsx-runtime';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';

class ApiError extends Error { constructor(status, code, message, details = []) { super(message); Object.assign(this, { status, code, details }); } }
function load(file, modules = {}) {
  const exports = {};
  runInNewContext(ts.transpileModule(readFileSync(new URL(file, import.meta.url), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText,
    { exports, URLSearchParams, require(name) { assert.ok(name in modules, `Unexpected dependency ${name}`); return modules[name]; } });
  return exports;
}
const plain = value => JSON.parse(JSON.stringify(value));
const client = load('../src/store-client.ts', { './auth': { ApiError } });
const state = load('../src/store-settings-state.ts', { './store-client': client });
const store = { id: 'store-A', name: 'Майстерня', slug: 'craft', shortDescription: 'Ручна робота', description: null, primaryCategoryId: null, lowStockThreshold: 3, logoMediaId: null, logoUrl: null, version: 7, status: 'ACTIVE', updatedAt: '2026-10-28T10:00:00Z' };

test('active store settings normalize bounded fields and preserve exact base version and media identity', () => {
  const draft = state.storeSettingsDraft(store); draft.name = ' Нова назва '; draft.slug = ' NEW-SHOP '; draft.description = ' '; draft.lowStockThreshold = '0'; draft.logoMediaId = '11111111-1111-4111-8111-111111111111';
  const input = state.storeSettingsInput(draft);
  assert.equal(input.name, 'Нова назва'); assert.equal(input.slug, 'new-shop'); assert.equal(input.description, null); assert.equal(input.lowStockThreshold, 0); assert.equal(input.expectedVersion, 7); assert.equal(input.logoMediaId, draft.logoMediaId); assert.ok(!('logoUrl' in input));
  for (const value of ['-1', '1.5', '01', ' 1', '1e2', '2147483648']) assert.throws(() => state.storeSettingsInput({ ...draft, lowStockThreshold: value }));
});

function nodes(tree) { if (Array.isArray(tree)) return tree.flatMap(nodes); return tree && typeof tree === 'object' ? [tree, ...nodes(tree.props?.children)] : []; }
test('active settings draft keeps edits and base version across background reads, then explicitly resets to fresh data', () => {
  const cells = []; let cursor = 0; let effects = []; const calls = [];
  const react = {
    useState(initial) { const index = cursor++; if (!(index in cells)) cells[index] = typeof initial === 'function' ? initial() : initial; return [cells[index], next => { cells[index] = typeof next === 'function' ? next(cells[index]) : next; }]; },
    useRef(initial) { const index = cursor++; return cells[index] ??= { current: initial }; },
    useEffect(effect) { effects.push(effect); },
  };
  const module = load('../src/store-settings.tsx', { react, 'react/jsx-runtime': jsxRuntime, 'react-router-dom': { Link: 'Link' }, './auth': { errorMessage: String }, './checkout/hooks': {}, './components': { Field: 'Field', Notice: 'Notice', Loading: 'Loading' }, './category-pages': { PublicCategorySelector: 'Category' }, './products/shared': {}, './storefront/media': { StoreMediaField: 'Media' }, './storefront/common': { useRetainedEditor: (_key, initial) => react.useState(initial) }, './store-settings-state': state });
  let props = { store, scope: 'owner-A:store-settings', action: { run: command => calls.push(command) }, resetToken: 0, disabled: false };
  const render = () => { cursor = 0; effects = []; const tree = module.StoreSettingsForm(props); effects.forEach(effect => effect()); return tree; };
  let tree = render(); nodes(tree).find(node => node.props?.id === 'settings-store-name').props.onChange({ target: { value: 'Моя чернетка' } });
  props = { ...props, store: { ...store, name: 'Інша вкладка', version: 8 } }; tree = render();
  assert.equal(nodes(tree).find(node => node.props?.id === 'settings-store-name').props.value, 'Моя чернетка'); tree.props.onSubmit({ preventDefault() {} });
  assert.equal(calls[0].body.expectedVersion, 7); assert.equal(calls[0].body.name, 'Моя чернетка');
  props = { ...props, disabled: true }; render().props.onSubmit({ preventDefault() {} }); assert.equal(calls.length, 1);
  props = { ...props, resetToken: 1, disabled: false }; render(); tree = render();
  assert.equal(nodes(tree).find(node => node.props?.id === 'settings-store-name').props.value, 'Інша вкладка'); tree.props.onSubmit({ preventDefault() {} }); assert.equal(calls[1].body.expectedVersion, 8);
  const media = nodes(tree).find(node => node.type === 'Media'); media.props.onChange({ mediaId: 'owned-upload', altText: 'Фото' }); tree = render(); tree.props.onSubmit({ preventDefault() {} }); assert.equal(calls[2].body.logoMediaId, 'owned-upload'); assert.deepEqual(Object.keys(plain(calls[2].body)).sort(), ['description', 'expectedVersion', 'logoMediaId', 'lowStockThreshold', 'name', 'primaryCategoryId', 'shortDescription', 'slug']);
});

test('blocked owners cannot mount the active settings reader or mutation form', () => {
  const children = ({ children }) => React.createElement('main', null, children);
  const module = load('../src/store-settings.tsx', { react: React, 'react/jsx-runtime': jsxRuntime, 'react-router-dom': { Link: ({ children }) => React.createElement('a', null, children) }, './auth': { useAuth: () => ({ status: 'authenticated', user: { id: 'A', status: 'BLOCKED' } }) }, './checkout/hooks': { usePrivateRead: () => assert.fail('Blocked settings read') }, './components': { Notice: children }, './category-pages': {}, './products/shared': {}, './storefront/media': {}, './storefront/common': { SellerFrame: children }, './store-settings-state': state });
  const html = renderToStaticMarkup(React.createElement(module.SellerStoreSettingsPage)); assert.match(html, /активному власнику/); assert.doesNotMatch(html, /<form/);
});
