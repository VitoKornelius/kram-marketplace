import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { test } from 'node:test';
import ts from 'typescript';

function load(relative, modules = {}) {
  const source = readFileSync(new URL(relative, import.meta.url), 'utf8'); const exports = {};
  runInNewContext(ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText,
    { exports, URLSearchParams, TextEncoder, require: name => { if (!(name in modules)) throw new Error(`Unexpected dependency: ${name}`); return modules[name]; } });
  return exports;
}
const money = load('../src/products/money.ts');
const { parseCatalogState, serializeCatalogState, catalogHref, categoryHref, clearCatalogFilters, validateSchemaFilters, filterableAttributes, normalizeDecimal, priceInputToMinor } = load('../src/catalog/state.ts', { '../products/money': money });
const plain = value => JSON.parse(JSON.stringify(value));
const id = number => `abcdef00-0000-4000-8000-${String(number).padStart(12, '0')}`;
const categoryId = id(1), storeId = id(2), collectionId = id(3), selectId = id(4), numberId = id(5), boolId = id(6), textId = id(7), optionOne = id(8), optionTwo = id(9);
const make = values => new URLSearchParams(values).toString();
const schema = {
  category: { id: categoryId, isLeaf: true },
  attributes: [
    { id: selectId, name: 'Бренд', type: 'SELECT', filterable: true, options: [{ id: optionOne, label: 'Lenovo' }, { id: optionTwo, label: 'ASUS' }] },
    { id: numberId, name: 'Вага', type: 'NUMBER', filterable: true, options: [] },
    { id: boolId, name: 'Підсвічування', type: 'BOOLEAN', filterable: true, options: [] },
    { id: textId, name: 'Модель', type: 'TEXT', filterable: true, options: [] },
  ],
};

test('query normalization and sort defaults are exact; page size cannot be supplied', () => {
  assert.equal(parseCatalogState('').sort, 'newest');
  const query = parseCatalogState(make({ q: '  НоУтБук   Lenovo\n ', page: '3' }));
  assert.equal(query.q, 'ноутбук lenovo'); assert.equal(query.sort, 'relevance'); assert.equal(query.page, 3);
  assert.equal(parseCatalogState(make({ q: '   ' })).q, null);
  assert.throws(() => parseCatalogState('sort=relevance'));
  for (const search of ['sort=rating', 'rating=4', 'pageSize=24', 'q[x]=a', 'q[]=a', 'page=0', 'page=01', 'page=100001', 'page=1e2', 'page=-1', 'page=1.5']) assert.throws(() => parseCatalogState(search), undefined, search);
  assert.equal(parseCatalogState('page=100000').page, 100000);
});

test('unknown, repeated, nested and damaged bookmarked state is rejected rather than broadened', () => {
  for (const search of ['q=a&q=b', 'sort=newest&sort=newest', 'sale=true&sale=false', 'q=%zz', 'q=%E0%A4%A', 'inStock=1', 'sale=', 'q[term]=a', 'priceToMinor[]=3', 'q=%00', '&q=a', 'q=a&', 'q=a&&sort=newest', 'q']) assert.throws(() => parseCatalogState(search), undefined, search);
  assert.throws(() => parseCatalogState(make({ q: 'x'.repeat(201) })));
  assert.throws(() => parseCatalogState(`q=${'x'.repeat(16385)}`));
  assert.throws(() => parseCatalogState(`categoryId=bad`));
  assert.throws(() => parseCatalogState(make({ collectionId })));
});

