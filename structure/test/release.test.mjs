import { validateTable } from '../schema.mjs';
import { checkFlows } from '../flows.mjs';
import { symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixture } from './fixtures.mjs';

const source = text => ({ 'packages/a/index.mjs': text });
const launch = (target, detail = target) => `packages/a/index.mjs (runtime): launch -> ${target} [${detail}]`;

test('v1.1: strings, globs and fixture paths never launch', t => {
  assert.deepEqual(fixture(t, source(`const paths = ['../b/index.mjs', '**/*.rs', 'lost.mjs'];`)).result.edges, []);
});

for (const operation of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) {
  test(`v1.1: child_process ${operation} aliases launch extensionless targets`, t => {
    const args = operation.startsWith('exec') && !operation.startsWith('execFile') ? `'../b/run'` : operation === 'fork' ? `'../b/run'` : `'node', ['../b/run']`;
    const { result } = fixture(t, { ...source(`import { ${operation} as run } from 'node:child_process'; run(${args});`), 'packages/b/run': '' });
    assert.deepEqual(result.problems, [launch('b', 'packages/b/run')]);
  });
}
for (const binding of [
  `import * as cp from 'node:child_process'; const run = cp.spawn;`,
  `import cp from 'child_process'; const { spawn: run } = cp;`,
  `const { spawn: run } = require('node:child_process');`,
  `const cp = require('child_process'); const run = cp['spawn'];`,
]) test(`v1.1: launch binding ${binding}`, t => {
  const problems = fixture(t, { ...source(`${binding} run('node', ['../b/run']);`), 'packages/b/run': '' }).result.problems;
  if (binding === `const { spawn: run } = require('node:child_process');`) assert.deepEqual(problems, [launch('b', 'packages/b/run')]);
  else assert.ok(problems.some(problem => problem.includes('computed ->')));
});

test('v1.1: unresolved and unowned launches are findings', t => {
  assert.deepEqual(fixture(t, source(`import { spawn } from 'node:child_process'; spawn('node', [target]);`)).result.problems,
    ["packages/a/index.mjs (runtime): computed -> spawn('node', [target])"]);
  assert.deepEqual(fixture(t, { ...source(`import { fork } from 'node:child_process'; fork('../../lost');`), lost: '' }).result.problems,
    ['packages/a/index.mjs (runtime): unowned-launch -> lost']);
});

test('v1.1: unrelated functions named spawn are not launch operations', t => {
  assert.deepEqual(fixture(t, source(`function spawn() {} spawn('../b/run');`)).result.edges, []);
});

test('v1.1: duplicate bindings cannot supply a launch target across scopes', t => {
  const { result } = fixture(t, source(`import { fork } from 'node:child_process';
    function first() { const target = '../b/run'; fork(target); }
    function second() { const target = './safe'; }
  `));
  assert.deepEqual(result.problems, ['packages/a/index.mjs (runtime): computed -> fork(target)']);
});

for (const expression of [
  `createRequire(import.meta.url)('../b/index.mjs')`,
  `require.resolve('../b/index.mjs')`,
  `import.meta.resolve('../b/index.mjs')`,
]) test(`v1.1: resolver import ${expression}`, t => {
  const text = `import { createRequire } from 'node:module'; ${expression};`;
  assert.deepEqual(fixture(t, source(text)).result.problems, ['packages/a/index.mjs (runtime): import -> b [packages/b/index.mjs]']);
});
for (const expression of ['createRequire(import.meta.url)(target)', 'require.resolve(target)', 'import.meta.resolve(target)']) {
  test(`v1.1: unresolved resolver import ${expression}`, t => {
    assert.deepEqual(fixture(t, source(`import { createRequire } from 'node:module'; ${expression};`)).result.problems,
      [`packages/a/index.mjs (runtime): computed -> ${expression}`]);
  });
}

