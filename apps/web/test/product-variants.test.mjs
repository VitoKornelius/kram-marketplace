import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { test } from 'node:test';
import ts from 'typescript';
const source = readFileSync(new URL('../src/products/variant-logic.ts', import.meta.url), 'utf8');
const exports = {};
runInNewContext(ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText, { exports });
const { changeSelection, valueCanFollow, selectedCombination, variantPricing } = exports;
const options = [
  { id: 'color', name: 'Колір', position: 0, values: [{ id: 'black', label: 'Black' }, { id: 'blue', label: 'Blue' }] },
  { id: 'storage', name: 'Пам’ять', position: 1, values: [{ id: '256', label: '256 GB' }, { id: '512', label: '512 GB' }] },
];
const variants = [
  { id: 'black256', optionValueIds: ['black', '256'], isActive: true, stockQuantity: 3 },
  { id: 'black512', optionValueIds: ['black', '512'], isActive: true, stockQuantity: 1 },
  { id: 'blue256', optionValueIds: ['blue', '256'], isActive: true, stockQuantity: 0 },
];

test('initial and partial selections never borrow a variant, even if only one remains', () => {
  assert.equal(selectedCombination(options, variants, {}), null);
  assert.equal(selectedCombination(options, variants, { color: 'blue' }), null);
  assert.equal(valueCanFollow(options, variants, {}, 1, '256'), false);
});
test('changing an earlier axis clears downstream selections and cannot produce Blue+512', () => {
  const changed = changeSelection(options, { color: 'black', storage: '512' }, 'color', 'blue');
  assert.deepEqual(JSON.parse(JSON.stringify(changed)), { color: 'blue' });
  assert.equal(valueCanFollow(options, variants, changed, 1, '512'), false);
  assert.equal(valueCanFollow(options, variants, changed, 1, '256'), true);
  assert.equal(selectedCombination(options, variants, { color: 'blue', storage: '512' }), null);
  assert.equal(selectedCombination(options, variants, changed), null);
});
test('sold-out existing combinations remain selectable while inactive and foreign choices do not', () => {
  assert.equal(selectedCombination(options, variants, { color: 'blue', storage: '256' }).id, 'blue256');
  const inactive = variants.map(variant => ({ ...variant, isActive: variant.id !== 'blue256' }));
  assert.equal(selectedCombination(options, inactive, { color: 'blue', storage: '256' }), null);
  assert.equal(valueCanFollow(options, inactive, {}, 0, 'blue'), false);
  assert.equal(selectedCombination(options, variants, { color: '256', storage: 'black' }), null);
  assert.equal(selectedCombination(options, variants, { color: 'black', storage: '256', forged: 'x' }), null);
});
test('historical canonical metadata does not remove an active commercial combination', () => {
  const historical = options.map(option => ({ ...option, canonicalAvailable: false, values: option.values.map(value => ({ ...value, canonicalAvailable: false })) }));
  assert.equal(selectedCombination(historical, variants, { color: 'black', storage: '512' }).id, 'black512');
  assert.equal(valueCanFollow(historical, variants, { color: 'black' }, 1, '512'), true);
});
test('variant price override takes precedence over the parent sale without a fake discount', () => {
  const price = variantPricing('100000', '80000', '120000', null);
  assert.equal(price.regularPriceMinor, '120000'); assert.equal(price.effectivePriceMinor, '120000'); assert.equal(price.discountPercent, null);
  assert.equal(variantPricing('100000', '80000', null, null).effectivePriceMinor, '80000');
  assert.equal(variantPricing('100000', '80000', null, '90000').effectivePriceMinor, '90000');
});
test('zero overrides are explicit, and maximum bigint prices keep exact discount arithmetic', () => {
  assert.equal(variantPricing('100000', '80000', '0', null).effectivePriceMinor, '0');
  assert.equal(variantPricing('100000', null, null, '0').discountPercent, 100);
  assert.equal(variantPricing('0', null, null, null).discountPercent, null);
  assert.equal(variantPricing('9223372036854775807', null, null, '1').effectivePriceMinor, '1');
  assert.equal(variantPricing('9223372036854775807', null, null, '1').discountPercent, 99);
  assert.throws(() => variantPricing('1000', null, '900', '900'));
});
