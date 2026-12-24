import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { joinTable, readTable, writeTable } from '../table.mjs';
import { scan } from '../scan.mjs';
import { fixture } from './fixtures.mjs';

const row = more => ({ does: 'does one thing', kind: 'runtime', consumes: [], produces: [], imports: { runtime: [], test: [] }, launches: [], external: { runtime: [], test: [] }, readers: ['node'], ...more });
const central = more => ({ version: 1, pieceRoots: [], testPaths: ['**/test/**'], contractRoots: ['README.md'], artifacts: { ask: { meaning: 'a question', contract: 'README.md' } }, inputs: ['ask'], deliverables: [], pieces: {}, exceptions: [], ...more });
const stock = { name: 'stock', ...row({ consumes: ['ask'], produces: ['answer'] }), artifacts: { answer: { meaning: 'an answer', contract: 'README.md' } }, deliverables: ['answer'] };

function project(t, files) {
  const dir = mkdtempSync(join(tmpdir(), 'crete-table-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', dir]);
  for (const [file, value] of Object.entries({ 'README.md': 'x\n', ...files })) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), typeof value === 'string' ? value : JSON.stringify(value, null, 2) + '\n');
  }
  execFileSync('git', ['-C', dir, 'add', '-A']);
  return dir;
}
const json = (dir, file) => JSON.parse(readFileSync(join(dir, file), 'utf8'));

test('promise: a folder states its own row, and the project has one table', t => {
  const all = row({ paths: ['**'], kind: 'check', guards: ['stock'], command: 'true' });
  const dir = project(t, { 'structure.json': central({ pieces: { all } }), 'stock/part.json': stock, 'stock/index.mjs': 'export const a = 1;\n' }), table = readTable(dir);
  assert.deepEqual(table.pieces.stock.paths, ['stock/**']);
  assert.deepEqual(table.deliverables, ['answer']);
  assert.equal(table.artifacts.answer.meaning, 'an answer');
  assert.deepEqual(scan(dir, table).problems, []);
});

test('promise: two files stating one name is an error, never a silent choice', () => {
  const read = files => () => joinTable(Object.keys(files), file => JSON.stringify(files[file]));
  assert.throws(read({ 'structure.json': central({ pieces: { stock: row({ paths: ['stock/**'] }) } }), 'stock/part.json': stock }), /stock\/part\.json: stock already has a row/);
  assert.throws(read({ 'structure.json': central(), 'stock/part.json': stock, 'zoo/part.json': { ...stock, name: 'zoo' } }), /zoo\/part\.json: artifacts\.answer is already stated/);
  assert.throws(read({ 'structure.json': central(), 'stock/part.json': { ...stock, paths: ['**'] } }), /a part owns the folder it is in/);
  assert.throws(read({ 'structure.json': central(), 'stock/part.json': row() }), /expected the part's name/);
  assert.throws(() => joinTable(['structure.json', 'stock/part.json'], file => file === 'structure.json' ? JSON.stringify(central()) : '{'), /stock\/part\.json: invalid JSON/);
});

test('a part.json among the tests is a fixture, not a part', () => {
  const files = { 'structure.json': central(), 'stock/test/part.json': stock };
  assert.deepEqual(joinTable(Object.keys(files), file => JSON.stringify(files[file])).pieces, {});
});

test('promise: adding a part writes to its own folder only', t => {
  const dir = project(t, { 'structure.json': central(), 'stock/part.json': stock, 'stock/index.mjs': '' }), table = readTable(dir);
  table.pieces.orders = row({ paths: ['orders/**'], consumes: ['answer'], produces: ['order'] });
  table.artifacts.order = { meaning: 'an order', contract: 'README.md' };
  table.deliverables.push('order');
  mkdirSync(join(dir, 'orders'));
  assert.deepEqual(writeTable(dir, table), ['orders/part.json']);
  assert.deepEqual(json(dir, 'orders/part.json').artifacts, { order: { meaning: 'an order', contract: 'README.md' } });
  const sorted = value => ({ ...value, deliverables: [...value.deliverables].sort() });
  assert.deepEqual(sorted(readTable(dir)), sorted(table));
});

test('promise: split loses no part: the row of one among the tests stays in structure.json', t => {
  const { name, artifacts, deliverables, ...own } = stock;
  const unit = row({ paths: ['tests/**'], kind: 'check', guards: ['stock'], command: 'true' });
  const whole = central({ testPaths: ['tests/**'], pieces: { stock: { ...own, paths: ['stock/**'] }, unit }, artifacts: { ...central().artifacts, ...artifacts }, deliverables });
  const dir = project(t, { 'structure.json': whole, 'stock/index.mjs': '', 'tests/a.mjs': '' });
  const before = readTable(dir);
  assert.deepEqual(writeTable(dir, before, { split: true }), ['structure.json', 'stock/part.json']);
  assert.deepEqual(json(dir, 'structure.json').pieces, { unit });
  assert.deepEqual(Object.keys(readTable(dir).pieces).sort(), ['stock', 'unit']);
});

test('a shape goes to the folder of the part that defines it, also when the part is named by its path', t => {
  const { name, ...own } = stock;
  const dir = project(t, { 'structure.json': central(), 'kernel/stock/part.json': { name: 'kernel/stock', ...own }, 'kernel/stock/index.mjs': '' }), table = readTable(dir);
  table.shapes = { 'stock::Order': { id: 'u8' }, 'elsewhere::Thing': { id: 'u8' } };
  assert.deepEqual(writeTable(dir, table), ['structure.json', 'kernel/stock/part.json']);
  assert.deepEqual(json(dir, 'kernel/stock/part.json').shapes, { 'stock::Order': { id: 'u8' } });
  assert.deepEqual(json(dir, 'structure.json').shapes, { 'elsewhere::Thing': { id: 'u8' } });
});

test('a part in any language may keep its row in its folder', t => {
  const { dir, table } = fixture(t, { 'packages/a/index.mjs': '', 'packages/a/part.json': '{}', 'packages/a/other.json': '{}' }, table => { table.pieces.a.readers = ['rust']; });
  assert.deepEqual(scan(dir, table).problems.filter(problem => problem.includes('reader')).sort(), ['packages/a/index.mjs: no assigned reader for supported file', 'packages/a/other.json: no assigned reader for supported file']);
});

test('a project that keeps one file keeps it, until split moves each row home and changes nothing', t => {
  const { name, artifacts, deliverables, ...own } = stock;
  const whole = central({ pieces: { stock: { ...own, paths: ['stock/**'] }, all: row({ paths: ['**'], kind: 'check', guards: ['stock'], command: 'true' }) }, artifacts: { ...central().artifacts, ...artifacts }, deliverables });
  const dir = project(t, { 'structure.json': whole, 'stock/index.mjs': '' });
  const changed = readTable(dir);
  changed.pieces.stock.does = 'keeps what there is';
  assert.deepEqual(writeTable(dir, changed), ['structure.json']);
  assert.deepEqual(writeTable(dir, changed, { split: true }), ['structure.json', 'stock/part.json']);
  assert.deepEqual(Object.keys(json(dir, 'structure.json').pieces), ['all']);
  const after = readTable(dir), sorted = table => ({ ...table, pieces: Object.fromEntries(Object.entries(table.pieces).sort()) });
  assert.deepEqual(sorted(after), sorted(changed));
  assert.deepEqual(writeTable(dir, after, { split: true }), []);
});