for (const file of ['loose.json', 'package.json', 'Cargo.toml', 'loose.custom']) test(`v1.1: reader-claimed ${file} requires an owner`, t => {
  const readers = [{ name: 'node', files: ['**/*.mjs', '**/*.json', '**/Cargo.toml', '**/*.custom'], edges: () => [] }];
  const { result } = fixture(t, { [file]: '{}' }, () => {}, readers);
  assert.deepEqual(result.problems, [`${file}: expected one owner, found 0`]);
  assert.ok(!result.outsideCoverage.includes(file));
});

test('v1.1: files no reader claims are outside coverage regardless of extension', t => {
  const { result } = fixture(t, { 'loose.py': '', 'loose.sh': '' });
  assert.deepEqual(result.problems, []);
  assert.deepEqual(result.outsideCoverage, ['contracts/flow.md', 'loose.py', 'loose.sh']);
});

for (const file of ['packages/a/config.json', 'packages/a/my-package-lock.json', 'packages/a/package.json']) test(`v1.1: malformed ${file} is unresolved`, t => {
  assert.deepEqual(fixture(t, { [file]: '{broken' }).result.problems, [`${file} (runtime): invalid -> unparseable JSON`]);
});

test('v1.1: only the exact package-lock basename is excluded', t => {
  const { result } = fixture(t, { 'packages/a/my-package-lock.json': '{"command":["node","../b/run"]}', 'packages/a/package-lock.json': '{broken', 'packages/b/run': '' }, table => { table.launchFiles = ['packages/a/*.json']; });
  assert.deepEqual(result.problems, ['packages/a/my-package-lock.json (runtime): launch -> b [packages/b/run]']);
});

test('v1.1: Rust recovery errors are unresolved', t => {
  const { result } = fixture(t, { 'packages/a/Cargo.toml': '[package]\nname="a"\nedition="2021"', 'packages/a/src/lib.rs': 'use foo::{;\n' }, table => { table.pieces.a.readers.push('rust'); });
  assert.deepEqual(result.problems, ['packages/a/src/lib.rs (runtime): invalid -> unparseable Rust']);
});

for (const section of ['dev-dependencies', 'build-dependencies']) test(`v1.1: Rust ${section} edges have test phase`, t => {
  const { result } = fixture(t, { 'packages/a/Cargo.toml': `[package]\nname="a"\nedition="2021"\n[${section}]\nhelper="1"` }, table => {
    table.pieces.a.readers.push('rust'); table.pieces.a.external.test = ['helper'];
  });
  assert.deepEqual(result.problems, []);
  assert.deepEqual(result.edges, [{ file: 'packages/a/Cargo.toml', from: 'a', phase: 'test', kind: 'external', target: 'helper', detail: '' }]);
});
for (const section of ['[lib]', '[[bin]]', '[[test]]', '[[example]]', '[[bench]]', 'build']) test(`v1.1: Cargo target ${section} creates a dependency`, t => {
  const target = section === 'build' ? 'build="../b/entry.rs"' : `${section}\npath="../b/entry.rs"`;
  const phase = ['[[test]]', '[[example]]', '[[bench]]', 'build'].includes(section) ? 'test' : 'runtime';
  const { result } = fixture(t, { 'packages/a/Cargo.toml': `[package]\nname="a"\nedition="2021"\n${target}`, 'packages/b/entry.rs': '' }, table => { table.pieces.a.readers.push('rust'); table.pieces.b.readers.push('rust'); });
  assert.deepEqual(result.problems, [`packages/a/Cargo.toml (${phase}): import -> b [packages/b/entry.rs]`]);
});
test('v1.1: non-local Cargo target paths are unresolved', t => {
  const { result } = fixture(t, { 'packages/a/Cargo.toml': '[package]\nname="a"\nedition="2021"\n[[test]]\npath="/outside.rs"' }, table => { table.pieces.a.readers.push('rust'); });
  assert.deepEqual(result.problems, ['packages/a/Cargo.toml (test): computed -> /outside.rs']);
});

