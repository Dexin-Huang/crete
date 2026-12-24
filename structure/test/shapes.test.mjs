import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { readTables } from '../readers/sql.mjs';
import { scan } from '../scan.mjs';
import { record } from '../shapes.mjs';
import { api, data } from '../view/state.mjs';
import { measure } from '../view/proposals.mjs';
import { fixture } from './fixtures.mjs';

const cli = fileURLToPath(new URL('../cli.mjs', import.meta.url));
const ORDER = 'export interface Order { readonly id: string; note?: string; lines: readonly Line[] }\n';
const LINE = 'export type Line = { sku: string; count: number };\n';
const STORE = "export const SCHEMA = `CREATE TABLE IF NOT EXISTS orders (id TEXT PRIMARY KEY, state TEXT NOT NULL DEFAULT 'a, (b)', UNIQUE (id, state)) STRICT;`;\n";

// `middle` is carried by Order, whose Line is defined in a second file; b keeps a database.
function shop(t, files = {}) {
  const world = fixture(t, {
    'packages/a/order.ts': "import type { Line } from './line.ts';\n" + ORDER, 'packages/a/line.ts': LINE, 'packages/b/store.mjs': STORE,
    'packages/b/test/store.mjs': "db.exec('CREATE TABLE only_in_a_test (x)');\n", ...files,
  }, table => { table.artifacts.middle.type = 'a::Order'; });
  const table = record(world.table, world.result);
  return { ...world, table, now: (file, text) => { writeFileSync(join(world.dir, file), text); return scan(world.dir, table); } };
}

test('record fills the shapes of an artifact\'s type, the types inside it, and the database tables a piece creates', t => {
  const { table, dir } = shop(t);
  assert.deepEqual(table.shapes, {
    'a::Line': { sku: 'string', count: 'number' },
    'a::Order': { id: 'string', 'note?': 'string', lines: 'readonly Line[]' },
  });
  assert.deepEqual(table.pieces.b.database, { orders: { id: 'TEXT PRIMARY KEY', state: "TEXT NOT NULL DEFAULT 'a, (b)'", 'UNIQUE (id, state)': '' } });
  assert.equal(table.pieces.a.database, undefined);
  assert.deepEqual(scan(dir, table).problems, []);
});

test('record names types by itself only in a table that names none', t => {
  const files = { 'contracts/output.ts': 'export interface Output { total: number }\n', 'packages/a/order.ts': 'export interface Order { id: string }\n' };
  const start = type => fixture(t, files, table => {
    table.pieces.a.paths = ['packages/a/**'];
    table.pieces.contracts = { ...structuredClone(table.pieces.a), paths: ['contracts/**'], consumes: ['input'], produces: ['output'] };
    table.artifacts.output.contract = 'contracts/output.ts';
    if (type) table.artifacts.middle.type = type;
  });
  const none = start(), some = start('a::Order');
  assert.equal(record(none.table, none.result).artifacts.output.type, 'contracts::Output');
  const next = record(some.table, some.result);
  assert.equal(next.artifacts.output.type, undefined);
  assert.deepEqual(Object.keys(next.shapes), ['a::Order']);
});

test('code that no longer has an approved shape fails the check, each difference named', t => {
  const { now } = shop(t);
  // The field an agent changed is in a type inside the one the artifact names.
  assert.deepEqual(now('packages/a/line.ts', LINE.replace('count: number', 'count: string; price: number')).problems, [
    'type a::Line: count is "string" in the code, "number" in the table',
    'type a::Line: price is only in the code',
  ]);
  assert.deepEqual(now('packages/a/line.ts', LINE).problems, []);
  assert.deepEqual(now('packages/a/order.ts', ORDER.replace('Order', 'Purchase')).problems, [
    'type a::Order: artifact middle carries it, but the code defines no such type',
    'type a::Line: in the table, but no artifact carries it',
  ].sort((a, b) => b.localeCompare(a)));
  now('packages/a/order.ts', "import type { Line } from './line.ts';\n" + ORDER);
  assert.deepEqual(now('packages/b/store.mjs', STORE.replace('id TEXT PRIMARY KEY, ', '') + "db.exec('CREATE TABLE extra (x INTEGER)');\n").problems, [
    'database table b.orders: id is only in the table',
    'database table b.extra: only in the code',
  ]);
});

test('a table that approves no shape or database is checked as before, and the diff names the database it does not hold', t => {
  const { table, dir, result } = fixture(t, { 'packages/b/store.mjs': STORE });
  assert.deepEqual(result.problems, []);
  writeFileSync(join(dir, 'structure.json'), JSON.stringify(table));
  const run = (...args) => spawnSync(process.execPath, [cli, ...args, '--root', dir], { encoding: 'utf8' });
  assert.match(run('draft', '--diff').stdout, /b: creates database tables \(orders\) the table does not hold/);
  assert.match(run('record').stdout, /recorded database table b\.orders/);
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(dir, 'structure.json'), 'utf8')).pieces.b.database), ['orders']);
  assert.match(run('record').stdout, /already has every shape/);
  assert.equal(run('check').status, 0);
});

