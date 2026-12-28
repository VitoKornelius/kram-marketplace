import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { test } from 'node:test';
import ts from 'typescript';
const source = readFileSync(new URL('../src/products/money.ts', import.meta.url), 'utf8');
const exports = {};
runInNewContext(ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText, { exports });
const { parseMoney, moneyInput, formatMoney } = exports;
test('hryvnia conversion is exact at bigint boundaries and supports a comma or dot', () => {
  assert.equal(parseMoney('0'), '0'); assert.equal(parseMoney('001,05'), '105'); assert.equal(parseMoney('2.1'), '210');
  assert.equal(parseMoney('92233720368547758,07'), '9223372036854775807');
  assert.equal(moneyInput('9223372036854775807'), '92233720368547758,07');
  assert.equal(formatMoney('120050'), '1 200,50 грн');
});
test('money rejects exponent notation, negatives, hidden precision, separators and overflow', () => {
  for (const invalid of ['1e3', '-1', '+1', '1.001', '1,2,3', '1 000', '', '.5', 'Infinity', '92233720368547758.08']) assert.throws(() => parseMoney(invalid), undefined, invalid);
});
