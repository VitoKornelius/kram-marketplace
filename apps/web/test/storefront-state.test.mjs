import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import ts from 'typescript';
function load(relative, modules = {}) {
  const exports = {};
  const source = readFileSync(new URL(relative, import.meta.url), 'utf8');
  runInNewContext(ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText,
    { exports, URLSearchParams, TextEncoder, Blob, crypto: { randomUUID }, require: name => { if (!(name in modules)) throw new Error(`Unexpected dependency: ${name}`); return modules[name]; } });
  return exports;
}
const state = load('../src/builder/state.ts');
const plain = value => JSON.parse(JSON.stringify(value));
const uuid = number => `abcdef00-0000-4000-8000-${String(number).padStart(12, '0')}`;
function design() {
  return { id: uuid(1), storeId: uuid(2), versionNumber: 4, revision: 3, configVersion: 1, status: 'DRAFT', template: 'CLASSIC', createdAt: '2026-10-23T00:00:00Z', publishedAt: null,
    globalConfig: { displayName: 'Магазин', shortDescription: 'Справжні речі', logoMediaId: uuid(3), primaryColor: '#245443', secondaryColor: '#F0F4EF', font: 'SYSTEM', buttonStyle: 'ROUNDED', header: { showSearch: true, menu: [{ label: 'Головна', target: { type: 'STORE_PAGE', page: 'HOME' } }, { label: 'Каталог', target: { type: 'STORE_PAGE', page: 'CATALOG' } }] }, announcement: { enabled: true, text: 'Вітаємо', target: null }, footer: { text: 'Наш магазин' } },
    sections: Object.keys(state.sectionLabels).map((type, i) => state.newSection(type, uuid(10 + i), i)) };
}
test('template switch preserves every global setting and all eight sections without mutating the draft', () => {
  const before = design(); before.sections[2].isVisible = false;
  const after = state.switchTemplate(before, 'MODERN');
  assert.equal(after.template, 'MODERN'); assert.equal(before.template, 'CLASSIC');
  assert.deepEqual(plain(after.globalConfig), plain(before.globalConfig)); assert.deepEqual(plain(after.sections), plain(before.sections));
  assert.equal(after.sections.length, 8); assert.equal(after.sections[2].isVisible, false);
});
test('keyboard reorder preserves identities and hidden state and sends dense array positions', () => {
  const value = design(); value.sections[0].isVisible = false;
  const reordered = state.positionSections(state.moveItem(value.sections, 0, 5));
  assert.equal(reordered[5].id, value.sections[0].id); assert.equal(reordered[5].isVisible, false);
  assert.deepEqual(plain(reordered.map(item => item.position)), [0, 1, 2, 3, 4, 5, 6, 7]);
  assert.equal(value.sections[0].position, 0); assert.equal(value.sections[0].id, uuid(10));
  assert.deepEqual(plain(state.moveItem(value.sections, -1, 1)), plain(value.sections));
});
test('full save payload excludes server identity and carries the exact draft revision', () => {
  const value = design(); const document = state.designDocument(value);
  assert.deepEqual(Object.keys(document).sort(), ['configVersion', 'expectedRevision', 'globalConfig', 'sections', 'template']);
  assert.equal(document.expectedRevision, 3); assert.equal(document.configVersion, 1);
  const newer = { ...value, revision: 20 };
  assert.equal(state.designFingerprint(value), state.designFingerprint(newer));
  assert.notEqual(state.designFingerprint(value), state.designFingerprint(state.switchTemplate(value, 'MODERN')));
});
test('conflict merge preserves unsaved content while requiring the same draft and store', () => {
  const local = design(); local.globalConfig.displayName = 'Мої правки';
  const server = { ...design(), revision: 8 };
  const merged = state.mergeDesignEdits(local, server);
  assert.equal(merged.revision, 8); assert.equal(merged.globalConfig.displayName, 'Мої правки'); assert.equal(local.revision, 3);
  for (const current of [{ ...server, id: uuid(99) }, { ...server, storeId: uuid(99) }, { ...server, status: 'PUBLISHED' }]) assert.throws(() => state.mergeDesignEdits(local, current));
});
test('local preview never fabricates cards or reviews and uses protected media paths', () => {
  const value = design(); const store = { id: value.storeId, name: 'Магазин', slug: 'my-store', shortDescription: null, rating: null, reviewCount: 0 };
  value.sections[0].isVisible = false;
  const result = state.localPreview(value, store, null, []);
  assert.equal(result.sections.length, 7); assert.ok(result.design.globalConfig.logo.url.endsWith('/private'));
  assert.equal('logoMediaId' in result.design.globalConfig, false);
  assert.ok(result.sections.every(section => section.products.length === 0 && section.reviews.reviewCount === 0 && section.reviews.rating === null));
  assert.equal(result.design.globalConfig.header.menu[1].href, '/store/my-store/catalog');
  assert.equal(state.targetHref({ type: 'COLLECTION', id: uuid(75) }, 'my-store', []), null);
});
test('changing a featured collection never displays stale products from the old source', () => {
  const base = design(); const featured = base.sections.find(section => section.type === 'FEATURED_PRODUCTS');
  featured.config.source = { type: 'COLLECTION', collectionId: uuid(60) };
  const local = structuredClone(base); local.sections.find(section => section.id === featured.id).config.source.collectionId = uuid(61);
  const store = { id: base.storeId, name: 'Магазин', slug: 'my-store', shortDescription: null, rating: null, reviewCount: 0 };
  const saved = { sections: [{ ...featured, products: [{ id: uuid(70) }], collections: [] }] };
  const result = state.localPreview(local, store, saved, [], base);
  assert.equal(result.sections.find(section => section.id === featured.id).products.length, 0);
});
class ApiError extends Error { constructor(status, code, message = code) { super(message); this.status = status; this.code = code; this.details = []; } }
test('uncertain save keeps its original full snapshot and key after later auth or limiter failures', async () => {
  const calls = []; let attempts = 0;
  const client = load('../src/products/client.ts', { '../auth': { ApiError, apiRequest: async (path, method, body, headers) => { calls.push({ path, method, body: structuredClone(body), headers }); attempts += 1; if (attempts === 1) throw new ApiError(503, 'DATABASE_UNAVAILABLE'); if (attempts === 2) throw new ApiError(401, 'UNAUTHORIZED'); if (attempts === 3) throw new ApiError(429, 'RATE_LIMITED'); return { id: uuid(1), revision: 4 }; } } });
  const scope = `storefront:actor-a:${uuid(2)}:design:${uuid(1)}`; const operation = client.getProductOperation(scope);
  const body = state.designDocument(design()); const snapshot = structuredClone(body);
  await assert.rejects(operation.run({ path: `/seller/store/designs/${uuid(1)}`, method: 'PATCH', body, label: 'Збереження' }));
  body.globalConfig.displayName = 'Пізніша зміна'; body.sections.reverse();
  assert.equal(operation.reconcile(), false); assert.equal(client.getProductOperation(scope), operation);
  await assert.rejects(operation.retry()); assert.equal(operation.snapshot().phase, 'uncertain');
  await assert.rejects(operation.retry()); assert.equal(operation.snapshot().phase, 'uncertain');
  await operation.retry(); assert.equal(operation.snapshot().phase, 'confirmed');
  assert.equal(new Set(calls.map(call => call.headers['Idempotency-Key'])).size, 1);
  for (const call of calls) assert.deepEqual(plain(call.body), plain(snapshot));
  assert.notEqual(client.getProductOperation(scope.replace('actor-a', 'actor-b')), operation);
});
test('uncertain upload retains the same binary object across SPA reattachment and forbidden retry', async () => {
  const calls = []; let attempts = 0;
  const client = load('../src/products/client.ts', { '../auth': { ApiError, apiRequest: async (path, method, body, headers) => { calls.push({ body, headers }); attempts += 1; if (attempts === 1) throw new ApiError(0, 'NETWORK_ERROR'); if (attempts === 2) throw new ApiError(403, 'FORBIDDEN'); return { upload: { id: uuid(80) } }; } } });
  const scope = `storefront:actor:${uuid(2)}:collection:${uuid(6)}:cover:upload`; const file = new Blob(['image bytes'], { type: 'image/png' });
  await assert.rejects(client.getProductOperation(scope).run({ path: '/seller/store/uploads', method: 'POST', body: file, kind: 'upload', label: 'Фото' }));
  const reattached = client.getProductOperation(scope); await assert.rejects(reattached.retry()); assert.equal(reattached.snapshot().phase, 'uncertain');
  await reattached.retry(); assert.equal(reattached.snapshot().phase, 'confirmed');
  assert.ok(calls.every(call => call.body === file)); assert.equal(new Set(calls.map(call => call.headers['Idempotency-Key'])).size, 1);
});

