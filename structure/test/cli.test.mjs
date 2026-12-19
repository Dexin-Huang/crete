import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { fixture } from './fixtures.mjs';
import { diagramBlock } from '../draw.mjs';
import { readLegacyTable } from '../legacy.mjs';
import { scan } from '../scan.mjs';

const packageRoot = fileURLToPath(new URL('../', import.meta.url));
const cli = join(packageRoot, 'cli.mjs');
const run = (cwd, ...args) => spawnSync(process.execPath, [cli, ...args], { cwd, encoding: 'utf8' });
function project(t) {
  const result = fixture(t);
  writeFileSync(join(result.dir, 'structure.json'), JSON.stringify(result.table));
  return result;
}

test('package declares its v1 bin, exports and standalone runtime dependency', () => {
  const pkg = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8'));
  assert.equal(pkg.name, '@crete/structure');
  assert.match(pkg.version, /^1\.\d+\.\d+$/);
  assert.ok(!pkg.private);
  assert.equal(pkg.bin.structure, './cli.mjs');
  assert.equal(pkg.exports['./scan'], './scan.mjs');
  assert.equal(pkg.dependencies.typescript, '5.9.3');
});

test('check and inventory run against cwd, positional root, or --root', t => {
  const { dir } = project(t);
  for (const [cwd, args] of [[dir, ['check']], [packageRoot, ['check', dir]], [packageRoot, ['check', '--root', dir]]]) {
    const result = run(cwd, ...args);
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.match(result.stdout, /Structure: [1-9][0-9]* files checked/);
    assert.match(result.stdout, /outside dependency coverage/);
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
  for (const args of [['check'], ['scan', '--json'], ['inventory']]) assert.equal(run(dir, ...args).status, 1);
  assert.match(JSON.parse(run(dir, 'scan', '--json').stdout).problems.join('\n'), /import -> b/);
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

test('legacy checkout entry points still work from an external repository', t => {
  const { dir } = project(t);
  for (const entry of ['scan.mjs', 'draw.mjs']) {
    const result = spawnSync(process.execPath, [join(packageRoot, entry)], { cwd: dir, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr + result.stdout);
  }
});

test('packaged selftest needs no governed table', () => {
  const result = run(packageRoot, 'selftest', '--json');
  assert.equal(result.status, 0, result.stderr + result.stdout);
  const report = JSON.parse(result.stdout);
  assert.equal(report.failed, 0);
  assert.ok(report.passed >= 42);
});

test('legacy checkout commands accept pre-registry assignments while packaged v1 requires readers', t => {
  const { dir, table } = project(t);
  for (const row of Object.values(table.pieces)) delete row.readers;
  writeFileSync(join(dir, 'structure.json'), JSON.stringify(table));
  assert.equal(run(dir, 'check').status, 1);
  for (const entry of ['scan.mjs', 'draw.mjs']) {
    const result = spawnSync(process.execPath, [join(packageRoot, entry)], { cwd: dir, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr + result.stdout);
  }
  assert.equal(readFileSync(join(dir, 'structure.json'), 'utf8'), JSON.stringify(table));
});

test('legacy tables leave Rust files outside coverage while explicit v1 tables use the full registry', t => {
  const sources = ['packages/a/lib.rs', 'packages/a/Cargo.toml'];
  const { dir, table } = fixture(t, {
    [sources[0]]: '',
    [sources[1]]: '[package]\nname = "a"\nedition = "2021"\n',
  });
  const legacy = join(packageRoot, 'scan.mjs');
  for (const explicit of [true, false]) {
    if (!explicit) for (const row of Object.values(table.pieces)) delete row.readers;
    const json = JSON.stringify(table);
    writeFileSync(join(dir, 'structure.json'), json);
    const checked = spawnSync(process.execPath, [legacy], { cwd: dir, encoding: 'utf8' });
    assert.equal(checked.status, explicit ? 1 : 0, checked.stderr + checked.stdout);
    const inventory = spawnSync(process.execPath, [legacy, '--inventory'], { cwd: dir, encoding: 'utf8' });
    assert.equal(inventory.status, 0, inventory.stderr);
    const result = JSON.parse(inventory.stdout);
    assert.deepEqual(scan(dir, readLegacyTable(dir)), result);
    for (const file of sources) {
      assert.equal(result.outsideCoverage.includes(file), !explicit, file);
      assert.ok(!result.files.includes(file), file);
    }
    assert.deepEqual(result.problems, explicit ? sources.slice().reverse().map(file => `${file}: no assigned reader for supported file`) : []);
    assert.equal(readFileSync(join(dir, 'structure.json'), 'utf8'), json);
  }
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
