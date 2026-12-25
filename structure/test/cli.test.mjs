import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { fixture } from './fixtures.mjs';
import { diagramBlock } from '../draw.mjs';

const packageRoot = fileURLToPath(new URL('../', import.meta.url));
const cli = join(packageRoot, 'cli.mjs');
const run = (cwd, ...args) => spawnSync(process.execPath, [cli, ...args], { cwd, encoding: 'utf8' });
function project(t) {
  const result = fixture(t);
  writeFileSync(join(result.dir, 'structure.json'), JSON.stringify(result.table));
  return result;
}

test('apply-proposal merges the table, validates the code, and leaves invalid patches unwritten', t => {
  const { dir, table } = project(t);
  mkdirSync(join(dir, 'proposals'));
  const file = join(dir, 'proposals/change.json');
  const patch = { why: 'Permit the intended dependency', checks: [], table: { pieces: { a: { imports: { runtime: ['b'] } } } } };
  writeFileSync(join(dir, 'packages/a/index.mjs'), "import '../b/index.mjs';\n");
  writeFileSync(file, JSON.stringify(patch));
  const applied = run(dir, 'apply-proposal', 'proposals/change.json');
  assert.equal(applied.status, 0, applied.stderr + applied.stdout);
  const updated = JSON.parse(readFileSync(join(dir, 'structure.json'), 'utf8'));
  assert.deepEqual(updated.pieces.a.imports.runtime, ['b']);
  assert.deepEqual(updated.pieces.a.imports.test, table.pieces.a.imports.test);
  assert.equal(run(dir, 'check').status, 0);
  const saved = readFileSync(join(dir, 'structure.json'), 'utf8');
  for (const table of [{ pieces: { a: { imports: { runtime: [] } } } }, { pieces: { b: null } }, { version: 99 }]) {
    writeFileSync(file, JSON.stringify({ table }));
    const refused = run(packageRoot, 'apply-proposal', file, '--root', dir);
    assert.equal(refused.status, 1, refused.stderr + refused.stdout);
    assert.equal(readFileSync(join(dir, 'structure.json'), 'utf8'), saved);
  }
  for (const [proposal, message] of [[[], 'a proposal is a JSON object'], [{ why: 'x' }, 'table must be an object'], [{ table: {}, plan: 1 }, 'unknown field plan']]) {
    writeFileSync(file, JSON.stringify(proposal));
    const refused = run(dir, 'apply-proposal', 'proposals/change.json');
    assert.equal(refused.status, 1, refused.stderr + refused.stdout);
    assert.match(refused.stderr, new RegExp(message));
    assert.equal(readFileSync(join(dir, 'structure.json'), 'utf8'), saved);
  }
  assert.equal(run(dir, 'apply-proposal').status, 2);
  assert.equal(run(dir, 'apply-proposal', 'missing.json').status, 2);
});

test('package declares its v1 bin, exports and standalone runtime dependency', () => {
  const pkg = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8'));
  assert.equal(pkg.name, '@crete/structure');
  assert.match(pkg.version, /^1\.\d+\.\d+$/);
  assert.ok(!pkg.private);
  assert.equal(pkg.bin.structure, './cli.mjs');
  assert.deepEqual(pkg.exports, { '.': './index.mjs', './scan': './scan.mjs', './flows': './flows.mjs', './draw': './draw.mjs', './schema': './schema.mjs' });
  assert.deepEqual(pkg.scripts, { test: 'node --test test/*.test.mjs', selftest: 'node cli.mjs selftest' });
  assert.equal(pkg.dependencies.typescript, '5.9.3');
});

test('check and inventory run against cwd, positional root, or --root', t => {
  const { dir } = project(t);
  for (const [cwd, args] of [[dir, ['check']], [packageRoot, ['check', dir]], [packageRoot, ['check', '--root', dir]]]) {
    const result = run(cwd, ...args);
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.equal(result.stdout, 'Structure: 2 files checked\nDoes not fit: 1 stray, 2 unwatched; structure gaps lists them\n1 tracked files outside dependency coverage; use inventory for paths\n');
  }
  for (const args of [['scan', '--json'], ['inventory']]) {
    const result = run(dir, ...args);
    assert.equal(result.status, 0, result.stderr);
    const inventory = JSON.parse(result.stdout);
    assert.deepEqual(inventory.problems, []);
    assert.equal(inventory.files.length, 2);
    assert.ok(inventory.outsideCoverage.includes('contracts/flow.md'));
  }
});