test('successful save advances the baseline without reopening a conflict for stale parent data', () => {
  const parent = design(); const saved = { ...design(), revision: parent.revision + 1 };
  assert.equal(state.isNewerDesignSnapshot(parent, saved), false);
  assert.equal(state.isNewerDesignSnapshot(saved, saved), false);
  assert.equal(state.isNewerDesignSnapshot({ ...saved, revision: saved.revision + 1 }, saved), true);
  assert.equal(state.isNewerDesignSnapshot({ ...saved, id: uuid(90), revision: 100 }, saved), false);
  assert.equal(state.isNewerDesignSnapshot({ ...saved, storeId: uuid(90), revision: 100 }, saved), false);
  assert.equal(state.isNewerDesignSnapshot({ ...saved, status: 'PUBLISHED', revision: 100 }, saved), false);
});

test('document replacement waits for all uploads to resolve and apply, preserving their destination', () => {
  for (const phase of ['idle', 'conflict', 'error']) {
    assert.equal(state.canReplaceEditorDocument(phase, true), false, `${phase}: unresolved image must preserve the old document`);
    assert.equal(state.canReplaceEditorDocument(phase, false), true, `${phase}: resolved image permits explicit recovery`);
  }
  for (const phase of ['pending', 'uncertain', 'confirmed']) {
    assert.equal(state.canReplaceEditorDocument(phase, false), false, `${phase}: unresolved or unapplied document operation`);
    assert.equal(state.canReplaceEditorDocument(phase, true), false);
  }
});

