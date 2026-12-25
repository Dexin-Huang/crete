import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { fixture } from './fixtures.mjs';
import { api, isStale, map, page } from '../view/state.mjs';
import { work, workByPiece } from '../view/work.mjs';
import { addedData, measure, proposedPage } from '../view/proposals.mjs';
import { scan } from '../scan.mjs';

const server = fileURLToPath(new URL('../view/server.mjs', import.meta.url));
const mcp = fileURLToPath(new URL('../view/mcp.mjs', import.meta.url));

// One MCP session over stdio: every request in order, answers keyed by id.
function session(dir, requests) {
  const input = requests.map((request, i) => JSON.stringify({ jsonrpc: '2.0', ...(request.method.startsWith('notifications/') ? {} : { id: i }), ...request })).join('\n') + '\n';
  const { stdout, status } = spawnSync(process.execPath, [mcp, dir], { input, encoding: 'utf8' });
  assert.equal(status, 0);
  return Object.fromEntries(stdout.trim().split('\n').map(line => JSON.parse(line)).map(reply => [reply.id, reply]));
}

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
  assert.deepEqual(view.arrows, [{ from: 'packages/a', to: 'packages/b', labels: ['middle'], confirmed: [] }, { from: 'packages/a', to: 'tools', labels: ['middle'], confirmed: [] }]);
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

test('a folder unfolds in place: the folders one step below it are boxes naming it as their parent, wired to the rest of the page', t => {
  const { table, result } = world(t);
  const folded = page(table, result, '.');
  assert.deepEqual(folded.boxes.map(item => [item.folder, item.parent, item.expanded]), [['packages', undefined, undefined], ['tests', undefined, undefined], ['tools', undefined, undefined]]);
  assert.deepEqual(folded.arrows.filter(arrow => arrow.labels.includes('middle')).map(arrow => [arrow.from, arrow.to]), [['packages', 'tools']]);
  const view = page(table, result, '.', { expand: ['packages'] });
  assert.deepEqual(view.boxes.map(item => [item.folder, item.parent, item.expanded]), [['packages', undefined, true], ['packages/a', 'packages', undefined], ['packages/b', 'packages', undefined], ['tests', undefined, undefined], ['tools', undefined, undefined]]);
  // The unfolded folder's own box stands for no piece here; its parts carry the wires, to each other and outward.
  assert.deepEqual(view.boxes[0].pieces, []);
  assert.deepEqual(view.arrows.filter(arrow => arrow.labels.includes('middle')).map(arrow => [arrow.from, arrow.to]).sort(), [['packages/a', 'packages/b'], ['packages/a', 'tools']]);
  assert.deepEqual(view.boxes.find(item => item.folder === 'packages/a').ins, ['input']);
  // Unfolding goes as deep as the folders named, and a folder with nothing below it stays as it is.
  const deep = page(table, result, '.', { expand: ['tools', 'tools/deep'] }).boxes.filter(item => item.folder.startsWith('tools'));
  assert.deepEqual(deep.map(item => [item.folder, item.parent, item.expanded]), [['tools', undefined, true], ['tools/deep', 'tools', true], ['tools/deep/x', 'tools/deep', undefined]]);
  assert.deepEqual(page(table, result, 'packages', { expand: ['packages/a'] }), page(table, result, 'packages'));
});

test('a block shows what it does; a folder counts its pure Rust blocks, checks excluded', t => {
  const { table, result } = world(t);
  const rust = { readers: ['rust'], pure: true };
  const marked = { ...table, pieces: { ...table.pieces, a: { ...table.pieces.a, ...rust, does: 'turns input into middle' }, b: { ...table.pieces.b, readers: ['rust'] }, unit: { ...table.pieces.unit, readers: ['rust'] } } };
  const top = page(marked, result, '.').boxes.find(item => item.folder === 'packages');
  assert.deepEqual([top.rust, top.pure, top.does], [2, 1, undefined]);
  assert.deepEqual(top.parts, [{ name: 'a', does: 'turns input into middle' }, { name: 'b', does: undefined }]);
  const a = page(marked, result, 'packages').boxes.find(item => item.folder === 'packages/a');
  assert.deepEqual([a.rust, a.pure, a.does], [1, 1, 'turns input into middle']);
});