test('money round trips exact bigint maximum and zero; invalid minor-unit notation is rejected', () => {
  const query = parseCatalogState('priceFromMinor=0&priceToMinor=9223372036854775807');
  assert.equal(query.priceFromMinor, '0'); assert.equal(query.priceToMinor, '9223372036854775807');
  assert.equal(priceInputToMinor('92233720368547758,07'), '9223372036854775807');
  assert.equal(priceInputToMinor('0,01'), '1'); assert.equal(priceInputToMinor(''), null);
  assert.equal(priceInputToMinor('0'), '0'); assert.equal(priceInputToMinor('0001,50'), '150');
  for (const search of ['priceFromMinor=01', 'priceFromMinor=-1', 'priceFromMinor=1.0', 'priceFromMinor=1e2', 'priceToMinor=9223372036854775808', 'priceFromMinor=2&priceToMinor=1', 'priceFromMinor=']) assert.throws(() => parseCatalogState(search), undefined, search);
  assert.throws(() => priceInputToMinor('92233720368547758.08'));
});

test('category paths and wrapper scope require matching explicit identities', () => {
  const parsed = parseCatalogState(make({ q: 'ноутбук', [`attr[${selectId}]`]: optionOne }), categoryId, { storeId, collectionId });
  assert.equal(parsed.categoryId, categoryId); assert.equal(parsed.storeId, storeId); assert.equal(parsed.collectionId, collectionId);
  assert.throws(() => parseCatalogState(make({ categoryId: id(40) }), categoryId));
  assert.throws(() => parseCatalogState(make({ storeId: id(40) }), null, { storeId }));
  assert.throws(() => parseCatalogState(make({ collectionId: id(40) }), null, { storeId, collectionId }));
  assert.throws(() => parseCatalogState(make({ [`attr[${selectId}]`]: optionOne })));
});

test('selection groups are sorted and normalized without dropping boolean false or decimal precision', () => {
  const query = parseCatalogState(make({ categoryId: categoryId.toUpperCase(), [`bool[${boolId}]`]: 'false', [`max[${numberId}]`]: '99999999999999999999.9999999999', [`min[${numberId}]`]: '-000.0100', [`attr[${selectId.toUpperCase()}]`]: `${optionTwo.toUpperCase()},${optionOne.toUpperCase()}` }));
  assert.deepEqual(plain(query.attributes), [
    { attributeId: selectId, kind: 'options', optionIds: [optionOne, optionTwo] },
    { attributeId: numberId, kind: 'number', min: '-0.01', max: '99999999999999999999.9999999999' },
    { attributeId: boolId, kind: 'boolean', value: false },
  ]);
  const serialized = serializeCatalogState(query);
  assert.deepEqual(plain(parseCatalogState(serialized)), plain(query));
  assert.ok(serialized.includes('false')); validateSchemaFilters(query, schema);
});

test('numeric ranges compare exact scaled integers including negatives and values beyond safe Number', () => {
  assert.equal(normalizeDecimal('-000.000'), '0'); assert.equal(normalizeDecimal('001.2300'), '1.23');
  assert.throws(() => parseCatalogState(make({ categoryId, [`min[${numberId}]`]: '9007199254740992.0000000002', [`max[${numberId}]`]: '9007199254740992.0000000001' })));
  assert.throws(() => parseCatalogState(make({ categoryId, [`min[${numberId}]`]: '-0.1', [`max[${numberId}]`]: '-0.2' })));
  const query = parseCatalogState(make({ categoryId, [`min[${numberId}]`]: '-0.2', [`max[${numberId}]`]: '-0.1' }));
  assert.equal(query.attributes[0].min, '-0.2');
  for (const value of ['1e3', '+2', '1,2', '.2', '1.', '1.12345678901', '123456789012345678901', '']) assert.throws(() => normalizeDecimal(value), undefined, value);
});

