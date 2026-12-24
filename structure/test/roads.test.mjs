import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { draft, diff } from '../draft.mjs';
import { scan } from '../scan.mjs';
import { roads } from '../view/roads.mjs';
import { fixture } from './fixtures.mjs';

const KEEPS = "export const schema = 'CREATE TABLE sales (id INTEGER); CREATE TABLE stock (id INTEGER)';\nexport const add = db => db.exec('INSERT INTO sales VALUES (1)');\n";
const READS = "export const total = db => db.exec('SELECT count(*) FROM sales');\n";
const tables = list => table => { table.pieces.b.tables = list; };

test('SQL on another piece\'s table is a finding until the row lists the table', t => {
  const files = { 'packages/a/index.mjs': KEEPS, 'packages/b/index.mjs': READS, 'packages/b/test/x.mjs': "export const q = 'SELECT * FROM stock';\n" };
  assert.deepEqual(fixture(t, files).result.problems, ['packages/b/index.mjs (runtime): table -> a [sales]']);
  for (const list of [['a.sales'], ['a.*']]) assert.deepEqual(fixture(t, files, tables(list)).result.problems, []);
  assert.deepEqual(fixture(t, files, tables(['a.stock'])).result.problems, ['packages/b/index.mjs (runtime): table -> a [sales]']);
  assert.deepEqual(fixture(t, files, tables(['a.sales', 'nowhere.sales'])).result.problems, ["b.tables: nowhere.sales names no other piece's table (piece.table, or piece.*)"]);
});

test('a table a piece creates itself is its own, whoever else has one of that name; of several others the permitted is meant', t => {
  assert.deepEqual(fixture(t, { 'packages/a/index.mjs': KEEPS, 'packages/b/index.mjs': READS + "export const own = 'CREATE TABLE sales (id INTEGER)';\n" }).result.problems, []);
  const world = fixture(t, { 'packages/a/index.mjs': KEEPS, 'packages/b/index.mjs': READS, 'tools/c/index.mjs': KEEPS }, table => {
    table.pieces.c = { ...structuredClone(table.pieces.a), paths: ['tools/c/**'] };
    table.pieces.b.tables = ['c.sales'];
  });
  assert.deepEqual(world.result.problems, []);
  assert.deepEqual(world.result.edges.filter(edge => edge.kind === 'table').map(edge => [edge.from, edge.target, edge.how]), [['b', 'c', ['reads']]]);
});

test('draft permits the tables the code touches, and the diff names one no code touches', t => {
  const { dir } = fixture(t, { 'packages/a/index.mjs': KEEPS, 'packages/a/package.json': '{"name":"a"}', 'packages/b/index.mjs': READS, 'packages/b/package.json': '{"name":"b"}' });
  const table = draft(dir);
  assert.deepEqual(table.pieces.b.tables, ['a.sales']);
  table.pieces.b.tables.push('a.stock');
  assert.ok(diff(dir, table).includes('b: table allows touching a.stock, the checker sees no SQL doing it'));
});

test('a road holds the data and the code use between two parts, and the shape counts what has no data, no code, or a loop', t => {
  const { table, dir } = fixture(t, {
    'packages/a/index.mjs': "import '../b/index.mjs';\n" + KEEPS, 'packages/b/index.mjs': READS,
    'tools/c/index.mjs': "import '../../packages/b/index.mjs';\nimport { spawn } from 'node:child_process';\n",
  }, table => {
    table.pieces.a.imports.runtime = ['b'];
    table.pieces.b.tables = ['a.sales'];
    table.pieces.c = { ...structuredClone(table.pieces.a), paths: ['tools/c/**'], consumes: ['output'], produces: ['last'], imports: { runtime: ['b'], test: [] } };
    table.artifacts.last = table.artifacts.output;
    table.deliverables = ['last'];
    table.pieces.unit = { ...structuredClone(table.pieces.a), paths: ['tests/**'], kind: 'check', consumes: [], produces: [], imports: { runtime: [], test: [] }, guards: ['a', 'b'], command: 'x' };
  });
  writeFileSync(join(dir, 'packages/b/index.mjs'), READS + '//\n//\n');
  const inventory = scan(dir, table), all = roads(table, inventory);
  assert.deepEqual(all.shape, { parts: 3, roads: 2, largest: { name: 'a', share: 0.38 }, unnamed: 0, unused: 0, loops: [['a', 'b']] });
  assert.deepEqual(all.parts.map(({ name, uses, usedBy }) => [name, uses, usedBy]), [['a', ['b'], ['b']], ['b', ['a'], ['a', 'c']], ['c', ['b'], []]]);
  const [road] = roads(table, inventory, { piece: 'a' }).roads;
  assert.deepEqual(road, { between: ['a', 'b'], data: [{ name: 'middle', from: 'a', to: 'b', confirmed: false }], uses: [
    { from: 'a', to: 'b', files: ['packages/a/index.mjs'], launches: false, tables: [] },
    { from: 'b', to: 'a', files: ['packages/b/index.mjs'], launches: false, tables: [{ table: 'sales', how: ['reads'] }] },
  ] });
  assert.equal(all.roads[0].uses[0].files, 1);
  assert.throws(() => roads(table, inventory, { piece: 'nowhere' }), /no piece named nowhere/);
});