test('collection-only menu, banner, announcement and featured links survive without a collection-list section', () => {
  const base = design(); base.sections = base.sections.filter(section => section.type !== 'COLLECTION_LIST');
  const hero = base.sections.find(section => section.type === 'HERO');
  const featured = base.sections.find(section => section.type === 'FEATURED_PRODUCTS');
  hero.config.button = { label: 'Сезонна добірка', target: { type: 'COLLECTION', id: uuid(51) } };
  featured.config.source = { type: 'COLLECTION', collectionId: uuid(52) };
  base.globalConfig.announcement.target = { type: 'COLLECTION', id: uuid(53) };
  base.globalConfig.header.menu.push({ label: 'Подарунки', target: { type: 'COLLECTION', id: uuid(54) } });
  const store = { id: base.storeId, name: 'Магазин', slug: 'my-store', shortDescription: null, rating: null, reviewCount: 0 };
  const saved = state.localPreview(base, store, null, []);
  saved.warnings = [];
  saved.design.globalConfig.header.menu.push({ label: 'Подарунки', href: '/store/my-store/collections/gifts' });
  saved.design.globalConfig.announcement.href = '/store/my-store/collections/weekend';
  saved.sections.find(section => section.id === hero.id).config.button = { label: 'Сезонна добірка', href: '/store/my-store/collections/season' };
  saved.sections.find(section => section.id === featured.id).showAllHref = '/store/my-store/collections/highlights';
  const local = structuredClone(base);
  local.globalConfig.header.menu = state.moveItem(local.globalConfig.header.menu, 2, 0);
  local.globalConfig.header.menu[0].label = 'Ідеї подарунків';
  local.sections.find(section => section.id === hero.id).config.button.label = 'Переглянути сезон';
  const preview = state.localPreview(local, store, saved, [], base);
  assert.equal(preview.design.globalConfig.header.menu[0].href, '/store/my-store/collections/gifts');
  assert.equal(preview.design.globalConfig.header.menu[0].label, 'Ідеї подарунків');
  assert.equal(preview.design.globalConfig.announcement.href, '/store/my-store/collections/weekend');
  assert.equal(preview.sections.find(section => section.id === hero.id).config.button.href, '/store/my-store/collections/season');
  assert.equal(preview.sections.find(section => section.id === featured.id).showAllHref, '/store/my-store/collections/highlights');
  local.sections.find(section => section.id === hero.id).config.button.target.id = uuid(99);
  assert.equal(state.localPreview(local, store, saved, [], base).sections.find(section => section.id === hero.id).config.button, null);
});