test('a block\'s kind comes from what it measurably uses; a folder of several blocks is a module', t => {
  const { table, result } = world(t);
  const kinds = (patch, folder = 'packages') => {
    const pieces = { ...table.pieces };
    // The fixture's pieces launch node; a kind other than programs needs that taken away.
    for (const [name, extra] of Object.entries({ a: {}, b: {}, ...patch })) pieces[name] = { ...pieces[name], ...extra, external: { ...pieces[name].external, programs: { runtime: [], test: [] }, ...extra.external } };
    return Object.fromEntries(page({ ...table, pieces }, result, folder).boxes.map(box => [box.folder, box.kind]));
  };
  assert.deepEqual(kinds({ a: { external: { runtime: ['react-dom/client'] } }, b: { external: { runtime: ['@earendil-works/pi-ai'] } } }), { 'packages/a': 'screen', 'packages/b': 'model', tests: 'outside', tools: 'outside' });
  assert.deepEqual(kinds({ a: { external: { programs: { runtime: ['git'], test: [] } } }, b: { pure: true } }), { 'packages/a': 'programs', 'packages/b': 'logic', tests: 'outside', tools: 'outside' });
  assert.deepEqual(kinds({ a: { external: { runtime: ['rusqlite'] } }, b: { external: { runtime: ['axum', 'sqlx'] } } }), { 'packages/a': 'storage', 'packages/b': 'service', tests: 'outside', tools: 'outside' });
  assert.equal(kinds({})['packages/b'], 'part');
  assert.equal(kinds({}, '.').packages, 'module');
  assert.equal(kinds({}, '.').tests, 'check');
});

test('an arrow is confirmed when the consumer\'s public functions take the producer\'s type; a block shows its pins and the does its code states', t => {
  const confirmedBy = (consumer) => fixture(t, {
    'packages/a/index.ts': '/** @does makes the middle */\nexport interface Middle { n: number }\nexport function make(): Middle { return { n: 1 }; }\n',
    'packages/b/index.ts': consumer,
  }, table => { table.pieces.b.imports.runtime = [{ piece: 'a', paths: ['packages/a/index.ts'] }]; table.artifacts.middle.type = 'a::Middle'; });
  const takes = confirmedBy("import type { Middle } from '../a/index.ts';\nexport function take(middle: Middle): number { return middle.n; }\n");
  const view = page(takes.table, takes.result, 'packages');
  assert.deepEqual(view.arrows.find(arrow => arrow.from === 'packages/a').confirmed, ['middle']);
  const a = view.boxes.find(box => box.folder === 'packages/a');
  assert.equal(a.does, 'makes the middle');
  assert.equal(a.piece, 'a');
  const sheet = api(takes.table, takes.result, 'a');
  assert.equal(sheet.does, 'makes the middle');
  assert.deepEqual(sheet.functions, [{ file: 'packages/a/index.ts', fn: 'make', signature: '() → Middle', takes: [], gives: ['a::Middle'] }]);
  assert.throws(() => api(takes.table, takes.result, 'absent'), /no piece named absent/);
  assert.equal(map(takes.table, takes.result).wires.find(wire => wire.from === 'a' && wire.to === 'b').confirmed, true);
  // Importing the producer is not enough: no public function of b takes its type.
  const imports = confirmedBy("import { make } from '../a/index.ts';\nexport function total(): number { return make().n; }\n");
  assert.deepEqual(page(imports.table, imports.result, 'packages').arrows.find(arrow => arrow.from === 'packages/a').confirmed, []);
});

test('a check result goes stale when its command or a file of the check or a guarded piece changes', t => {
  const { table } = world(t);
  const result = { command: 'exit 0' };
  assert.equal(isStale(table, 'unit', result, ['packages/b/index.mjs', 'tools/deep/x/index.mjs']), false);
  assert.equal(isStale(table, 'unit', result, ['packages/a/index.mjs']), true);
  assert.equal(isStale(table, 'unit', result, ['tests/run.mjs']), true);
  assert.equal(isStale(table, 'unit', { command: 'exit 1' }, []), true);
});