test('JavaScript shapes are its JSDoc typedefs: a brought-in type is the one it comes from, and same-named types stay apart', t => {
  const { result } = fixture(t, {
    'packages/a/ids.mjs': '/** @typedef {string} Id */\n/** @typedef {{ ok: true }} Result */\nexport {};\n',
    'packages/a/order.mjs': '/**\n * @typedef {import("./ids.mjs").Id} Id\n * @typedef {{ id: Id,\n *   state: "open" | "done" } & { note?: string }} Order what is bought\n * @typedef {{ ok: false }} Result\n */\nexport {};\n',
  });
  assert.deepEqual(result.shapes['a::Order'], { file: 'packages/a/order.mjs', fields: { id: 'Id', state: '"open" | "done"', 'note?': 'string' }, uses: ['a::Id'] });
  assert.equal(result.shapes['a::Id'].file, 'packages/a/ids.mjs');
  assert.deepEqual(Object.keys(result.shapes).filter(name => name.endsWith('::Result')).sort(), ['a::packages/a/ids.mjs::Result', 'a::packages/a/order.mjs::Result']);
});

test('Rust shapes are structs, tuple structs, enums and aliases, with the types their fields name', t => {
  const { result } = fixture(t, {
    'packages/a/Cargo.toml': '[package]\nname = "a"\nversion = "0.0.0"\nedition = "2021"\n',
    'packages/a/src/lib.rs': `pub mod land;
      use land::Region;
      /// One order.
      #[derive(Debug)]
      pub struct Order { /// which land
        pub area: Option<Region>, work: Vec<Work>, }
      pub struct Id(pub u16);
      pub enum Work { Dig { depth_mm: i32 }, Fill(Id, u8), Stop }
      pub type Orders = Vec<Order>;
      const SQL: &str = "CREATE TABLE lands (id INTEGER, \\
        owner TEXT)";`,
    'packages/a/src/land.rs': 'pub struct Region { pub w: u32 }\n',
  }, table => { table.pieces.a.readers = ['node', 'rust']; });
  const { shapes } = result;
  assert.deepEqual(shapes['a::Order'], { file: 'packages/a/src/lib.rs', fields: { area: 'Option<Region>', work: 'Vec<Work>' }, uses: ['a::land::Region', 'a::Work'] });
  assert.deepEqual(shapes['a::Id'].fields, { 0: 'u16' });
  assert.deepEqual([shapes['a::Work'].fields, shapes['a::Work'].uses], [{ Dig: '{ depth_mm: i32 }', Fill: '(Id, u8)', Stop: '' }, ['a::Id']]);
  assert.deepEqual(shapes['a::Orders'].fields, { '=': 'Vec<Order>' });
  assert.deepEqual(result.databases, { a: { lands: { id: 'INTEGER', owner: 'TEXT' } } });
});

test('SQL migrations are read in file order, up only, whatever is quoted or commented', t => {
  const { result } = fixture(t, {
    'packages/a/db/1.sql': "-- create table no (x int);\nCREATE TABLE public.\"users\" (id serial PRIMARY KEY, -- the key, (really)\n name varchar(20) DEFAULT 'a)b', FOREIGN KEY (id) REFERENCES t (id));\nCREATE TABLE old (x int);\n",
    'packages/a/db/2.sql': 'ALTER TABLE public.users ADD COLUMN email text NOT NULL, DROP COLUMN name;\nDROP TABLE old;\n-- migrate:down\nDROP TABLE public.users;\n',
    'packages/a/db/2.down.sql': 'DROP TABLE public.users;\n',
  });
  assert.deepEqual(result.databases, { a: { 'public.users': { id: 'serial PRIMARY KEY', 'FOREIGN KEY (id) REFERENCES t (id)': '', email: 'text NOT NULL' } } });
  assert.deepEqual(readTables('CREATE TABLE broken (id int', {}), { broken: { '(not readable)': '' } });
});

test('the map says whether data and databases match the design', t => {
  const { table, dir, now } = shop(t);
  const sheet = data(table, scan(dir, table), 'middle');
  assert.deepEqual([sheet.type, sheet.from, sheet.to, sheet.shapes.map(shape => [shape.name, shape.state])], ['a::Order', ['a'], ['b'], [['a::Order', 'approved'], ['a::Line', 'approved']]]);
  const changed = now('packages/a/line.ts', LINE.replace('number', 'string'));
  assert.deepEqual(data(table, changed, 'a::Line').shapes[0], { name: 'a::Line', file: 'packages/a/line.ts', state: 'differs', fields: [{ name: 'sku', type: 'string', state: 'match' }, { name: 'count', type: 'string', state: 'changed', approved: 'number' }] });
  assert.deepEqual(data(table, changed, 'input').shapes, []);
  assert.throws(() => data(table, changed, 'constructor'), /no artifact or type/);
  const { kind, database } = api(table, changed, 'b');
  assert.deepEqual([kind, database.map(item => [item.name, item.state])], ['storage', [['orders', 'approved']]]);
});

test('a proposal plans a field: awaited until the code has it, contradicted by any other difference', t => {
  const { table, dir, now } = shop(t);
  const proposal = { why: 'orders need a price', table: { shapes: { 'a::Line': { price: 'number' } } } };
  const status = () => measure(dir, table, proposal);
  assert.deepEqual([status().status, status().items], ['not started', [{ kind: 'shape', name: 'type a::Line', built: false }]]);
  now('packages/a/line.ts', LINE.replace('count: number', 'count: number; price: number'));
  assert.equal(status().status, 'built');
  now('packages/a/order.ts', "import type { Line } from './line.ts';\n" + ORDER.replace('note?: string; ', ''));
  assert.equal(status().status, 'built', 'a difference the table already has is not the proposal\'s');
});