test('attribute duplicates, mixed kinds and excessive groups or options fail atomically', () => {
  const base = `categoryId=${categoryId}`;
  for (const suffix of [
    `attr[${selectId}]=${optionOne},${optionOne}`,
    `attr[${selectId}]=`,
    `attr[${selectId}]=${optionOne}&bool[${selectId}]=true`,
    `min[${numberId}]=1&min[${numberId}]=2`,
    `min[${numberId.toUpperCase()}]=1&min[${numberId}]=2`,
    `bool[${boolId}]=yes`,
    `attr[${selectId}][x]=${optionOne}`,
  ]) assert.throws(() => parseCatalogState(`${base}&${suffix}`), undefined, suffix);
  assert.throws(() => parseCatalogState(`${base}&attr[${selectId}]=${Array.from({ length: 51 }, (_, i) => id(100 + i)).join(',')}`));
  assert.throws(() => parseCatalogState(`${base}&${Array.from({ length: 33 }, (_, i) => `bool[${id(100 + i)}]=false`).join('&')}`));
});

test('schema validates leaf membership, filterable status, typed facets and active option ownership', () => {
  const selected = parseCatalogState(make({ categoryId, [`attr[${selectId}]`]: optionOne }));
  validateSchemaFilters(selected, schema);
  assert.throws(() => validateSchemaFilters(selected, null));
  assert.throws(() => validateSchemaFilters(selected, { ...schema, category: { ...schema.category, isLeaf: false } }));
  assert.throws(() => validateSchemaFilters(selected, { ...schema, category: { ...schema.category, id: id(60) } }));
  assert.throws(() => validateSchemaFilters(selected, { ...schema, attributes: schema.attributes.map(attribute => ({ ...attribute, filterable: false })) }));
  assert.throws(() => validateSchemaFilters(selected, { ...schema, attributes: schema.attributes.map(attribute => ({ ...attribute, status: 'INACTIVE' })) }));
  assert.throws(() => validateSchemaFilters(selected, { ...schema, attributes: schema.attributes.map(attribute => ({ ...attribute, options: attribute.options.map(option => ({ ...option, isActive: false })) })) }));
  for (const filters of [{ [`attr[${selectId}]`]: id(70) }, { [`bool[${selectId}]`]: 'false' }, { [`min[${boolId}]`]: '0' }, { [`attr[${textId}]`]: optionOne }, { [`bool[${id(70)}]`]: 'false' }]) {
    assert.throws(() => validateSchemaFilters(parseCatalogState(make({ categoryId, ...filters })), schema));
  }
  assert.deepEqual(plain(filterableAttributes(schema).map(attribute => attribute.id)), [selectId, numberId, boolId, textId]);
});

test('URL state restores after refresh or history traversal without losing minor units or scope', () => {
  const initial = parseCatalogState(make({ categoryId, storeId, collectionId, q: 'Lenovo', priceFromMinor: '0', priceToMinor: '4000000', inStock: 'true', sale: 'true', page: '3', sort: 'price_asc', [`attr[${selectId}]`]: `${optionTwo},${optionOne}`, [`bool[${boolId}]`]: 'false' }));
  const url = catalogHref('/catalog/electronics/laptops', initial);
  assert.equal(url.includes('categoryId'), false);
  const restored = parseCatalogState(url.slice(url.indexOf('?')), categoryId);
  assert.deepEqual(plain(restored), plain(initial));
  const next = { ...restored, page: 4 }; const nextUrl = catalogHref('/search', next);
  assert.deepEqual(plain(parseCatalogState(nextUrl.slice(nextUrl.indexOf('?')))), plain(next));
  assert.equal(parseCatalogState(url.slice(url.indexOf('?')), categoryId).page, 3);
});

test('clearing filters resets page and preserves search, category, store, collection and sorting', () => {
  const initial = parseCatalogState(make({ categoryId, storeId, collectionId, q: 'Lenovo', priceToMinor: '4000000', inStock: 'true', sale: 'true', page: '3', sort: 'price_desc', [`bool[${boolId}]`]: 'false' }));
  const cleared = clearCatalogFilters(initial);
  assert.equal(cleared.page, 1); assert.equal(cleared.attributes.length, 0); assert.equal(cleared.priceToMinor, null); assert.equal(cleared.inStock, false); assert.equal(cleared.sale, false);
  for (const key of ['q', 'categoryId', 'storeId', 'collectionId', 'sort']) assert.equal(cleared[key], initial[key]);
  assert.equal(initial.page, 3); assert.equal(initial.attributes.length, 1);
});