test('filtered duplicate menu labels preserve the available server entry without assigning an unsafe ID association', () => {
  const base = design(); base.sections = base.sections.filter(section => section.type !== 'COLLECTION_LIST');
  base.globalConfig.header.menu.push({ label: 'Добірка', target: { type: 'COLLECTION', id: uuid(51) } }, { label: 'Добірка', target: { type: 'COLLECTION', id: uuid(52) } });
  const store = { id: base.storeId, name: 'Магазин', slug: 'my-store', shortDescription: null, rating: null, reviewCount: 0 };
  const saved = state.localPreview(base, store, null, []); saved.warnings = [];
  saved.design.globalConfig.header.menu.push({ label: 'Добірка', href: '/store/my-store/collections/only-one-visible' });
  const links = state.savedCollectionLinks(saved, base);
  assert.equal(links.has(uuid(51)), false); assert.equal(links.has(uuid(52)), false);
  const local = structuredClone(base); local.globalConfig.displayName = 'Нова назва';
  const preview = state.localPreview(local, store, saved, [], base);
  assert.deepEqual(plain(preview.design.globalConfig.header.menu), plain(saved.design.globalConfig.header.menu));
  assert.equal(preview.design.globalConfig.header.menu.filter(item => item.href === '/store/my-store/collections/only-one-visible').length, 1);
  const edited = structuredClone(local); edited.revision += 1;
  edited.globalConfig.header.menu[2].label = 'Прихована колекція';
  edited.globalConfig.header.menu[3].label = 'Доступна добірка';
  const afterSave = structuredClone(saved);
  afterSave.design.globalConfig.displayName = edited.globalConfig.displayName;
  afterSave.design.globalConfig.header.menu[2].label = 'Доступна добірка';
  const paired = state.pairSavedPreview(edited, edited, afterSave);
  const updated = state.localPreview(edited, store, paired.storefront, [], paired.document);
  assert.deepEqual(plain(updated.design.globalConfig.header.menu), plain(afterSave.design.globalConfig.header.menu));
  assert.equal(updated.design.globalConfig.header.menu[2].label, 'Доступна добірка');
});

test('source B cannot consume source A hydration while reload is pending or failed', () => {
  const a = design(); const featuredA = a.sections.find(section => section.type === 'FEATURED_PRODUCTS');
  featuredA.config.source = { type: 'COLLECTION', collectionId: uuid(61) };
  const store = { id: a.storeId, name: 'Магазин', slug: 'my-store', shortDescription: null, rating: null, reviewCount: 0 };
  const projectionA = state.localPreview(a, store, null, []); projectionA.warnings = [];
  projectionA.sections.find(section => section.id === featuredA.id).products = [{ id: uuid(71) }];
  const snapshotA = state.pairSavedPreview(a, a, projectionA);
  assert.equal(state.previewForDocument(snapshotA, a), snapshotA);
  const b = structuredClone(a); b.revision += 1;
  b.sections.find(section => section.id === featuredA.id).config.source.collectionId = uuid(62);
  const usableDuringReload = state.previewForDocument(snapshotA, b);
  assert.equal(usableDuringReload, null);
  const pending = state.localPreview(b, store, usableDuringReload?.storefront ?? null, [], usableDuringReload?.document ?? null);
  assert.equal(pending.sections.find(section => section.id === featuredA.id).products.length, 0);
  // A failed reload leaves no replacement snapshot; the same guard stays closed.
  assert.equal(state.previewForDocument(snapshotA, b), null);
  const projectionB = state.localPreview(b, store, null, []); projectionB.warnings = [];
  projectionB.sections.find(section => section.id === featuredA.id).products = [{ id: uuid(72) }];
  const snapshotB = state.pairSavedPreview(b, b, projectionB);
  const complete = state.localPreview(b, store, snapshotB.storefront, [], snapshotB.document);
  assert.equal(complete.sections.find(section => section.id === featuredA.id).products[0].id, uuid(72));
  assert.equal(state.previewForDocument(snapshotA, b), null, 'late A response remains unusable');
  assert.throws(() => state.pairSavedPreview(b, { ...b, revision: b.revision + 1 }, projectionB));
  assert.throws(() => state.pairSavedPreview(b, { ...b, storeId: uuid(99) }, projectionB));
  assert.throws(() => state.pairSavedPreview(b, b, { ...projectionB, design: { ...projectionB.design, id: uuid(99) } }));
});

test('preview version-conflict recovery can adopt the read server baseline while preserving local edits', () => {
  const base = design(); const local = structuredClone(base); local.globalConfig.displayName = 'Незбережена назва';
  const current = structuredClone(base); current.revision += 1; current.globalConfig.footer.text = 'Оновлення з іншої вкладки';
  const store = { id: current.storeId, name: 'Магазин', slug: 'my-store', shortDescription: null, rating: null, reviewCount: 0 };
  const hydrated = state.localPreview(current, store, null, []); hydrated.warnings = [];
  assert.throws(() => state.pairSavedPreview(base, current, hydrated));
  const recoveredLocal = state.mergeDesignEdits(local, current);
  assert.equal(recoveredLocal.globalConfig.displayName, 'Незбережена назва');
  assert.equal(recoveredLocal.revision, current.revision);
  const recoveredPreview = state.pairSavedPreview(current, current, hydrated);
  assert.equal(state.previewForDocument(recoveredPreview, current), recoveredPreview);
  assert.equal(state.designFingerprint(recoveredLocal) === state.designFingerprint(current), false);
});
