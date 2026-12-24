import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { inside } from '../view/inside.mjs';
import { historyOf } from '../view/results.mjs';
import { map } from '../view/state.mjs';
import { fixture } from './fixtures.mjs';

const pick = (sheet, ...keys) => Object.fromEntries(sheet.files.map(file => [file.file, Object.fromEntries(keys.map(key => [key, file[key]]))]));

test('a part\'s files are listed with the files and parts each uses, and what each declares and how long it is', t => {
  const { table, result } = fixture(t, {
    'packages/a/index.mjs': "import { price } from './price.mjs';\nimport { keep } from '../b/index.mjs';\nexport function sell() {\n  return keep(price());\n}\n",
    'packages/a/price.mjs': 'const RATES = {\n  a: 1,\n};\nexport const price = () => RATES.a;\nexport class Till {\n  open() {\n    return 1;\n  }\n}\n',
    'packages/a/test/price.test.mjs': "import '../price.mjs';\n", 'packages/a/NOTES.md': 'x\n', 'packages/b/index.mjs': 'export const keep = x => x;\n',
  }, table => { table.pieces.a.imports.runtime = ['b']; });
  assert.deepEqual(result.problems, []);
  const sheet = inside(table, result, 'a');
  assert.deepEqual(sheet.files.map(file => [file.file, file.lines]), [['packages/a/price.mjs', 9], ['packages/a/index.mjs', 5]]);
  assert.deepEqual(pick(sheet, 'uses', 'usedBy', 'parts'), {
    'packages/a/price.mjs': { uses: [], usedBy: ['packages/a/index.mjs'], parts: [] },
    'packages/a/index.mjs': { uses: ['packages/a/price.mjs'], usedBy: [], parts: ['b'] },
  });
  assert.deepEqual(sheet.files[0].declares.map(item => `${item.kind} ${item.name} ${item.line}+${item.lines}`), ['class Till 5+5', 'value RATES 1+3', 'method Till.open 6+3', 'function price 4+1']);
  assert.deepEqual([sheet.size, sheet.unread], [{ files: 2, lines: 14, testLines: 1, commits: 0 }, ['packages/a/NOTES.md']]);
  assert.deepEqual(inside(table, result, 'b').files[0].usedByParts, ['a']);
  assert.throws(() => inside(table, result, 'nowhere'), /no piece named nowhere/);
});

test('every table a function touches is named with how, and one that is another part\'s with whose it is', t => {
  const { table, result } = fixture(t, {
    'packages/a/index.mjs': "const db = { exec() {} };\ndb.exec('CREATE TABLE IF NOT EXISTS sales (id INTEGER)');\nexport function sell() { db.exec(`INSERT INTO sales VALUES (${1})`); }\nexport function undo() { db.exec('DELETE FROM sales'); }\nexport function report() {\n  return db.exec('SELECT * FROM sales JOIN stock ON 1') ?? 'nothing from stock, or an update to sales';\n}\n",
    'packages/b/index.mjs': "export const schema = 'CREATE TABLE stock (id INTEGER)';\n",
  });
  const [file] = inside(table, result, 'a').files;
  assert.deepEqual(file.tables, [{ table: 'sales', how: ['creates', 'writes', 'reads'] }, { table: 'stock', part: 'b', how: ['reads'] }]);
  assert.deepEqual(Object.fromEntries(file.declares.map(item => [item.name, item.tables])), {
    sell: [{ table: 'sales', how: ['writes'] }], undo: [{ table: 'sales', how: ['writes'] }],
    report: [{ table: 'sales', how: ['reads'] }, { table: 'stock', part: 'b', how: ['reads'] }],
  });
});

test('the largest five of a file\'s functions are listed, all of them when the file is asked for', t => {
  const { table, result } = fixture(t, { 'packages/a/index.mjs': Array.from({ length: 7 }, (_, i) => `export function f${i}() {${'\n'.repeat(i)}}\n`).join('') });
  const names = sheet => sheet.files[0].declares.map(item => item.name);
  const sheet = inside(table, result, 'a');
  assert.deepEqual([names(sheet), sheet.files[0].declared], [['f6', 'f5', 'f4', 'f3', 'f2'], 7]);
  assert.deepEqual(names(inside(table, result, 'a', { file: 'packages/a/index.mjs' })), ['f0', 'f1', 'f2', 'f3', 'f4', 'f5', 'f6']);
  assert.throws(() => inside(table, result, 'a', { file: 'packages/b/index.mjs' }), /a has no source file/);
});

