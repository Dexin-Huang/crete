import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fixture } from './fixtures.mjs';
import { isStale, page } from '../view/state.mjs';

const server = fileURLToPath(new URL('../view/server.mjs', import.meta.url));

// packages/a -> packages/b, plus a deep outside consumer and a check guarding a.
function world(t, checks = {}) {
  return fixture(t, { 'tools/deep/x/index.mjs': '', 'tests/run.mjs': '', 'tests/paid/run.mjs': '' }, table => {
    table.pieces.deep = { ...table.pieces.b, paths: ['tools/deep/x/**'] };
    for (const [name, extra] of Object.entries({ unit: { guards: ['a'], command: 'exit 0' }, ...checks })) {
      table.pieces[name] = { paths: [name === 'unit' ? 'tests/**' : `tests/${name}/**`], kind: 'check', consumes: [], produces: [], imports: { runtime: [], test: [] }, launches: [], external: { runtime: [], test: [] }, readers: ['node'], ...extra };
    }
  });
}

test('a page shows the folder one step down, outside neighbours at the level where paths split, and measured state', t => {
  const { table, result } = world(t);
  const view = page(table, result, 'packages');
  const box = folder => view.boxes.find(item => item.folder === folder);
  assert.deepEqual(view.boxes.map(item => [item.folder, item.outside]), [['packages/a', false], ['packages/b', false], ['tests', true], ['tools', true]]);
  assert.deepEqual(view.arrows, [{ from: 'packages/a', to: 'packages/b', labels: ['middle'] }, { from: 'packages/a', to: 'tools', labels: ['middle'] }]);
  assert.deepEqual(view.trail, ['.']);
  assert.deepEqual(box('packages/a').ins, ['input']);
  assert.deepEqual(box('packages/b').outs, ['output']);
  assert.deepEqual([box('packages/a').status, box('packages/b').status, box('tools').status], ['unmeasured', 'unwatched', 'outside']);
  const at = 1;
  assert.equal(page(table, result, 'packages', { results: { unit: { result: 'passed', at } } }).boxes[0].status, 'passed');
  const failed = page(table, result, 'packages', { results: { unit: { result: 'timeout', at } }, stale: new Set(['unit']) }).boxes[0];
  assert.equal(failed.status, 'failed');
  assert.deepEqual(failed.checks, [{ name: 'unit', safe: false, running: false, result: 'timeout', at, stale: true }]);
  const deep = page(table, result, 'tools/deep');
  assert.deepEqual(deep.trail, ['.', 'tools']);
  assert.deepEqual(deep.boxes.map(item => item.folder), ['tools/deep/x', 'packages']);
  const kit = { ...table, pieces: { ...table.pieces, kit: { ...table.pieces.a, paths: ['tools/**'] } } };
  const inner = page(kit, result, 'tools/deep').boxes.find(item => item.folder === 'tools');
  assert.deepEqual([inner.outside, inner.own, inner.pieces, inner.stations], [true, true, ['kit'], 1]);
});

test('a block shows what it does; a folder counts its pure Rust blocks, checks excluded', t => {
  const { table, result } = world(t);
  const rust = { readers: ['rust'], pure: true };
  const marked = { ...table, pieces: { ...table.pieces, a: { ...table.pieces.a, ...rust, does: 'turns input into middle' }, b: { ...table.pieces.b, readers: ['rust'] }, unit: { ...table.pieces.unit, readers: ['rust'] } } };
  const top = page(marked, result, '.').boxes.find(item => item.folder === 'packages');
  assert.deepEqual([top.rust, top.pure, top.does], [2, 1, undefined]);
  const a = page(marked, result, 'packages').boxes.find(item => item.folder === 'packages/a');
  assert.deepEqual([a.rust, a.pure, a.does], [1, 1, 'turns input into middle']);
});

test('a check result goes stale when its command or a file of the check or a guarded piece changes', t => {
  const { table } = world(t);
  const result = { command: 'exit 0' };
  assert.equal(isStale(table, 'unit', result, ['packages/b/index.mjs', 'tools/deep/x/index.mjs']), false);
  assert.equal(isStale(table, 'unit', result, ['packages/a/index.mjs']), true);
  assert.equal(isStale(table, 'unit', result, ['tests/run.mjs']), true);
  assert.equal(isStale(table, 'unit', { command: 'exit 1' }, []), true);
});

test('the view server runs only checks the table marks safe and keeps their results', async t => {
  const { dir, table } = world(t, {
    unit: { guards: ['a'], command: 'echo measured; exit 3', safe: true },
    paid: { guards: ['b'], command: 'touch ran-unsafe' },
  });
  writeFileSync(join(dir, 'structure.json'), JSON.stringify(table));
  for (const args of [['add', '--', '.'], ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'start']]) assert.equal(spawnSync('git', ['-C', dir, ...args]).status, 0);
  const child = spawn(process.execPath, [server, dir, '--port', '0'], { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => child.kill());
  const address = await new Promise((resolve, reject) => {
    child.stdout.on('data', chunk => { const found = String(chunk).match(/http:\S+/); if (found) resolve(found[0]); });
    child.on('exit', reject);
  });
  let a;
  for (let tries = 0; tries < 100 && !a?.checks[0].result; tries++) {
    await new Promise(resolve => setTimeout(resolve, 100));
    a = (await (await fetch(`${address}page?folder=packages`)).json()).boxes.find(box => box.folder === 'packages/a');
  }
  assert.equal(a.status, 'failed');
  const stored = JSON.parse(readFileSync(join(dir, '.git', 'crete', 'checks.json'), 'utf8'));
  assert.deepEqual(Object.keys(stored), ['unit']);
  assert.equal(stored.unit.exitCode, 3);
  assert.match(stored.unit.tail, /measured/);
  assert.equal(stored.unit.head, spawnSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim());
  assert.equal(existsSync(join(dir, 'ran-unsafe')), false);
  const b = (await (await fetch(`${address}page?folder=packages`)).json()).boxes.find(box => box.folder === 'packages/b');
  assert.deepEqual([b.status, b.checks[0].safe], ['unmeasured', false]);
});