test('v1.1: scanner applies contributed edge phase and detail', t => {
  const readers = [{ name: 'node', files: ['**/*.mjs'], edges: file => file === 'packages/a/index.mjs' ? [{ kind: 'import', to: 'packages/b/index.mjs', phase: 'test', detail: 'custom spelling' }] : [] }];
  const { result } = fixture(t, {}, () => {}, readers);
  assert.deepEqual(result.problems, ['packages/a/index.mjs (test): import -> b [custom spelling]']);
});

for (const field of ['guards', 'command']) test(`v1.1: schema rejects runtime ${field}`, t => {
  const { table } = fixture(t);
  table.pieces.a[field] = field === 'guards' ? ['b'] : 'check';
  assert.deepEqual(validateTable(table), [`a: ${field} is only allowed on check-kind pieces`]);
});

test('schema accepts a runtime row\'s own check', t => {
  const { table } = fixture(t);
  table.pieces.a.check = { command: 'node --test packages/a', safe: true };
  table.pieces.b.check = { command: 'node --test packages/b' };
  assert.deepEqual(validateTable(table), []);
});

for (const [label, mutate, expected] of [
  ['on a check row', table => { table.pieces.c = { ...table.pieces.b, paths: ['checks/**'], kind: 'check', guards: ['a'], command: 'exit 0', check: { command: 'exit 0' } }; }, 'c.check: only runtime blocks that are not testOnly can declare their own check'],
  ['on a testOnly row', table => { table.pieces.a.testOnly = true; table.pieces.a.check = { command: 'exit 0' }; }, 'a.check: only runtime blocks that are not testOnly can declare their own check'],
  ['with an empty command', table => { table.pieces.a.check = { command: ' ' }; }, 'a.check.command: expected a non-empty single-line string'],
  ['with a multi-line command', table => { table.pieces.a.check = { command: 'exit 0\nexit 1' }; }, 'a.check.command: expected a non-empty single-line string'],
  ['with a non-boolean safe', table => { table.pieces.a.check = { command: 'exit 0', safe: 'yes' }; }, 'a.check.safe: expected a boolean'],
  ['with an unknown field', table => { table.pieces.a.check = { command: 'exit 0', when: 'push' }; }, 'a.check: unknown field when'],
  ['that is not a map', table => { table.pieces.a.check = 'exit 0'; }, 'a.check: expected a map'],
]) test(`schema rejects an own check ${label}`, t => {
  const { table } = fixture(t);
  mutate(table);
  assert.deepEqual(validateTable(table), [expected]);
});

test('v1.1: package aliases have one owner', t => {
  const { table } = fixture(t);
  table.pieces.a.node = { names: ['@shared/pkg'] };
  table.pieces.b.node = { names: ['@shared/pkg'] };
  assert.deepEqual(validateTable(table), ['node.names @shared/pkg: expected one piece, found 2']);
});

test('v1.1: checkFlows uses the schema validator directly', () => {
  assert.deepEqual(checkFlows('/not-read', {}).problems, validateTable({}));
});

for (const symlink of [false, true]) test(`v1.1: contract must be tracked and non-symlink (${symlink})`, t => {
  const { dir, table } = fixture(t);
  const contract = 'contracts/other.md';
  if (symlink) {
    symlinkSync('flow.md', join(dir, contract));
    assert.equal(spawnSync('git', ['-C', dir, 'add', '--', contract]).status, 0);
  } else writeFileSync(join(dir, contract), 'untracked');
  table.artifacts.input.contract = contract;
  assert.deepEqual(checkFlows(dir, table).problems, ['input: contract must name a tracked non-symlink file under contractRoots']);
});