test('CLI distinguishes findings, invalid invocation and unreadable input', t => {
  const { dir, table } = project(t);
  writeFileSync(join(dir, 'packages/a/index.mjs'), "import '../b/index.mjs';");
  for (const args of [['check'], ['scan', '--json'], ['inventory']]) {
    const result = run(dir, ...args);
    assert.equal(result.status, 1);
    if (args[0] === 'check') assert.equal(result.stdout, 'packages/a/index.mjs (runtime): import -> b [packages/b/index.mjs]\nDoes not fit: 1 stray, 2 unwatched; structure gaps lists them\n1 tracked files outside dependency coverage; use inventory for paths\n');
    else assert.deepEqual(JSON.parse(result.stdout).problems, ['packages/a/index.mjs (runtime): import -> b [packages/b/index.mjs]']);
  }
  for (const args of [[], ['unknown'], ['check', '--wat'], ['check', '--json'], ['draw', '--level', '0'], ['scan'], ['selftest', '--focus', 'x'], ['check', dir, '--root', dir]]) {
    assert.equal(run(dir, ...args).status, 2, JSON.stringify(args));
  }
  writeFileSync(join(dir, 'structure.json'), '{ broken');
  assert.equal(run(dir, 'check').status, 2);
  writeFileSync(join(dir, 'structure.json'), JSON.stringify({ ...table, version: 2 }));
  assert.equal(run(dir, 'check').status, 1);
  assert.equal(run(dir, 'draw').status, 1);
  assert.equal(run(dir, 'check', join(dir, 'absent')).status, 2);
});

test('draw supports focus, depth and document checks relative to the governed root', t => {
  const { dir, table, result } = project(t);
  const options = { focus: 'packages', depth: 2 };
  writeFileSync(join(dir, 'diagram.md'), diagramBlock(table, result, options));
  const args = ['draw', dir, '--focus', 'packages', '--depth', '2', '--check', 'diagram.md'];
  assert.equal(run(packageRoot, ...args).status, 0);
  writeFileSync(join(dir, 'diagram.md'), 'stale');
  assert.equal(run(packageRoot, ...args).status, 1);
  assert.match(run(dir, 'draw', '--level', '2').stdout, /^flowchart LR/);
});



test('packaged selftest needs no governed table', () => {
  const result = run(packageRoot, 'selftest', '--json');
  assert.equal(result.status, 0, result.stderr + result.stdout);
  const report = JSON.parse(result.stdout);
  assert.equal(report.failed, 0);
  assert.ok(report.passed >= 42);
});





for (const [name, manifest] of [
  ['invalid TOML', '[package\n'],
  ['missing package name', '[package]\nedition = "2021"\n'],
  ['invalid dependency path', '[package]\nname = "a"\nedition = "2021"\n[dependencies]\nb = { path = 1 }\n'],
  ['invalid workspace members', '[workspace]\nmembers = 1\n'],
]) for (const assigned of [false, true]) test(`malformed Cargo manifests (${name}) are findings with rust ${assigned ? 'assigned' : 'unassigned'}`, t => {
  const file = 'packages/a/Cargo.toml';
  const { dir, table } = fixture(t, {
    [file]: '[package]\nname = "a"\nedition = "2021"\n',
    'packages/b/Cargo.toml': '[package]\nname = "b"\nedition = "2021"\n',
    'packages/a/index.mjs': "import '../b/index.mjs';",
  }, table => { if (assigned) for (const row of Object.values(table.pieces)) row.readers.push('rust'); });
  writeFileSync(join(dir, 'structure.json'), JSON.stringify(table));
  writeFileSync(join(dir, file), manifest);
  for (const command of ['check', 'inventory']) {
    const result = run(dir, command);
    assert.equal(result.status, 1, result.stderr + result.stdout);
    assert.equal(result.stderr, '');
    if (command === 'check') continue;
    const inventory = JSON.parse(result.stdout);
    assert.equal(inventory.problems.length, assigned ? 2 : 3);
    assert.ok(inventory.problems.includes('packages/a/index.mjs (runtime): import -> b [packages/b/index.mjs]'));
    if (assigned) assert.match(inventory.problems.join('\n'), /rust reader setup: packages\/a\/Cargo.toml:/);
    else for (const file of ['packages/a/Cargo.toml', 'packages/b/Cargo.toml']) {
      assert.ok(inventory.problems.includes(`${file}: no assigned reader for supported file`));
    }
  }
});

test('--table reads an alternate table without changing the governed table', t => {
  const { dir, table } = project(t);
  const caller = fixture(t).dir;
  mkdirSync(join(caller, 'tables'));
  const alternate = join(caller, 'tables/alternate.json');
  table.pieces.a.external.runtime = ['allowed'];
  table.pieces.a.dynamic = { runtime: 'Fixture module selection.' };
  writeFileSync(alternate, JSON.stringify(table));
  writeFileSync(join(dir, 'packages/a/index.mjs'), "import 'allowed'; import(selected);");
  const original = readFileSync(join(dir, 'structure.json'), 'utf8');
  assert.equal(run(dir, 'check').status, 1);
  for (const args of [['check'], ['inventory'], ['scan', '--json'], ['draw']]) {
    const result = run(caller, ...args, dir, '--table', 'tables/alternate.json');
    assert.equal(result.status, 0, result.stderr + result.stdout);
    if (args[0] === 'draw') {
      assert.match(result.stdout, /a: runtime dynamic/);
      assert.notEqual(result.stdout, run(dir, 'draw').stdout);
    }
  }
  assert.equal(readFileSync(join(dir, 'structure.json'), 'utf8'), original);
});
