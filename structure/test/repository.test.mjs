import '../mirror/mirror.test.mjs';
import '../mirror/rust.test.mjs';
import '../mirror/pins.test.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fixture } from './fixtures.mjs';
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { scan } from '../scan.mjs';
import { checkDiagram } from '../draw.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const policy = JSON.parse(readFileSync(join(root, 'structure.json'), 'utf8'));

test('the repository follows its dependency table', () => {
  const result = scan(root, policy);
  assert.ok(result.files.length > 0, 'scan must include tracked code');
  assert.deepEqual(result.problems, []);
});

test('the committed drawing matches the table and the code', () => {
  const problem = checkDiagram(readFileSync(join(root, 'docs/FACTORY.md'), 'utf8'), policy, scan(root, policy));
  assert.equal(problem, undefined, 'regenerate docs/FACTORY.md with node structure/cli.mjs draw');
});


test('packed package installs and checks an outside project without the Crete tree', t => {
  const { dir, table } = fixture(t);
  const artifacts = join(dir, 'tarballs');
  mkdirSync(artifacts);
  const env = { ...process.env, npm_config_cache: join(dir, 'npm-cache') };
  const npm = (cwd, args) => {
    const result = spawnSync('npm', args, { cwd, env, encoding: 'utf8', timeout: 60000 });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    return result.stdout;
  };
  const pack = cwd => JSON.parse(npm(dir, ['pack', cwd, '--ignore-scripts', '--json', '--pack-destination', artifacts]))[0];
  const packed = pack(join(root, 'structure'));
  assert.equal(packed.name, '@crete/structure');
  assert.match(packed.version, /^1\.\d+\.\d+$/);
  assert.ok(packed.files.some(file => file.path === 'readers/node.mjs'));
  assert.ok(packed.files.some(file => file.path === 'readers/rust.mjs'));
  assert.ok(packed.files.some(file => file.path === 'readers/python.mjs'));
  assert.ok(packed.files.some(file => file.path === 'test/review.test.mjs'));
  assert.ok(!packed.files.some(file => file.path === 'test/repository.test.mjs'));
  const dependencies = ['typescript', 'minimatch', 'brace-expansion', 'balanced-match', '@isaacs/nonrecursive-glob-match'].map(name =>
    pack(dirname(createRequire(import.meta.url).resolve(`${name}/package.json`))));
  for (const name of ['@lezer/rust', '@lezer/python', '@lezer/common', '@lezer/lr', '@lezer/highlight', 'smol-toml']) {
    dependencies.push(pack(dirname(dirname(createRequire(import.meta.url).resolve(name)))));
  }
  npm(dir, ['install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund', '--package-lock=false', join(artifacts, packed.filename), ...dependencies.map(dependency => join(artifacts, dependency.filename))]);
  writeFileSync(join(dir, 'structure.json'), JSON.stringify(table));
  const installed = join(dir, 'node_modules/.bin/structure');
  assert.ok(lstatSync(installed).isSymbolicLink());
  for (const args of [['check'], ['inventory'], ['selftest']]) {
    const result = spawnSync(installed, args, { cwd: dir, env, encoding: 'utf8', timeout: 60000 });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    if (args[0] === 'check') assert.equal(result.stdout, 'Structure: 2 files checked\nDoes not fit: 4 stray, 2 unwatched; structure gaps lists them\n1 tracked files outside dependency coverage; use inventory for paths\n');
    if (args[0] === 'inventory') assert.deepEqual(JSON.parse(result.stdout).problems, []);
    if (args[0] === 'selftest') assert.match(result.stdout, /^Selftest: [1-9][0-9]* passed, 0 failed\n$/);
  }
  writeFileSync(join(dir, 'packages/a/index.mjs'), "import '../b/index.mjs';");
  const violation = spawnSync(installed, ['check'], { cwd: dir, env, encoding: 'utf8' });
  assert.equal(violation.status, 1);
  assert.equal(violation.stdout, 'packages/a/index.mjs (runtime): import -> b [packages/b/index.mjs]\nDoes not fit: 4 stray, 2 unwatched; structure gaps lists them\n1 tracked files outside dependency coverage; use inventory for paths\n');
  const invalid = spawnSync(installed, ['bad-command'], { cwd: dir, env, encoding: 'utf8' });
  assert.equal(invalid.status, 2);
  assert.match(invalid.stderr, /^usage: structure /);
  const imports = spawnSync(process.execPath, ['--input-type=module', '-e', "import { scan, draw, checkFlows, validateTable } from '@crete/structure'; if (![scan, draw, checkFlows, validateTable].every(fn => typeof fn === 'function')) process.exit(1)"], { cwd: dir, encoding: 'utf8' });
  assert.equal(imports.status, 0, imports.stderr);
  writeFileSync(join(dir, 'packages/a/index.mjs'), '');
  writeFileSync(join(dir, 'packages/a/platform.ts'), 'export function platform(signal: AbortSignal, env: NodeJS.ProcessEnv): Promise<void> { throw 0; }');
  assert.equal(spawnSync('git', ['add', '--', 'packages/a/platform.ts'], { cwd: dir }).status, 0);
  const inventory = spawnSync(installed, ['inventory'], { cwd: dir, env, encoding: 'utf8', timeout: 60000 });
  assert.equal(inventory.status, 0, inventory.stderr);
  const pin = JSON.parse(inventory.stdout).pins.find(pin => pin.fn === 'platform');
  assert.deepEqual(pin.takes, ['builtin:AbortSignal', 'builtin:NodeJS.ProcessEnv']);
  assert.deepEqual(pin.gives, ['builtin:Promise']);
  assert.equal(pin.unresolved, undefined);
});