test('v1.1: dependency exceptions match their supplied owner', t => {
  const files = source("import '../b/index.mjs';");
  const { result } = fixture(t, files, table => { table.exceptions = [{ file: 'packages/a/index.mjs', from: 'b', phase: 'runtime', kind: 'import', target: 'b', detail: 'packages/b/index.mjs', reason: 'Different owner' }]; });
  assert.equal(result.problems[0], 'packages/a/index.mjs (runtime): import -> b [packages/b/index.mjs]');
  assert.equal(result.problems[1], 'stale or invalid exception: {"file":"packages/a/index.mjs","from":"b","phase":"runtime","kind":"import","target":"b","detail":"packages/b/index.mjs","reason":"Different owner"}');
});

test('v1.1: inventory rejects the unused json flag', t => {
  const { dir, table } = fixture(t);
  writeFileSync(join(dir, 'structure.json'), JSON.stringify(table));
  const result = spawnSync(process.execPath, [fileURLToPath(new URL('../cli.mjs', import.meta.url)), 'inventory', '--json', dir], { encoding: 'utf8' });
  assert.equal(result.status, 2);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /Unknown option '--json'/);
});

test('v1.1: a PATH executable is never a repository-root launch', t => {
  const { result } = fixture(t, source("import { spawn } from 'node:child_process'; spawn('git', ['status']);"), table => {
    table.pieces.root = { ...table.pieces.a, paths: ['**'] };
  });
  assert.deepEqual(result.problems, ['packages/a/index.mjs (runtime): external-program -> git']);
});

test('v1.1: test-only runtime stations need consumed verdicts', t => {
  const { dir, table } = fixture(t, {}, table => { table.pieces.a.testOnly = true; });
  assert.deepEqual(checkFlows(dir, table).dead, [{ piece: 'a', reason: 'no verdict consumed on a path to a deliverable' }]);
  table.artifacts.middle.kind = 'verdict';
  assert.deepEqual(checkFlows(dir, table), { problems: [], dead: [] });
});

test('v1.1: checks cannot guard test-only runtime pieces', t => {
  const { dir, table } = fixture(t, {}, table => {
    table.pieces.a.testOnly = true;
    table.pieces.guard = { ...table.pieces.b, paths: ['checks/**'], kind: 'check', consumes: [], produces: [], guards: ['a'], command: 'check' };
  });
  assert.deepEqual(checkFlows(dir, table).problems, ['guard: cannot guard check-kind piece a']);
});

test('v1.1: ambiguous launch aliases remain unresolved operations', t => {
  const { result } = fixture(t, source(`import { fork as run } from 'node:child_process'; function f(run) { run('../b/run'); }`));
  assert.deepEqual(result.problems, ["packages/a/index.mjs (runtime): computed -> import { fork as run } from 'node:child_process';"]);
});

test('v1.1: mutable targets and shadowed path helpers cannot invent destinations', t => {
  for (const text of [
    `import { fork } from 'node:child_process'; let target = '../b/run'; target = unknown; fork(target);`,
    `import { fork } from 'node:child_process'; import { join } from 'node:path'; function join() { return unknown; } fork(join('../b/', 'run'));`,
  ]) assert.deepEqual(fixture(t, source(text)).result.edges.map(({ kind }) => kind), ['external-program', 'computed']);
});

test('v1.1: path helper aliases resolve launch arguments', t => {
  const { result } = fixture(t, { ...source(`import { join as at } from 'node:path'; import { fork } from 'node:child_process'; fork(at('../b', 'run'));`), 'packages/b/run': '' });
  assert.deepEqual(result.problems, ['packages/a/index.mjs (runtime): launch -> b [packages/b/run]']);
});

test('v1.1: script names resolve in the declaring directory by default', t => {
  const { result } = fixture(t, { ...source("import { spawn } from 'node:child_process'; spawn('node', ['run']);"), run: '', 'packages/a/run': '' }, table => {
    table.pieces.root = { ...table.pieces.a, paths: ['**'] };
  });
  assert.deepEqual(result.problems, []);
  assert.deepEqual(result.edges.map(({ kind, target }) => [kind, target]), [['external-program', 'node']]);
});