test('category navigation clears only category-specific facets and page while preserving universal filters', () => {
  const initial = parseCatalogState(make({ categoryId, storeId, collectionId, q: 'Lenovo', priceToMinor: '4000000', inStock: 'true', page: '3', [`bool[${boolId}]`]: 'false' }));
  const destination = categoryHref('electronics/new-laptops', initial);
  assert.ok(destination.startsWith('/catalog/electronics/new-laptops?'));
  const parsed = parseCatalogState(destination.slice(destination.indexOf('?')), id(80));
  assert.equal(parsed.categoryId, id(80)); assert.equal(parsed.page, 1); assert.equal(parsed.attributes.length, 0);
  for (const key of ['q', 'storeId', 'collectionId', 'priceToMinor', 'inStock']) assert.equal(parsed[key], initial[key]);
  const all = categoryHref(null, initial);
  assert.equal(parseCatalogState(all.slice(all.indexOf('?'))).categoryId, null);
});

test('store route adapters reject injected scope and retain route on every filter/category/page change', () => {
  const { parseStoreCatalogState, scopedCategoryHref } = load('../src/catalog/state.ts', { '../products/money': money });
  for (const path of ['/store/my-shop/catalog', '/store/my-shop/collections/summer']) {
    const query = parseStoreCatalogState(make({ categoryId, q: 'сумка', priceToMinor: '500000', page: '3', [`bool[${boolId}]`]: 'false' }));
    assert.equal(query.storeId, null); assert.equal(query.collectionId, null);
    const changed = scopedCategoryHref(path, id(88), query); assert.ok(changed.startsWith(`${path}?`));
    const parsed = parseStoreCatalogState(changed.slice(changed.indexOf('?')));
    assert.equal(parsed.categoryId, id(88)); assert.equal(parsed.page, 1); assert.equal(parsed.attributes.length, 0); assert.equal(parsed.priceToMinor, '500000');
    for (const next of [clearCatalogFilters(query), { ...query, page: 4 }, { ...query, sort: 'price_desc', page: 1 }]) {
      const href = catalogHref(path, next); assert.ok(href.startsWith(path)); assert.deepEqual(plain(parseStoreCatalogState(href.slice(href.indexOf('?')))), plain(next));
    }
    const scoped = catalogHref(path, { ...query, storeId, collectionId }); assert.equal(scoped.includes('storeId'), false); assert.equal(scoped.includes('collectionId'), false);
  }
  assert.throws(() => parseStoreCatalogState(make({ storeId })));
  assert.throws(() => parseStoreCatalogState(make({ collectionId })));
  assert.throws(() => parseStoreCatalogState(make({ storeId, collectionId })));
});

test('text filters normalize, round trip, validate their type and reject invalid input', () => {
  const query = parseCatalogState(make({ categoryId, [`text[${textId}]`]: '  БаВовна   100%  ' }));
  assert.deepEqual(plain(query.attributes), [{ attributeId: textId, kind: 'text', value: 'бавовна 100%' }]);
  assert.deepEqual(plain(parseCatalogState(serializeCatalogState(query))), plain(query));
  validateSchemaFilters(query, schema);
  assert.throws(() => validateSchemaFilters(parseCatalogState(make({ categoryId, [`text[${boolId}]`]: 'так' })), schema));
  for (const value of ['', ' '.repeat(3), 'x'.repeat(201), '\0']) assert.throws(() => parseCatalogState(make({ categoryId, [`text[${textId}]`]: value })));
  assert.throws(() => parseCatalogState(make({ categoryId, [`text[${textId}]`]: 'x', [`min[${textId}]`]: '0' })));
});
