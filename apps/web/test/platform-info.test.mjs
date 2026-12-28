import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { test } from 'node:test';
import React from 'react';
import * as jsxRuntime from 'react/jsx-runtime';
import ts from 'typescript';

function load(file, modules = {}, environment = {}) {
  const exports = {};
  const source = readFileSync(new URL(file, import.meta.url), 'utf8');
  runInNewContext(ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText,
    { exports, require(name) { assert.ok(name in modules, `Unexpected dependency ${name}`); return modules[name]; }, ...environment });
  return exports;
}
const state = load('../src/platform-info-state.ts');
const info = maintenanceMode => ({ marketplaceName: 'Крам', supportEmail: 'support@example.invalid', maintenanceMode });
const tick = () => new Promise(resolve => setImmediate(resolve));

test('public platform projection requires a boolean and excludes admin details', () => {
  for (const enabled of [true, false]) {
    const projected = state.publicPlatformInfo({ ...info(enabled), reason: 'PRIVATE REASON', updatedBy: { email: 'private@example.invalid' }, version: 9 });
    assert.deepEqual(JSON.parse(JSON.stringify(projected)), info(enabled));
  }
  for (const value of [null, undefined, 'true', 'false', 0, 1, {}, []]) assert.throws(() => state.publicPlatformInfo(info(value)));
  assert.equal(state.defaultPlatformInfo.maintenanceMode, false);
});

test('public maintenance refresh recovers live, ignores stale responses and keeps an enabled notice on failure', async () => {
  const slots = []; const effects = []; const handlers = new Map(); let cursor = 0; let first = true; let timer;
  const react = { ...React,
    useState(initial) { const at = cursor++; if (!(at in slots)) slots[at] = initial; return [slots[at], next => { slots[at] = typeof next === 'function' ? next(slots[at]) : next; }]; },
    useRef(initial) { const at = cursor++; return slots[at] ??= { current: initial }; },
    useCallback: value => value,
    useEffect(effect) { if (first) effects.push(effect); },
  };
  const events = { addEventListener: (name, handler) => handlers.set(name, handler), removeEventListener: name => handlers.delete(name) };
  let result = info(false); let fail = false; let delayed;
  const pending = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
  const provider = load('../src/platform-info.tsx', { react, 'react/jsx-runtime': jsxRuntime, './platform-info-state': state }, {
    AbortController, navigator: { onLine: true }, document: { ...events, visibilityState: 'visible' },
    window: { ...events, setTimeout, clearTimeout, setInterval(fn, delay) { assert.equal(delay, 30_000); timer = fn; return 1; }, clearInterval() { timer = null; } },
    fetch: async () => { if (delayed) { const waiting = delayed; delayed = null; return waiting.promise; } if (fail) throw new Error('Offline'); return { ok: true, json: async () => ({ data: result }) }; },
  });
  const render = () => { cursor = 0; return provider.PlatformInfoProvider({ children: null }).props.value; };
  render(); first = false; const cleanups = effects.map(effect => effect()); await tick();
  assert.equal(render().maintenanceMode, false);
  result = info(true); timer(); await tick(); assert.equal(render().maintenanceMode, true);
  fail = true; await render().refresh(); assert.equal(render().maintenanceMode, true); assert.equal(render().unavailable, true);
  fail = false; const older = pending(); delayed = older; const oldRefresh = render().refresh();
  result = info(false); await render().refresh(); older.resolve({ ok: true, json: async () => ({ data: info(true) }) }); await oldRefresh;
  assert.equal(render().maintenanceMode, false); assert.equal(render().unavailable, false);
  result = info(true); handlers.get('focus')(); await tick(); assert.equal(render().maintenanceMode, true);
  cleanups.forEach(cleanup => cleanup?.()); assert.equal(timer, null); assert.equal(handlers.size, 0);
});