test('v1.1: createRequire with a foreign base stays unresolved', t => {
  const call = `createRequire(new URL('../b/index.mjs', import.meta.url))('./dep.mjs')`;
  assert.deepEqual(fixture(t, source(`import { createRequire } from 'node:module'; ${call};`)).result.problems,
    [`packages/a/index.mjs (runtime): computed -> ${call}`]);
});

for (const options of ['{ cwd }', 'options']) test(`v1.1: launch working directory is unresolved for ${options}`, t => {
  const call = `spawn('node', ['./run.mjs'], ${options})`;
  assert.deepEqual(fixture(t, source(`import { spawn } from 'node:child_process'; ${call};`)).result.problems,
    [`packages/a/index.mjs (runtime): computed -> ${call}`]);
});

test('v1.1: shell inline commands retain uncertainty', t => {
  assert.deepEqual(fixture(t, source(`import { exec } from 'node:child_process'; exec('sh -c "node ../b/run.mjs"');`)).result.problems,
    ['packages/a/index.mjs (runtime): external-program -> sh', `packages/a/index.mjs (runtime): computed -> exec('sh -c "node ../b/run.mjs"')`]);
});

test('v1.1: inline Node programs cannot silently pass', t => {
  const call = `spawn('node', ['-e', "require('../b/run.mjs')"])`;
  assert.deepEqual(fixture(t, source(`import { spawn } from 'node:child_process'; ${call};`)).result.problems,
    [`packages/a/index.mjs (runtime): computed -> ${call}`]);
});

test('v1.1: shadowed module.require is not a Node load', t => {
  assert.deepEqual(fixture(t, source(`function f(module) { module.require('../b/run.mjs'); }`)).result.edges, []);
});

for (const text of ["import 'node:fs';", "import { createRequire } from 'node:module'; createRequire(import.meta.url)('fs');"]) test(`v1.1: reader built-in boundary rejects ${text}`, t => {
  assert.deepEqual(fixture(t, source(text), table => { table.pieces.a.node = { builtins: ['node:module'] }; }).result.problems,
    ['packages/a/index.mjs (runtime): invalid -> node:fs [built-in not allowed by node.builtins]']);
});

test('v1.1: built-in boundaries do not reject example strings', t => {
  assert.deepEqual(fixture(t, source(`const example = "import fs from 'node:fs'";`), table => { table.pieces.a.node = { builtins: [] }; }).result.problems, []);
});

test('npm dependency declarations named like built-ins remain external', t => {
  assert.deepEqual(fixture(t, { 'packages/a/package.json': '{"dependencies":{"events":"1","buffer":"1"}}' }).result.problems,
    ['packages/a/package.json (runtime): external -> events', 'packages/a/package.json (runtime): external -> buffer']);
});

test('v1.1: destructured require bindings are not global require', t => {
  for (const declaration of ['const [require] = registry;', 'const { nested: { require } } = registry;']) {
    assert.deepEqual(fixture(t, source(`${declaration} require('../b/run.mjs');`)).result.edges, []);
  }
});

test('v1.1: static Node preload flags add checked launch edges', t => {
  for (const args of ["['--import', '../b/loader.mjs', './safe.mjs']", "['--require=../b/loader.mjs', './safe.mjs']"]) {
    const call = `spawn('node', ${args})`;
    assert.deepEqual(fixture(t, { ...source(`import { spawn } from 'node:child_process'; ${call};`), 'packages/b/loader.mjs': '', 'packages/a/safe.mjs': '' }).result.problems,
      ['packages/a/index.mjs (runtime): launch -> b [packages/b/loader.mjs]']);
  }
});

test('v1.1: equals-form inline options do not turn argv into a script launch', t => {
  for (const flag of ['--eval', '--print']) {
    const call = `spawn('node', ['${flag}=console.log(1)', '../b/run.mjs'])`;
    assert.deepEqual(fixture(t, source(`import { spawn } from 'node:child_process'; ${call};`)).result.problems,
      [`packages/a/index.mjs (runtime): computed -> ${call}`]);
  }
});