test('Rust: a file uses the files whose items its code names, not the modules it declares, and test code is left out', t => {
  const { table, result } = fixture(t, {
    'packages/a/Cargo.toml': '[package]\nname = "a"\nedition = "2021"\n',
    'packages/a/src/lib.rs': 'pub mod law;\npub mod grid;\nmod unused;\npub fn run() -> u32 {\n    law::Law::new().tick()\n}\n',
    'packages/a/src/law.rs': 'use crate::grid::{self, Cell};\npub struct Law;\nimpl Law {\n    pub fn new() -> Law { Law }\n    pub fn tick(&self) -> u32 {\n        grid::size(Cell)\n    }\n}\n#[cfg(test)]\nmod tests {\n    use crate::unused::helper;\n    #[test]\n    fn t() { helper(); }\n}\n',
    'packages/a/src/grid.rs': 'pub struct Cell;\npub fn size(_: Cell) -> u32 { 1 }\n', 'packages/a/src/unused.rs': 'pub fn helper() {}\n',
  }, table => { table.pieces.a.readers = ['node', 'rust']; });
  assert.deepEqual(result.problems, []);
  const sheet = inside(table, result, 'a');
  assert.deepEqual(pick(sheet, 'uses'), {
    'packages/a/src/law.rs': { uses: ['packages/a/src/grid.rs'] }, 'packages/a/src/lib.rs': { uses: ['packages/a/src/law.rs'] },
    'packages/a/src/grid.rs': { uses: [] }, 'packages/a/src/unused.rs': { uses: [] }, 'packages/a/index.mjs': { uses: [] },
  });
  assert.deepEqual(sheet.files[0].declares.map(item => `${item.kind} ${item.name} ${item.line}+${item.lines}`), ['method law::Law::tick 5+3', 'method law::Law::new 4+1']);
});

test('the map gives each part\'s size and how many commits changed its code, from git', t => {
  const { table, dir, result } = fixture(t, { 'packages/a/test/a.test.mjs': '' });
  const commit = (file, text) => { writeFileSync(join(dir, file), text); for (const args of [['add', '--', '.'], ['commit', '-qm', 'x']]) assert.equal(spawnSync('git', ['-C', dir, ...args]).status, 0); };
  commit('packages/a/index.mjs', '//\n');
  commit('packages/a/index.mjs', '//\n//\n');
  commit('packages/a/test/a.test.mjs', '//\n');
  const history = historyOf(dir), stations = Object.fromEntries(map(table, result, { history }).stations.map(item => [item.name, item.size]));
  assert.deepEqual([stations.a.commits, stations.b.commits], [2, 1]);
  assert.equal(inside(table, result, 'a', { history }).files[0].commits, 2);
});

test('over MCP the code is scanned again when a file changes, and an unchanged one is not read twice', async t => {
  const { dir, table } = fixture(t, { 'packages/a/index.mjs': 'export function one() {}\n' });
  writeFileSync(join(dir, 'structure.json'), JSON.stringify(table));
  assert.equal(spawnSync('git', ['-C', dir, 'commit', '-qm', 'x']).status, 0);
  const child = spawn(process.execPath, [fileURLToPath(new URL('../view/mcp.mjs', import.meta.url)), dir], { stdio: ['pipe', 'pipe', 'inherit'] });
  t.after(() => child.kill());
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let id = 0;
  const declared = async () => {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name: 'crete_inside', arguments: { piece: 'a' } } }) + '\n');
    return JSON.parse(JSON.parse((await lines.next()).value).result.content[0].text).files[0].declares.map(item => item.name);
  };
  assert.deepEqual(await declared(), ['one']);
  // Not staged and not committed: what an agent sees is the file as it is.
  writeFileSync(join(dir, 'packages/a/index.mjs'), 'export function two() {}\n');
  assert.deepEqual(await declared(), ['two']);
  assert.deepEqual(await declared(), ['two']);
});