test('a piece\'s own check is one of its box\'s checks: unmeasured, passed after a safe run, stale after a commit to the piece', async t => {
  const { dir, table, result } = world(t, { unit: { guards: ['b'], command: 'exit 0' } });
  table.pieces.a.check = { command: 'echo own', safe: true };
  const before = page(table, result, 'packages').boxes.find(box => box.folder === 'packages/a');
  assert.deepEqual([before.status, before.checks], ['unmeasured', [{ name: 'a', safe: true, running: false }]]);
  assert.equal(isStale(table, 'a', { command: 'echo own' }, ['packages/b/index.mjs', 'tests/run.mjs']), false);
  assert.equal(isStale(table, 'a', { command: 'echo own' }, ['packages/a/index.mjs']), true);
  assert.equal(isStale(table, 'a', { command: 'echo old' }, []), true);
  writeFileSync(join(dir, 'structure.json'), JSON.stringify(table));
  const git = (...args) => assert.equal(spawnSync('git', ['-C', dir, ...args]).status, 0);
  const save = message => { git('add', '--', '.'); git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', message); };
  save('start');
  await t.test('the server runs it when safe', async run => {
    const address = await serve(run, dir, ['--run-checks']);
    let a;
    for (let tries = 0; tries < 100 && !a?.checks[0].result; tries++) {
      await new Promise(resolve => setTimeout(resolve, 100));
      a = (await (await fetch(`${address}page?folder=packages`)).json()).boxes.find(box => box.folder === 'packages/a');
    }
    assert.deepEqual([a.status, a.checks.map(check => [check.name, check.result, check.stale])], ['passed', [['a', 'passed', false]]]);
    const station = (await (await fetch(`${address}map`)).json()).stations.find(item => item.name === 'a');
    assert.deepEqual([station.kind === 'check', station.status, station.checks.map(check => check.name)], [false, 'passed', ['a']]);
  });
  writeFileSync(join(dir, 'packages/a/index.mjs'), 'export const changed = 1;\n');
  save('change a');
  const replies = session(dir, [{ method: 'tools/call', params: { name: 'crete_page', arguments: { folder: 'packages' } } }]);
  const a = JSON.parse(replies[0].result.content[0].text).boxes.find(box => box.folder === 'packages/a');
  assert.deepEqual(a.checks.map(check => [check.name, check.result, check.stale]), [['a', 'passed', true]]);
});

test('work under way is measured from the workspaces: the files each changed, their boxes, and what the gate did', t => {
  const { dir, table } = world(t);
  const git = (where, ...args) => spawnSync('git', ['-C', where, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' }).stdout.trim();
  git(dir, 'commit', '-qm', 'start');
  git(dir, 'branch', '-M', 'main');
  const home = mkdtempSync(join(tmpdir(), 'workspaces-'));
  t.after(() => { rmSync(home, { recursive: true, force: true }); delete process.env.CRETE_WORKSPACES; });
  process.env.CRETE_WORKSPACES = home;
  const clone = (branch) => {
    const at = join(home, basename(dir), branch);
    mkdirSync(join(at, '..'), { recursive: true });
    git(dir, 'clone', '-q', dir, at);
    git(at, 'checkout', '-q', '-b', branch);
    return at;
  };
  // One worker committed a change to a and is at the gate; another has only an uncommitted new file in b.
  const one = clone('agent/one'), two = clone('two');
  writeFileSync(join(one, 'packages/a/index.mjs'), 'export {};\n');
  git(one, 'commit', '-qam', 'change a');
  writeFileSync(join(two, 'packages/b/new.mjs'), '');
  const ledger = join(home, basename(dir), '.gate');
  mkdirSync(ledger);
  const db = new DatabaseSync(join(ledger, 'gate.sqlite'));
  db.exec('CREATE TABLE proposals (seq INTEGER PRIMARY KEY, message TEXT, state TEXT, reason TEXT)');
  db.prepare('INSERT INTO proposals (message, state) VALUES (?, ?)').run(JSON.stringify({ candidate: git(one, 'rev-parse', 'HEAD') }), 'checking');
  db.close();

  const items = work(dir);
  assert.deepEqual(items.map(item => [item.name, item.files, item.gate?.waiting ?? null]), [
    ['agent/one', ['packages/a/index.mjs'], true],
    ['two', ['packages/b/new.mjs'], null],
  ]);
  const view = page(table, scan(dir, table), 'packages', { work: workByPiece(table, items) });
  const box = folder => view.boxes.find(item => item.folder === folder);
  assert.deepEqual(box('packages/a').work.map(entry => [entry.name, entry.gate.state]), [['agent/one', 'checking']]);
  assert.deepEqual(box('packages/b').work.map(entry => entry.name), ['two']);
  const rejected = new DatabaseSync(join(ledger, 'gate.sqlite'));
  rejected.prepare('UPDATE proposals SET state = ?, reason = ?').run('rejected', 'this changes the rules; land it with crete-workspace land <branch> --owner');
  rejected.close();
  assert.equal(work(dir)[0].gate.reason, "this changes the rules; land it with crete-workspace land 'agent/one' --owner");
  assert.equal(work(dir)[0].gate.waiting, false);
});

test('a proposal is measured against the code: not started, contradicted where the code went another way, built, worked', t => {
  const { dir, table } = world(t);
  const row = extra => ({ paths: ['packages/c/**'], kind: 'runtime', consumes: ['middle'], produces: ['output'], imports: { runtime: [], test: [] }, launches: [], external: { runtime: [], test: [] }, readers: ['node'], ...extra });
  const proposal = extra => ({ why: 'c turns middle into output faster', checks: ['unit'], table: { pieces: { c: row(extra) } } });
  const statusOf = (p, state) => measure(dir, table, p, state);

  const fresh = statusOf(proposal());
  assert.equal(fresh.status, 'not started');
  assert.deepEqual(proposedPage(dir, table, scan(dir, table), proposal(), 'packages').boxes.filter(box => box.proposed).map(box => [box.folder, box.status]), [['packages/c', 'planned']]);
  assert.deepEqual(fresh.items.map(item => [item.kind, item.name ?? `${item.from}>${item.to}`, item.built]), [['piece', 'c', false], ['link', 'a>c', false]]);

  // The code arrives, importing a without the proposal saying so: the code went another way.
  mkdirSync(join(dir, 'packages/c'));
  writeFileSync(join(dir, 'packages/c/index.mjs'), "import '../a/index.mjs';\n");
  assert.equal(spawnSync('git', ['-C', dir, 'add', '--', '.']).status, 0);
  const off = statusOf(proposal());
  assert.equal(off.status, 'contradicted');
  assert.match(off.problems.join('\n'), /packages\/c\/index\.mjs/);

  const said = proposal({ imports: { runtime: [{ piece: 'a', paths: ['packages/a/index.mjs'] }], test: [] } });
  assert.equal(statusOf(said).status, 'built');
  assert.equal(statusOf(said, { results: { unit: { result: 'failed', at: 1 } } }).status, 'failed');
  assert.equal(statusOf(said, { results: { unit: { result: 'passed', at: 1 } } }).status, 'worked');
  assert.equal(statusOf(said, { results: { unit: { result: 'passed', at: 1 } }, stale: new Set(['unit']) }).status, 'built');
  assert.equal(statusOf({ ...said, extra: 1 }).status, 'invalid');
  assert.deepEqual(statusOf({ why: 'nothing to build' }).problems, ['table must be an object: a JSON merge patch of structure.json']);

  const view = proposedPage(dir, table, scan(dir, table), said, 'packages');
  assert.deepEqual(view.boxes.filter(box => box.proposed).map(box => box.folder), ['packages/c']);
  assert.deepEqual(view.arrows.find(arrow => arrow.from === 'packages/a' && arrow.to === 'packages/c').proposed, ['middle']);
  const gone = proposedPage(dir, table, scan(dir, table), { table: { pieces: { b: null, a: { produces: ['output'] } } } }, 'packages');
  assert.deepEqual(gone.boxes.filter(box => box.removed).map(box => box.folder), ['packages/b']);
});

// The view server on DIR, with ARGS; resolves to its address once it listens.
async function serve(t, dir, args) {
  const child = spawn(process.execPath, [server, dir, '--port', '0', ...args], { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => child.kill());
  return new Promise((resolve, reject) => {
    child.stdout.on('data', chunk => { const found = String(chunk).match(/http:\S+\//); if (found) resolve(found[0]); });
    child.on('exit', reject);
  });
}

test('the view server runs no check, safe or not, unless started with --run-checks', async t => {
  const { dir, table } = world(t, { unit: { guards: ['a'], command: 'touch ran', safe: true } });
  writeFileSync(join(dir, 'structure.json'), JSON.stringify(table));
  for (const args of [['add', '--', '.'], ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'start']]) assert.equal(spawnSync('git', ['-C', dir, ...args]).status, 0);
  const address = await serve(t, dir, []);
  await new Promise(resolve => setTimeout(resolve, 1500));
  const body = await (await fetch(`${address}page?folder=packages`)).json();
  assert.equal(body.runsChecks, false);
  assert.deepEqual(body.boxes.find(box => box.folder === 'packages/a').checks.map(check => [check.name, check.result ?? null, check.running]), [['unit', null, false]]);
  assert.equal(existsSync(join(dir, 'ran')), false);
});

test('the view server runs only checks the table marks safe and keeps their results', async t => {
  const { dir, table } = world(t, {
    unit: { guards: ['a'], command: 'echo measured; exit 3', safe: true },
    paid: { guards: ['b'], command: 'touch ran-unsafe' },
  });
  writeFileSync(join(dir, 'structure.json'), JSON.stringify(table));
  for (const args of [['add', '--', '.'], ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'start']]) assert.equal(spawnSync('git', ['-C', dir, ...args]).status, 0);
  const address = await serve(t, dir, ['--run-checks']);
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

  // Agents read the same measured state over MCP, without the server.
  const replies = session(dir, [
    { method: 'initialize', params: { protocolVersion: '2025-06-18' } }, { method: 'notifications/initialized' },
    { method: 'tools/list' }, { method: 'tools/call', params: { name: 'crete_map' } }, { method: 'no/such' },
  ]);
  assert.equal(replies[0].result.serverInfo.name, 'crete');
  assert.deepEqual(replies[2].result.tools.map(tool => tool.name), ['crete_brief', 'crete_map', 'crete_page', 'crete_roads', 'crete_api', 'crete_inside', 'crete_data', 'crete_proposals', 'crete_work', 'crete_check', 'crete_gaps', 'crete_descriptions', 'crete_diff']);
  const stations = Object.fromEntries(JSON.parse(replies[3].result.content[0].text).stations.map(station => [station.name, station]));
  assert.deepEqual([stations.a.status, stations.a.checks[0].result, stations.b.status], ['failed', 'failed', 'unmeasured']);
  assert.deepEqual(stations.a.produces, ['middle']);
  assert.equal(replies[4].error.code, -32601);
  assert.equal(1 in replies, false);
});

test('a check runs without the terminal\'s environment, and a later result stored by a landing replaces the view\'s own', async t => {
  const { dir, table } = world(t, { unit: { guards: ['a'], command: 'test -z "$COLORTERM$CRETE_ODD" && exit 3; exit 4', safe: true } });
  writeFileSync(join(dir, 'structure.json'), JSON.stringify(table));
  for (const args of [['add', '--', '.'], ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'start']]) assert.equal(spawnSync('git', ['-C', dir, ...args]).status, 0);
  process.env.CRETE_ODD = 'x';
  t.after(() => { delete process.env.CRETE_ODD; });
  const address = await serve(t, dir, ['--run-checks']), store = join(dir, '.git', 'crete', 'checks.json');
  const shown = async wanted => {
    for (let tries = 0; tries < 100; tries++) {
      const a = (await (await fetch(`${address}page?folder=packages`)).json()).boxes.find(box => box.folder === 'packages/a');
      if (a.checks[0].result === wanted && !a.checks[0].running) return a;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.fail(`the view never showed ${wanted}`);
  };
  await shown('failed');
  const stored = JSON.parse(readFileSync(store, 'utf8'));
  assert.equal(stored.unit.exitCode, 3);
  writeFileSync(store, JSON.stringify({ unit: { ...stored.unit, result: 'passed', exitCode: 0, at: Date.now() } }));
  assert.equal((await shown('passed')).status, 'passed');
});

test('a plan says what data it newly passes, in the table\'s words, with who gives and who takes it', t => {
  const { table } = fixture(t);
  const plan = { table: { artifacts: { light: { meaning: 'How bright it is.', contract: 'contracts/flow.md' }, unused: { meaning: 'Nobody takes it.', contract: 'contracts/flow.md' } }, pieces: { a: { produces: ['middle', 'light'] }, b: { consumes: ['middle', 'light'] } } } };
  assert.deepEqual(addedData(table, plan), [{ name: 'light', meaning: 'How bright it is.', from: ['a'], to: ['b'] }]);
  assert.deepEqual(addedData(table, { table: {} }), []);
});
