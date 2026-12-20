import { validateTable } from '../schema.mjs';
import { checkFlows } from '../flows.mjs';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { scan } from '../scan.mjs';
import { checkDiagram, diagramBlock, draw, START, END } from '../draw.mjs';

import { fixture } from './fixtures.mjs';

test('a clean tree passes, including relative files, re-exports, and built-ins', t => {
  const { result } = fixture(t, { 'packages/a/index.mjs': `import './local.mjs'; export * from './local.mjs'; import('node:fs'); require('node:path');`, 'packages/a/local.mjs': '' });
  assert.deepEqual(result.problems, []);
});

for (const source of [
  `import '../b/index.mjs';`, `import x from '../b/index.mjs';`,
  `import {\n a,\n b\n} from '../b/index.mjs';`, `export * from '../b/index.mjs';`,
  `export * as x from '../b/index.mjs';`, `export { x } from '../b/index.mjs';`,
  `import('../b/index.mjs');`, `require('../b/index.mjs');`, `module.require('../b/index.mjs');`,
  `import type { X } from '../b/index.mjs';`, `import x = require('../b/index.mjs');`,
]) test(`rejects module edge: ${source}`, t => {
  assert.match(fixture(t, { 'packages/a/load.ts': source }).result.problems.join('\n'), /import -> b/);
});

test('a directory import resolves to its index file, for every code extension', t => {
  for (const extension of ['ts', 'tsx', 'mjs', 'js']) {
    const own = fixture(t, { 'packages/a/index.mjs': `import { spawn } from 'node:child_process'; import { repo } from './lib'; spawn('node', [new URL('index.mjs', repo)]);`, [`packages/a/lib/index.${extension}`]: `export const repo = new URL('../../b/', import.meta.url);` });
    assert.deepEqual(own.result.edges, [{ file: 'packages/a/index.mjs', from: 'a', phase: 'runtime', kind: 'external-program', target: 'node', detail: '' }, { file: 'packages/a/index.mjs', from: 'a', phase: 'runtime', kind: 'launch', target: 'b', detail: 'packages/b/index.mjs' }], extension);
    const cross = fixture(t, { 'packages/a/index.mjs': `import '../b/lib';`, [`packages/b/lib/index.${extension}`]: '' });
    assert.deepEqual(cross.result.edges, [{ file: 'packages/a/index.mjs', from: 'a', phase: 'runtime', kind: 'import', target: 'b', detail: `packages/b/lib/index.${extension}` }], extension);
  }
});

test('a contract counts when the table names its root', t => {
  const { result } = fixture(t, { 'contracts/land.schema.json': '{}\n' }, table => { table.artifacts.input.contract = 'contracts/land.schema.json'; table.pieces.contracts = { ...table.pieces.a, paths: ['contracts/**'] }; });
  assert.deepEqual(result.problems, []);
});

test('comments and ordinary strings are not executable imports', t => {
  const { result } = fixture(t, { 'packages/a/index.mjs': `// import('bad');\nconst example = "require('bad')";` });
  assert.deepEqual(result.problems, []);
});

for (const source of ['import(name)', 'require(name)', 'import(`../${name}/x.mjs`)']) test(`rejects computed loads: ${source}`, t => {
  assert.match(fixture(t, { 'packages/a/index.mjs': source }).result.problems.join('\n'), /computed/);
});

test('test permission does not grant a runtime edge', t => {
  const { result } = fixture(t, { 'packages/a/test/check.mjs': `import '../../b/index.mjs';`, 'packages/a/index.mjs': `import '../b/index.mjs';` }, table => { table.pieces.a.imports.test = ['b']; });
  assert.equal(result.problems.length, 1);
  assert.match(result.problems[0], /index.mjs \(runtime\)/);
});

test('runtime cannot import a test-only piece even with wildcard permission', t => {
  const { result } = fixture(t, { 'packages/a/index.mjs': `import '../b/index.mjs';` }, table => { table.pieces.b.testOnly = true; table.pieces.a.imports.runtime = ['*']; });
  assert.match(result.problems.join('\n'), /import -> b/);
});

test('client permission does not expose the rest of a piece', t => {
  const { result } = fixture(t, { 'packages/a/index.mjs': `import '../b/client.mjs'; import '../b/private.mjs';`, 'packages/b/client.mjs': '', 'packages/b/private.mjs': '' }, table => { table.pieces.a.imports.runtime = [{ piece: 'b', paths: ['packages/b/client.mjs'] }]; });
  assert.equal(result.problems.length, 1);
  assert.match(result.problems[0], /private.mjs/);
});

for (const source of [
  `import {spawn} from 'node:child_process'; spawn('node', ['../b/index.mjs']);`,
  `import { spawn, execFile, fork } from "node:child_process"; const entry = new URL('../b/index.mjs', import.meta.url); spawn('node', [entry]);`,
  `import { join } from "node:path"; import { spawn, execFile, fork } from "node:child_process"; const entry = join(import.meta.dirname, '../b/index.mjs'); execFile('node', [entry]);`,
  `import { resolve } from "node:path"; import { spawn, execFile, fork } from "node:child_process"; const entry = resolve(__dirname, '../b/index.mjs'); fork(entry);`,
  `import { spawn, execFile, fork } from "node:child_process"; spawn('node', ['../b/' + 'index.mjs']);`,
  `import { spawn, execFile, fork } from "node:child_process"; const dir = '../b/'; spawn('node', [dir + 'index.mjs']);`,
]) test(`rejects a path launch: ${source}`, t => {
  assert.match(fixture(t, { 'packages/a/index.mjs': source }).result.problems.join('\n'), /launch -> b/);
});

test('JSON command arrays participate in launch policy', t => {
  const files = { 'packages/a/config.json': JSON.stringify({ command: ['node', '${REPO}/packages/b/index.mjs'] }) };
  assert.match(fixture(t, files, table => { table.launchFiles = ['packages/a/config.json']; }).result.problems.join('\n'), /launch -> b/);
  assert.deepEqual(fixture(t, files, table => { table.launchFiles = ['packages/a/config.json']; table.pieces.a.launches = ['b']; }).result.problems, []);
});

for (const extension of ['py', 'sh']) test(`launches include ${extension} entry files`, t => {
  const { result } = fixture(t, { 'packages/a/index.mjs': `import { spawn, execFile, fork } from "node:child_process"; spawn('${extension === 'py' ? 'python3' : 'sh'}', ['../b/entry.${extension}']);`, [`packages/b/entry.${extension}`]: '' });
  assert.match(result.problems.join('\n'), /launch -> b/);
});

test('ordinary directory names are not repository launch paths', t => {
  const { result } = fixture(t, { 'packages/a/index.mjs': "const word = 'tasks'; const listing = 'tasks/';", 'tasks/index.mjs': '' }, table => {
    table.pieces.tasks = { ...table.pieces.b, paths: ['tasks/**'] };
  });
  assert.deepEqual(result.problems, []);
});

test('directory launches use declared folders in any layout', t => {
  const { result } = fixture(t, { 'packages/a/config.json': JSON.stringify({ command: ['node', '${REPO}/packages/b'] }) }, table => { table.launchFiles = ['packages/a/config.json']; });
  assert.match(result.problems.join('\n'), /launch -> b \[packages\/b\]/);
});

test('an imported constant supplies a launch path', t => {
  const { result } = fixture(t, { 'packages/a/path.mjs': `export const repo = new URL('../b/', import.meta.url);`, 'packages/a/index.mjs': `import { spawn } from 'node:child_process'; import { repo } from './path.mjs'; spawn('node', [new URL('index.mjs', repo)]);` });
  assert.deepEqual(result.edges, [{ file: 'packages/a/index.mjs', from: 'a', phase: 'runtime', kind: 'external-program', target: 'node', detail: '' }, { file: 'packages/a/index.mjs', from: 'a', phase: 'runtime', kind: 'launch', target: 'b', detail: 'packages/b/index.mjs' }]);
});

test('unowned code, including native code, fails', t => {
  for (const file of ['lost.mjs', 'lost.rs']) assert.match(fixture(t, { [file]: '' }).result.problems.join('\n'), /expected one owner, found 0/);
});

test('multi-folder rows and partial subtree globs are refused', t => {
  for (const paths of [['packages/a/**', 'packages/b/**'], ['packages/*/**'], ['packages/a/*.mjs'], ['packages/a/index.mjs'], ['../outside/**'], ['/absolute/**'], ['packages/a/**', '!packages/a/test/**']]) {
    const { result } = fixture(t, {}, table => { table.pieces.a.paths = paths; });
    assert.match(result.problems.join('\n'), /a: paths must name exactly one whole folder subtree/);
  }
});

test('a root piece owns only files outside deeper pieces regardless of row order', t => {
  const { result } = fixture(t, { 'loose.mjs': "import './packages/a/index.mjs';", 'misc/tool.mjs': "import '../packages/b/index.mjs';" }, table => {
    table.pieces = { root: { ...table.pieces.a, paths: ['**'], imports: { runtime: ['a', 'b'], test: [] } }, ...table.pieces };
  });
  assert.deepEqual(result.problems, []);
  assert.deepEqual(result.edges.map(({ file, from, target }) => ({ file, from, target })), [
    { file: 'loose.mjs', from: 'root', target: 'a' },
    { file: 'misc/tool.mjs', from: 'root', target: 'b' },
  ]);
});

test('a root piece never owns imports or launches outside the repository', t => {
  const { result } = fixture(t, { 'loose.mjs': "import { spawn } from 'node:child_process'; import '../outside.mjs'; spawn('node', ['../outside.mjs']);" }, table => {
    table.pieces.root = { ...table.pieces.a, paths: ['**'] };
  });
  assert.deepEqual(result.problems, ['loose.mjs (runtime): unowned-import -> ../outside.mjs [../outside.mjs]', 'loose.mjs (runtime): unowned-launch -> ../outside.mjs']);
  assert.equal(result.edges.length, 3);
});

test('a parent owns its subtree minus child pieces and uses each owners permissions', t => {
  const { result } = fixture(t, {
    'packages/a/index.mjs': "import './child/index.mjs';",
    'packages/a/child/index.mjs': "import '../index.mjs';",
    'packages/a/childish/index.mjs': "import '../../b/index.mjs';",
  }, table => {
    table.pieces.child = { ...table.pieces.b, paths: ['packages/a/child/**'], imports: { runtime: ['a'], test: [] } };
    table.pieces.a.imports.runtime = ['child', 'b'];
  });
  assert.deepEqual(result.problems, []);
  assert.deepEqual(result.edges.map(({ from, target }) => [from, target]), [['child', 'a'], ['a', 'b'], ['a', 'child']]);
});

test('relative imports into child pieces take precedence over the parent package name', t => {
  const { result } = fixture(t, {
    'app/index.mjs': "import './plugins/p.mjs';",
    'app/plugins/p.mjs': '',
  }, table => {
    table.pieces.app = { ...table.pieces.a, paths: ['app/**'], node: { names: ['app'] } };
    table.pieces.plug = { ...table.pieces.b, paths: ['app/plugins/**'] };
  });
  assert.deepEqual(result.problems, ['app/index.mjs (runtime): import -> plug [app/plugins/p.mjs]']);
});

test('a package alias cannot bypass cross-piece relative import restrictions', t => {
  const { result } = fixture(t, { 'packages/a/index.mjs': "import '../b/index.mjs';" }, table => {
    table.pieces.a.imports.runtime = ['b'];
    table.pieces.a.node = { noCrossPieceRelativeImports: true };
    table.pieces.b.node = { names: ['packages'] };
  });
  assert.deepEqual(result.problems, ['packages/a/index.mjs (runtime): relative-import -> b [packages/b/index.mjs]']);
});

test('readable targets from contributed readers take precedence over package aliases', t => {
  const reader = { name: 'custom', files: ['**/*.mjs'], edges(file) {
    return file === 'packages/a/index.mjs' ? [{ kind: 'import', to: 'packages/b/index.mjs' }] : [];
  } };
  const { result } = fixture(t, {}, table => {
    for (const row of Object.values(table.pieces)) row.readers = ['custom'];
    table.pieces.a.node = { names: ['packages'] };
  }, [reader]);
  assert.deepEqual(result.problems, ['packages/a/index.mjs (runtime): import -> b [packages/b/index.mjs]']);
});

test('a parent with only child files owns no files', t => {
  const { result } = fixture(t, {}, table => { table.pieces.parent = { ...table.pieces.a, paths: ['packages/**'] }; });
  assert.deepEqual(result.problems, ['parent: row owns no files']);
});

test('a piece without code still needs a row', t => {
  assert.match(fixture(t, { 'packages/new/package.json': '{}' }).result.problems.join('\n'), /piece has no row: packages\/new/);
});

test('malformed package manifests fail instead of skipping dependency checks', t => {
  assert.deepEqual(fixture(t, { 'packages/a/package.json': '{ broken' }).result.problems, ['packages/a/package.json (runtime): invalid -> unparseable JSON']);
});

for (const path of ['packages/new', 'packages/a/linked.mjs']) test(`symlinks cannot hide code or a piece: ${path}`, t => {
  const { result } = fixture(t, {}, (_table, dir) => {
    symlinkSync(join(dir, 'packages/b', path.endsWith('.mjs') ? 'index.mjs' : ''), join(dir, path));
  });
  assert.match(result.problems.join('\n'), /repository symlink forbidden/);
});

test('overlapping ownership, nonexistent rows, and unknown targets fail', t => {
  const { result } = fixture(t, {}, table => { table.pieces.b.paths = ['packages/a/**']; table.pieces.a.imports.runtime = ['missing']; table.pieces.empty = { ...table.pieces.a, paths: ['absent/**'] }; });
  assert.match(result.problems.join('\n'), /found 2/);
  assert.match(result.problems.join('\n'), /row owns no files/);
  assert.match(result.problems.join('\n'), /unknown piece missing/);
});

test('exceptions are exact and must still occur', t => {
  const files = { 'packages/a/index.mjs': `import(name);` };
  const edge = fixture(t, files).result.edges.find(edge => edge.kind === 'computed');
  const exception = { ...edge, reason: 'Fixture demonstrates an explicit dynamic module seam.' };
  const exempt = table => { table.exceptions = [exception]; };
  assert.deepEqual(fixture(t, files, exempt).result.problems, []);
  assert.match(fixture(t, {}, exempt).result.problems.join('\n'), /stale or invalid exception/);
  assert.match(fixture(t, { 'packages/a/index.mjs': `import(other);` }, exempt).result.problems.join('\n'), /computed -> import\(other\)/);
  const invalid = fixture(t, files, table => { table.exceptions = [{ ...exception, reason: '' }]; }).table;
  assert.deepEqual(validateTable(invalid), ['exceptions[0] computed reason: expected a non-empty string', 'exceptions[0]: stale or invalid exception']);
});

test('an exception becomes stale when the table permits its edge', t => {
  const files = { 'packages/a/index.mjs': `import '../b/index.mjs';` };
  const exception = { ...fixture(t, files).result.edges[0], reason: 'Temporary coupling.' };
  const { result } = fixture(t, files, table => { table.exceptions = [exception]; table.pieces.a.imports.runtime = ['b']; });
  assert.match(result.problems.join('\n'), /stale or invalid exception/);
});

for (const specifier of ['node:not-real', 'left-pad', '@example/private-sdk', '/abs/a.mjs', '@example/unknown']) test(`rejects unapproved external: ${specifier}`, t => {
  const expected = specifier.startsWith('node:') ? `invalid -> ${specifier} [not a Node built-in]` : `external -> ${specifier}`;
  assert.deepEqual(fixture(t, { 'packages/a/index.mjs': `import '${specifier}';` }).result.problems, [`packages/a/index.mjs (runtime): ${expected}`]);
});

for (const dependencies of ['empty', 'absent', ['@example/foundation']]) test(`strict manifests enforce ${JSON.stringify(dependencies)} and import guarantees`, t => {
  const hasDependency = Array.isArray(dependencies);
  const strict = {
    paths: ['packages/a/**'], imports: { runtime: hasDependency ? ['foundation'] : [], test: hasDependency ? ['foundation'] : [] },
    launches: [], external: { runtime: [], test: [] },
    node: { names: ['@example/a'], noNestedModules: true, exactPackageImports: true, noCrossPieceRelativeImports: true, lexicalLoads: true,
      manifest: { paths: ['packages/a/package.json'], fields: { dependencies, optionalDependencies: dependencies === 'empty' ? 'empty' : 'absent', peerDependencies: 'absent', bundleDependencies: 'absent', bundledDependencies: 'absent', devDependencies: 'absent' } } },
  };
  const baseline = hasDependency ? { dependencies: { '@example/foundation': '1' } } : dependencies === 'empty' ? { dependencies: {}, optionalDependencies: {} } : {};
  const configure = table => {
    table.pieces.a = { ...strict, readers: ['node'], kind: 'runtime', consumes: table.pieces.a.consumes, produces: table.pieces.a.produces };
    table.pieces.foundation = { ...table.pieces.b, paths: ['packages/b/**'], node: { names: ['@example/foundation'] } };
    delete table.pieces.b;
  };
  assert.deepEqual(fixture(t, { 'packages/a/package.json': JSON.stringify(baseline) }, configure).result.problems, []);
  for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies', 'bundleDependencies', 'bundledDependencies', 'devDependencies']) {
    const manifest = { ...baseline, [field]: { 'left-pad': '1' } };
    assert.match(fixture(t, { 'packages/a/package.json': JSON.stringify(manifest) }, configure).result.problems.join('\n'), /manifest/);
  }
  for (const specifier of ['@example/foundation/private.mjs', '../../b/index.mjs', '@example/worker', '@example/gateway', '@example/private-sdk']) {
    assert.notEqual(fixture(t, { 'packages/a/package.json': JSON.stringify(baseline), 'packages/a/test/load.mjs': `import '${specifier}';` }, configure).result.problems.length, 0);
  }
  assert.match(fixture(t, { 'packages/a/package.json': JSON.stringify(baseline), 'packages/a/node_modules/hidden.mjs': '' }, configure).result.problems.join('\n'), /nested node_modules/);
});

test('forbidden text applies even outside imports', t => {
  const { result } = fixture(t, { 'packages/a/index.mjs': `const label = 'private-sdk';` }, table => { table.pieces.a.node = { forbiddenText: [{ pattern: 'private-sdk', paths: ['packages/a/**'] }] }; });
  assert.match(result.problems.join('\n'), /forbidden source text/);
});

test('forbidden text applies to Node source but not JSON data or manifests', t => {
  const { result } = fixture(t, {
    'packages/a/index.mjs': "const label = 'private-sdk';",
    'packages/a/config.json': JSON.stringify({ label: 'private-sdk' }),
    'packages/a/package.json': JSON.stringify({ description: 'private-sdk' }),
    'packages/a/notes.txt': 'private-sdk',
  }, table => {
    table.pieces.a.node = { forbiddenText: [{ pattern: 'private-sdk', paths: ['packages/a/**'] }] };
  });
  assert.deepEqual(result.problems, ['packages/a/index.mjs (runtime): invalid -> forbidden source text private-sdk']);
  assert.ok(result.files.includes('packages/a/config.json'));
  assert.ok(result.files.includes('packages/a/package.json'));
});

test('exact package imports reject own-package subpaths but allow the package name', t => {
  const { result } = fixture(t, {
    'packages/a/index.mjs': "import '@x/a'; import '@x/a/private';",
  }, table => { table.pieces.a.node = { names: ['@x/a'], exactPackageImports: true }; });
  assert.deepEqual(result.problems, ['packages/a/index.mjs (runtime): package-subpath -> a [@x/a/private]']);
  assert.deepEqual(result.edges.map(({ kind, target, detail }) => ({ kind, target, detail })), [
    { kind: 'package-subpath', target: 'a', detail: '@x/a/private' },
  ]);
  assert.deepEqual(fixture(t, { 'packages/a/index.mjs': "import '@x/a/private';" }, table => {
    table.pieces.a.node = { names: ['@x/a'] };
  }).result.problems, []);
});

test('the strict rows retain lexical checks inside generated Node programs', t => {
  for (const [program, target] of [[`import('@example/worker')`, '@example/worker'], [`require('@example/gateway')`, '@example/gateway']]) {
    const call = `spawn(process.execPath, ['--input-type=module', '-e', ${JSON.stringify(program)}])`;
    const { result } = fixture(t, { 'packages/a/index.mjs': `import { spawn } from "node:child_process"; ${call};` }, table => { table.pieces.a.node = { lexicalLoads: true }; });
    assert.deepEqual(result.problems, [
      `packages/a/index.mjs (runtime): external -> ${target}`,
      `packages/a/index.mjs (runtime): computed -> ${call}`,
    ]);
  }
});

test('lexicalLoads checks strings and comments without a launch', t => {
  const { result } = fixture(t, { 'packages/a/index.mjs': `const source = "import('@example/worker')"; // require('@example/gateway')` }, table => { table.pieces.a.node = { lexicalLoads: true }; });
  assert.deepEqual(result.problems, [
    'packages/a/index.mjs (runtime): external -> @example/worker',
    'packages/a/index.mjs (runtime): external -> @example/gateway',
  ]);
});

test('untracked and ignored files and symlinks stay outside the scan', t => {
  const { dir, table } = fixture(t, { '.gitignore': '.build/\n' });
  writeFileSync(join(dir, 'lost.rs'), '');
  writeFileSync(join(dir, 'packages/a/untracked.mjs'), "import 'forbidden';");
  mkdirSync(join(dir, '.build'));
  writeFileSync(join(dir, '.build/lost.mjs'), '');
  symlinkSync(join(dir, 'packages/b'), join(dir, 'packages/untracked'));
  symlinkSync(join(dir, 'packages/b/index.mjs'), join(dir, 'packages/a/link.mjs'));
  const result = scan(dir, table);
  assert.deepEqual(result.problems, []);
  assert.ok(!result.files.includes('packages/a/untracked.mjs'));
});

test('an untracked file cannot populate an otherwise empty piece', t => {
  const { dir, table } = fixture(t);
  assert.equal(spawnSync('git', ['-C', dir, 'rm', '--cached', '--', 'packages/a/index.mjs']).status, 0);
  assert.match(scan(dir, table).problems.join('\n'), /a: row owns no files/);
});

test('closed flows reject an undeclared artifact in every list', t => {
  for (const mutate of [
    table => table.pieces.a.consumes.push('unknown'),
    table => table.pieces.a.produces.push('unknown'),
    table => table.inputs.push('unknown'),
    table => table.deliverables.push('unknown'),
  ]) assert.match(fixture(t, {}, mutate).result.problems.join('\n'), /undeclared artifact unknown/);
});

test('closed flows reject consumption without a producer or outside input', t => {
  const { result } = fixture(t, {}, table => { table.pieces.a.produces = []; });
  assert.ok(result.problems.includes('b: consumes middle, but nobody produces it and it is not an input'));
});

test('closed flows reject production without a consumer or delivery', t => {
  const { result } = fixture(t, {}, table => { table.pieces.b.consumes = ['input']; });
  assert.ok(result.problems.includes('a: produces middle, but nobody consumes it and it is not a deliverable'));
});

test('a closed cycle disconnected from all inputs is dead', t => {
  const { result } = fixture(t, {}, table => { table.pieces.a.consumes = ['output']; table.inputs = []; });
  assert.ok(result.problems.includes('dead station a: no path from an input'));
  assert.ok(result.problems.includes('dead station b: no path from an input'));
  assert.equal(result.problems.length, 2);
});

test('a closed cycle reachable from input but delivering nothing is dead', t => {
  const { result } = fixture(t, {}, table => { table.pieces.a.consumes.push('output'); table.deliverables = []; });
  assert.ok(result.problems.includes('dead station a: no path to a deliverable'));
  assert.ok(result.problems.includes('dead station b: no path to a deliverable'));
  assert.equal(result.problems.length, 2);
});

test('a station with empty flows is named even beside a working delivery path', t => {
  const { result } = fixture(t, { 'packages/idle/index.mjs': '' }, table => {
    table.pieces.idle = { ...table.pieces.a, paths: ['packages/idle/**'], consumes: [], produces: [] };
  });
  assert.deepEqual(result.problems, ['dead station idle: no path from an input']);
});

test('cycles with an input and a delivery are allowed', t => {
  assert.deepEqual(fixture(t, {}, table => { table.pieces.a.consumes.push('output'); }).result.problems, []);
});

function checking(table, kind = 'check') {
  table.pieces.guard = { ...table.pieces.a, paths: ['checks/**'], kind, consumes: [], produces: [], guards: [], command: 'node --test' };
}

for (const kind of ['check', 'harness', 'verification']) test(`${kind} is live exactly when it guards a live runtime station`, t => {
  const { dir, table, result } = fixture(t, { 'checks/index.mjs': '' }, table => checking(table, kind));
  assert.deepEqual(result.problems, ['dead station guard: no guarded station on a path from an input to a deliverable']);
  table.pieces.guard.guards = ['a'];
  assert.deepEqual(scan(dir, table).problems, []);
  table.pieces.a.consumes = ['output'];
  table.inputs = [];
  assert.match(scan(dir, table).problems.join('\n'), /dead station guard/);
});

test('guards validate targets, lists and a nonempty command', t => {
  for (const [mutate, expected] of [
    [row => { row.guards = ['guard']; }, /cannot guard check-kind piece guard/],
    [row => { row.guards = ['missing']; }, /unknown guarded piece missing/],
    [row => { delete row.guards; }, /guards: expected a list/],
    [row => { row.guards = ['a', 'a']; }, /duplicate guarded piece/],
    [row => { delete row.command; }, /command: expected a non-empty string/],
    [row => { row.command = ' '; }, /command: expected a non-empty string/],
  ]) {
    const { result } = fixture(t, { 'checks/index.mjs': '' }, table => { checking(table); mutate(table.pieces.guard); });
    assert.match(result.problems.join('\n'), expected);
  }
});

test('a check cannot become live by declaring a deliverable or bootstrap its guarded runtime', t => {
  const { result } = fixture(t, { 'checks/index.mjs': '' }, table => {
    checking(table);
    table.pieces.guard.consumes = ['input'];
    table.pieces.guard.produces = ['output'];
    table.pieces.guard.guards = ['a'];
    table.pieces.a.consumes = ['output'];
    table.pieces.b.produces = ['middle', 'output'];
  });
  assert.deepEqual(result.problems, ['dead station a: no path from an input', 'dead station b: no path from an input', 'dead station guard: no guarded station on a path from an input to a deliverable']);
});

test('test-only pieces cannot bypass the verdict rule by declaring runtime kind', t => {
  const { result } = fixture(t, {}, table => { table.pieces.b.testOnly = true; table.artifacts.output.kind = 'verdict'; });
  assert.ok(result.problems.includes('dead station b: no verdict consumed on a path to a deliverable'));
});

test('dead-station exceptions are exact, reasoned, and expire when guarded', t => {
  const { dir, table, result } = fixture(t, { 'checks/index.mjs': '' }, table => {
    checking(table);
    table.exceptions.push({ kind: 'dead-station', piece: 'guard', reason: 'No guarded station yet.' });
  });
  assert.deepEqual(result.problems, []);
  table.exceptions[0].reason = ' ';
  assert.deepEqual(validateTable(table), ['exceptions[0] dead station guard reason: expected a non-empty string', 'exceptions[0]: stale or invalid exception']);
  table.exceptions[0].reason = 'No guarded station yet.';
  table.exceptions[0].piece = 'missing';
  assert.match(scan(dir, table).problems.join('\n'), /stale or invalid exception/);
  table.exceptions[0].piece = 'guard';
  table.pieces.guard.guards = ['a'];
  assert.match(scan(dir, table).problems.join('\n'), /stale or invalid exception/);
});

test('dead-station exceptions do not excuse broken flows or import permissions', t => {
  const { result } = fixture(t, { 'checks/index.mjs': "import '../packages/b/index.mjs';" }, table => {
    checking(table);
    table.pieces.guard.produces = ['input'];
    table.pieces.a.consumes = [];
    table.exceptions.push({ kind: 'dead-station', piece: 'guard', reason: 'Parked check.' });
  });
  assert.match(result.problems.join('\n'), /import -> b/);
  assert.match(result.problems.join('\n'), /nobody consumes it/);
  assert.match(result.problems.join('\n'), /dead station b/);
});

test('flow schema rejects omitted lists, duplicates, bad metadata, and dangling boundaries', t => {
  for (const [mutate, expected] of [
    [table => { delete table.artifacts; }, /expected a map/],
    [table => { delete table.pieces.a.consumes; }, /expected a list/],
    [table => { table.pieces.a.produces = 'middle'; }, /expected a list/],
    [table => { table.inputs.push('input'); }, /duplicate artifact/],
    [table => { table.artifacts.input.meaning = 'two\nlines'; }, /one-line meaning/],
    [table => { table.artifacts.input.contract = 'missing.md'; }, /under contractRoots/],
    [table => { table.artifacts.input.contract = 'contracts/absent.md'; }, /under contractRoots/],
    [table => { table.artifacts.input.contract = 'contracts/../contracts/flow.md'; }, /under contractRoots/],
    [table => { table.artifacts.input.contract = 'packages/a/index.mjs'; }, /under contractRoots/],
    [table => { delete table.contractRoots; }, /contractRoots: expected a list/],
    [table => { table.contractRoots = ['../outside/**']; }, /contractRoots: expected a list/],
    [table => { table.pieces.a.kind = 'unknown'; }, /unknown station kind/],
    [table => { table.artifacts.input.kind = 'unknown'; }, /unknown artifact kind/],
    [table => { table.pieces.a.consumes = ['middle']; }, /input input: nobody consumes/],
    [table => { table.pieces.b.produces = []; }, /deliverable output: nobody produces/],
  ]) {
    const { dir, table } = fixture(t, {}, mutate);
    assert.match(checkFlows(dir, table).problems.join('\n'), expected);
  }
});

test('diagram drift and missing, duplicated, or reversed markers fail', t => {
  const { table, result } = fixture(t);
  const document = `Before\n${diagramBlock(table, result)}\nAfter\n`;
  assert.equal(checkDiagram(document, table, result), undefined);
  for (const broken of [document.replace('folder0', 'lost'), document.replace('output', 'stale')]) {
    assert.match(checkDiagram(broken, table, result), /out of date/);
  }
  for (const broken of ['', document.replace(START, ''), document + START, document + END, `${END}${START}`]) {
    assert.match(checkDiagram(broken, table, result), /exactly one ordered pair/);
  }
  table.deliverables.push('middle');
  assert.match(checkDiagram(document, table, result), /out of date/);
});

function folderId(diagram, folder) {
  const line = diagram.split('\n').find(line => line.includes(`["${folder}"]`));
  assert.ok(line, `missing folder ${folder}`);
  return line.match(/folder\d+/)[0];
}

test('level-n rollup hides internal edges and aggregates artifact labels', t => {
  const { table, result } = fixture(t, { 'services/c/index.mjs': '' }, table => {
    table.pieces.c = { ...table.pieces.b, paths: ['services/c/**'], consumes: ['middle', 'output'] };
  });
  const one = draw(table, result);
  assert.equal(one, draw(table, result, { level: 1 }));
  const packages = folderId(one, 'packages'), services = folderId(one, 'services');
  assert.match(one, new RegExp(`${packages} -->\\|"middle, output"\\| ${services}`));
  assert.doesNotMatch(one, new RegExp(`${packages} -->.*${packages}`));
  const two = draw(table, result, { level: 2 });
  assert.match(two, new RegExp(`${folderId(two, 'packages/a')} -->\\|"middle"\\| ${folderId(two, 'packages/b')}`));
  assert.doesNotMatch(two, /index.mjs/);
});

test('drawing includes real scanned dependencies but never unused permissions', t => {
  const { table, result, dir } = fixture(t, { 'packages/a/index.mjs': "import '../b/index.mjs';" });
  const before = draw(table, result, { level: 2 });
  assert.match(before, /middle, import/);
  table.pieces.b.imports.runtime = ['a'];
  table.pieces.b.launches = ['a'];
  assert.equal(draw(table, scan(dir, table), { level: 2 }), before);
  writeFileSync(join(dir, 'packages/b/index.mjs'), "import { spawn } from 'node:child_process'; spawn('node', ['../a/index.mjs']);");
  const after = scan(dir, table);
  assert.match(draw(table, after, { level: 2 }), /"launch"/);
  assert.match(checkDiagram(diagramBlock(table, result, { level: 2 }), table, after, { level: 2 }), /out of date/);
});

test('focus plus depth follows the folder subtree down to piece folders', t => {
  const { table, result } = fixture(t, { 'packages/nest/c/index.mjs': '', 'packages/nest/c/lib/implementation.mjs': '' }, table => {
    table.pieces.c = { ...table.pieces.b, paths: ['packages/nest/c/**'] };
  });
  const zero = draw(table, result, { focus: 'packages', depth: 0 });
  folderId(zero, 'packages');
  assert.doesNotMatch(zero, /packages\//);
  const one = draw(table, result, { focus: 'packages' });
  folderId(one, 'packages/a');
  folderId(one, 'packages/b');
  folderId(one, 'packages/nest');
  assert.doesNotMatch(one, /packages\/nest\/c/);
  const two = draw(table, result, { focus: 'packages', depth: 2 });
  folderId(two, 'packages/nest/c');
  assert.doesNotMatch(two, /implementation|\/lib/);
  assert.doesNotMatch(draw(table, result, { focus: 'packages/nest', depth: 5 }), /packages\/a|packages\/b/);
  for (const options of [{ focus: 'a' }, { focus: 'absent' }, { focus: 'packages/nest/c/lib' }, { level: 0 }, { level: 'groups' }, { level: 1.5 }, { depth: -1 }, { depth: 1.5 }]) assert.throws(() => draw(table, result, options));
});

test('guards and excepted stations roll up and internal guards are hidden', t => {
  const { table, result } = fixture(t, { 'checks/index.mjs': '', 'packages/check/index.mjs': '' }, table => {
    checking(table);
    table.pieces.guard.guards = ['a', 'b'];
    table.pieces.inside = { ...table.pieces.guard, paths: ['packages/check/**'] };
    table.exceptions.push({ kind: 'dead-station', piece: 'b', reason: 'Drawing fixture.' });
  });
  const one = draw(table, result);
  const packages = folderId(one, 'packages'), checks = folderId(one, 'checks');
  assert.match(one, new RegExp(`${checks} -\\.->\\|"guards: guard"\\| ${packages}`));
  assert.doesNotMatch(one, new RegExp(`${packages} -\\.->.*${packages}`));
  assert.match(one, new RegExp(`class ${packages} excepted`));
  const two = draw(table, result, { level: 2 });
  assert.match(two, new RegExp(`class ${folderId(two, 'packages/b')} excepted`));
  const focused = draw(table, result, { focus: 'packages/a' });
  assert.doesNotMatch(focused, /checks|excepted|guards/);
});

test('root and parent pieces are their folders even with deeper children', t => {
  const { table, result } = fixture(t, { 'loose.mjs': '', 'packages/loose.mjs': '' }, table => {
    table.pieces.root = { ...table.pieces.a, paths: ['**'] };
    table.pieces.parent = { ...table.pieces.a, paths: ['packages/**'] };
  });
  const diagram = draw(table, result, { level: 3 });
  for (const folder of ['.', 'packages', 'packages/a', 'packages/b']) folderId(diagram, folder);
  assert.doesNotMatch(diagram, /loose.mjs/);
});

test('draw CLI supports numeric levels, subtree focus, and freshness', t => {
  const { table, result, dir } = fixture(t);
  writeFileSync(join(dir, 'structure.json'), JSON.stringify(table));
  const cli = fileURLToPath(new URL('../cli.mjs', import.meta.url));
  const run = args => spawnSync(process.execPath, [cli, 'draw', ...args], { cwd: dir, encoding: 'utf8' });
  const options = { focus: 'packages', depth: 2 };
  const args = ['--focus', 'packages', '--depth', '2'];
  assert.equal(run(args).status, 0);
  assert.equal(run(args).stdout, draw(table, result, options));
  assert.equal(run(['--level', '2']).stdout, draw(table, result, { level: 2 }));
  writeFileSync(join(dir, 'diagram.md'), diagramBlock(table, result, options));
  assert.equal(run([...args, '--check', 'diagram.md']).status, 0);
  writeFileSync(join(dir, 'diagram.md'), diagramBlock(table, result, options).replace('folder0', 'lost'));
  assert.equal(run([...args, '--check', 'diagram.md']).status, 1);
  for (const args of [['--level', 'groups'], ['--level', '0'], ['--focus', 'absent'], ['--depth', 'x'], ['--unknown']]) assert.equal(run(args).status, 2);
});


test('unknown readers and missing assignments fail coverage', t => {
  assert.match(fixture(t, {}, table => { table.pieces.a.readers = ['missing']; }).result.problems.join('\n'), /unknown reader missing/);
  assert.match(fixture(t, {}, table => { table.pieces.a.readers = []; }).result.problems.join('\n'), /packages\/a\/index.mjs: no assigned reader/);
});

test('reader coverage includes nested dot folders and dot files', t => {
  const sources = ['packages/a/.cache/.gen/x.mjs', 'packages/a/.config/.eslintrc.cjs', '.github/scripts/.x.mjs'];
  const files = Object.fromEntries(sources.map(file => [file, "import 'forbidden';"]));
  files['packages/a/.cache/.gen/x.mjs'] += " import '../../../b/index.mjs';";
  files['packages/a/.cache/.gen/.commands.json'] = JSON.stringify({ driver: ['node', '${REPO}/packages/b/index.mjs'] });
  const configure = table => { table.launchFiles = ['**/.commands.json']; table.pieces.github = { ...table.pieces.a, paths: ['.github/**'] }; };
  const { result } = fixture(t, files, configure);
  for (const file of Object.keys(files)) assert.ok(result.files.includes(file), file);
  for (const file of sources) assert.ok(result.edges.some(edge => edge.file === file && edge.kind === 'external' && edge.target === 'forbidden'), file);
  assert.ok(result.edges.some(edge => edge.file === sources[0] && edge.kind === 'import' && edge.target === 'b'));
  assert.ok(result.edges.some(edge => edge.kind === 'launch' && edge.target === 'b'));
  const unassigned = fixture(t, files, table => {
    configure(table);
    for (const row of Object.values(table.pieces)) row.readers = [];
  }).result;
  for (const file of Object.keys(files)) assert.ok(unassigned.problems.includes(`${file}: no assigned reader for supported file`), file);
});

test('forbiddenText globs include nested dot paths', t => {
  const file = 'packages/a/.b/x.mjs';
  const { result } = fixture(t, { [file]: 'const forbidden = true;' }, table => {
    table.pieces.a.node = { forbiddenText: [{ paths: ['**'], pattern: 'forbidden' }] };
  });
  assert.deepEqual(result.problems, [`${file} (runtime): invalid -> forbidden source text forbidden`]);
});

for (const kind of ['import', 'launch']) test(`${kind} permission globs cover dot paths`, t => {
  const target = 'packages/b/.hidden/entry.mjs';
  const source = kind === 'import' ? "import '../b/.hidden/entry.mjs';" : "import { spawn } from 'node:child_process'; spawn('node', ['../b/.hidden/entry.mjs']);";
  const { result } = fixture(t, { 'packages/a/index.mjs': source, [target]: '' }, table => {
    const permissions = kind === 'import' ? table.pieces.a.imports.runtime : table.pieces.a.launches;
    permissions.push({ piece: 'b', paths: ['packages/b/**'] });
  });
  assert.deepEqual(result.edges.map(({ kind, detail }) => ({ kind, detail })), [...(kind === 'launch' ? [{ kind: 'external-program', detail: '' }] : []), { kind, detail: target }]);
  assert.deepEqual(result.problems, []);
});

for (const scope of ['root', 'piece']) test(`${scope} testPaths globs classify dot paths as tests`, t => {
  const { result } = fixture(t, { 'packages/a/.hidden/test/check.mjs': "import '../../../b/index.mjs';" }, table => {
    table.testPaths = [];
    (scope === 'root' ? table : table.pieces.a).testPaths = ['**/test/**'];
    table.pieces.a.imports.test = ['b'];
  });
  assert.deepEqual(result.problems, []);
  assert.deepEqual(result.edges.map(edge => edge.phase), ['test']);
});

test('manifest policy globs include dot paths', t => {
  const file = 'packages/a/.hidden/package.json';
  const { result } = fixture(t, { [file]: '{"dependencies": {}}' }, table => {
    table.pieces.a.node = { manifest: { paths: ['**/package.json'], fields: { dependencies: 'absent' } } };
  });
  assert.deepEqual(result.problems, [`${file} (runtime): invalid -> manifest dependencies must be "absent"`]);
});

test('contractRoots globs cover dot paths', t => {
  const { result } = fixture(t, { 'contracts/.hidden/flow.md': 'Contract.' }, table => {
    table.artifacts.input.contract = 'contracts/.hidden/flow.md';
  });
  assert.deepEqual(result.problems, []);
});

test('pieceRoots globs require rows for dot folders', t => {
  const { result } = fixture(t, { 'packages/.hidden/notes.txt': '' });
  assert.deepEqual(result.problems, ['piece has no row: packages/.hidden']);
});

test('contributed reader source and manifest globs include every dot path part', t => {
  const file = 'packages/a/.cache/.gen/.input.custom';
  const manifest = 'packages/a/.cache/.gen/.deps.manifest';
  let received;
  const reader = {
    name: 'custom', files: ['**/*.custom'], manifests: ['**/*.manifest'],
    setup(manifests) { received = manifests; },
    edges() { return [{ kind: 'external', to: 'forbidden' }]; },
  };
  const { result } = fixture(t, { [file]: 'source', [manifest]: 'metadata' }, table => {
    for (const row of Object.values(table.pieces)) row.readers = ['custom'];
  }, [reader]);
  assert.deepEqual(received, [{ file: manifest, text: 'metadata' }]);
  assert.deepEqual(result.files, [file]);
  assert.deepEqual(result.problems, [`${file} (runtime): external -> forbidden`]);
});

test('unsupported tracked files are explicitly outside dependency coverage', t => {
  const { result } = fixture(t, { 'packages/a/native.py': '', 'packages/a/notes.txt': '' });
  assert.deepEqual(result.problems, []);
  assert.ok(result.outsideCoverage.includes('packages/a/native.py'));
  assert.ok(result.outsideCoverage.includes('packages/a/notes.txt'));
});

test('only requested source and manifest text is read, once per scan', t => {
  const readers = ['first', 'second'].map(name => ({
    name, files: ['**/*.mjs'], manifests: ['**/*.mjs', '**/*.manifest'],
    setup(manifests) { assert.ok(manifests.some(entry => entry.file === 'packages/a/deps.manifest' && entry.text === 'metadata')); },
    edges(file, text) { assert.equal(text, ''); return []; },
  }));
  const { dir, table } = fixture(t, {
    'packages/a/large.bin': Buffer.from([0, 255, 128, 0]),
    'packages/a/deps.manifest': 'metadata',
  }, table => {
    for (const row of Object.values(table.pieces)) row.readers = ['first', 'second'];
  }, readers);
  const original = fs.readFileSync;
  const reads = [];
  const read = t.mock.method(fs, 'readFileSync', (path, ...args) => {
    reads.push(path);
    return original(path, ...args);
  });
  syncBuiltinESMExports();
  t.after(() => { read.mock.restore(); syncBuiltinESMExports(); });
  const result = scan(dir, table, readers);
  assert.deepEqual(result.problems, []);
  assert.ok(result.outsideCoverage.includes('packages/a/large.bin'));
  assert.deepEqual(reads.sort(), ['packages/a/deps.manifest', 'packages/a/index.mjs', 'packages/b/index.mjs'].map(file => join(fs.realpathSync(dir), file)));
});

test('trusted readers receive tracked manifests once, run all assigned matches, and dedupe edges', t => {
  const calls = [];
  const readers = ['first', 'second'].map(name => ({
    name, files: ['**/*.mjs'], manifests: ['**/*.manifest'],
    setup(manifests) { calls.push([name, 'setup', manifests]); },
    edges(file, text) { calls.push([name, file, text]); return [{ to: 'packages/b/index.mjs', kind: 'import' }]; },
  }));
  const { dir, table, result } = fixture(t, { 'packages/a/deps.manifest': 'tracked' }, table => {
    table.pieces.a.readers = ['first', 'second']; table.pieces.b.readers = ['first'];
  }, readers);
  assert.equal(result.edges.length, 1);
  assert.match(result.problems.join('\n'), /import -> b/);
  assert.deepEqual(calls.slice(0, 2), readers.map(({ name }) => [name, 'setup', [{ file: 'packages/a/deps.manifest', text: 'tracked' }]]));
  assert.deepEqual(calls.slice(2).map(([name, file]) => [name, file]), [
    ['first', 'packages/a/index.mjs'], ['second', 'packages/a/index.mjs'], ['first', 'packages/b/index.mjs'],
  ]);
  writeFileSync(join(dir, 'packages/a/untracked.manifest'), 'untracked');
  writeFileSync(join(dir, 'packages/a/deps.manifest'), 'edited');
  calls.length = 0;
  scan(dir, table, readers);
  assert.deepEqual(calls[0][2], [{ file: 'packages/a/deps.manifest', text: 'edited' }]);
});

test('a failed reader setup reports its file and leaves other assigned readers running', t => {
  let edgeCalls = 0;
  const readers = [
    { name: 'broken', files: ['**/*.mjs'], manifests: ['**/*.manifest'],
      setup([manifest]) { throw new Error(`${manifest.file}: invalid manifest`); },
      edges() { edgeCalls++; return []; } },
    { name: 'working', files: ['**/*.mjs'],
      edges() { return [{ kind: 'external', to: 'forbidden' }]; } },
  ];
  const { result } = fixture(t, { 'packages/a/deps.manifest': 'broken' }, table => {
    for (const row of Object.values(table.pieces)) row.readers = ['broken', 'working'];
  }, readers);
  assert.deepEqual(result.problems, [
    'broken reader setup: packages/a/deps.manifest: invalid manifest',
    'packages/a/index.mjs (runtime): external -> forbidden',
    'packages/b/index.mjs (runtime): external -> forbidden',
  ]);
  assert.equal(edgeCalls, 0);
});

test('reader setup receives all tracked scan paths without requesting their text', t => {
  const calls = [];
  let indexed;
  const reader = {
    name: 'custom', files: ['**/*.mjs'],
    setup(manifests, paths) { calls.push({ manifests, paths }); indexed = new Set(paths); },
    edges(file) {
      return file === 'packages/a/index.mjs' && indexed.has('packages/b/opaque.bin')
        ? [{ kind: 'import', to: 'packages/b/opaque.bin' }] : [];
    },
  };
  const { dir, table, result } = fixture(t, {
    'packages/b/opaque.bin': Buffer.from([0, 255]),
    'packages/a/.cache/.index': 'names only',
    'node_modules/ignored.bin': '',
  }, table => {
    for (const row of Object.values(table.pieces)) row.readers = ['custom'];
  }, [reader]);
  const expected = {
    manifests: [],
    paths: ['contracts/flow.md', 'packages/a/.cache/.index', 'packages/a/index.mjs', 'packages/b/index.mjs', 'packages/b/opaque.bin'],
  };
  assert.deepEqual(calls, [expected]);
  assert.deepEqual(result.problems, ['packages/a/index.mjs (runtime): import -> b [packages/b/opaque.bin]']);
  writeFileSync(join(dir, 'packages/a/untracked.bin'), '');
  scan(dir, table, [reader]);
  assert.deepEqual(calls, [expected, expected]);
});

test('node reader factory exposes v1 methods and resets its tracked index', async t => {
  const { createNodeReader } = await import('../readers/node.mjs');
  const { dir } = fixture(t);
  const reader = createNodeReader({ root: dir });
  assert.equal(reader.name, 'node');
  assert.ok(reader.files.includes('**/*.ts'));
  reader.setup([{ file: 'src/path.mjs', text: "export const entry = new URL('../other/', import.meta.url);" }]);
  const source = "import { spawn } from 'node:child_process'; import { entry } from './path.mjs'; spawn('node', [new URL('run.mjs', entry)]);";
  assert.ok(reader.edges('src/app.mjs', source).some(edge => edge.kind === 'launch' && edge.to === 'other/run.mjs'));
  reader.setup([]);
  assert.ok(!reader.edges('src/app.mjs', source).some(edge => edge.kind === 'launch' && edge.to === 'other/run.mjs'));
  assert.deepEqual(reader.edges('package.json', JSON.stringify({ devDependencies: { example: '1' } })), [{ kind: 'external', to: 'example', phase: 'test' }]);
});

test('a space in the repository path does not hide a launch, but one in the target still does', async () => {
  const { createNodeReader } = await import('../readers/node.mjs');
  const reader = createNodeReader({ root: '/tmp/a checkout' });
  const launch = target => reader.edges('a/x.mjs', `import { spawn } from 'node:child_process'; import { fileURLToPath } from 'node:url'; spawn(process.execPath, [fileURLToPath(new URL('${target}', import.meta.url))]);`);
  assert.ok(launch('./worker.mjs').some(edge => edge.kind === 'launch' && edge.to === 'a/worker.mjs'));
  assert.ok(launch('./a worker.mjs').some(edge => edge.kind === 'computed'));
});


for (const version of [undefined, null, '1', 0, -1, 1.5, 2, 99]) test(`schema rejects unsupported version ${version}`, t => {
  const { result } = fixture(t, {}, table => { table.version = version; });
  assert.match(result.problems.join('\n'), /version:/);
});

for (const [label, mutate] of [
  ['root', table => { table.extra = true; }],
  ['artifact', table => { table.artifacts.input.extra = true; }],
  ['piece', table => { table.pieces.a.when = 'manual'; }],
  ['imports', table => { table.pieces.a.imports.extra = []; }],
  ['external', table => { table.pieces.a.external.extra = []; }],
  ['permission', table => { table.pieces.a.imports.runtime = [{ piece: 'b', paths: ['**'], extra: true }]; }],
  ['node', table => { table.pieces.a.node = { extra: true }; }],
  ['forbiddenText', table => { table.pieces.a.node = { forbiddenText: [{ paths: ['**'], pattern: 'x', extra: true }] }; }],
  ['manifest', table => { table.pieces.a.node = { manifest: { paths: [], fields: {}, extra: true } }; }],
  ['dependency exception', table => { table.exceptions = [{ file: 'packages/a/index.mjs', phase: 'runtime', kind: 'computed', target: 'x', detail: '', reason: 'test', extra: true }]; }],
  ['dead exception', table => { table.exceptions = [{ kind: 'dead-station', piece: 'a', reason: 'test', extra: true }]; }],
]) test(`schema rejects unknown fields in ${label}`, t => {
  const { table } = fixture(t, {}, mutate);
  assert.match(validateTable(table).join('\n'), /unknown field/);
});

for (const [label, mutate] of [
  ['pieceRoots', table => { table.pieceRoots = null; }],
  ['testPaths', table => { table.testPaths = ['../bad']; }],
  ['external', table => { table.pieces.a.external.runtime = '/absolute'; }],
  ['external pattern', table => { table.pieces.a.external.test = ['C:\\escape']; }],
  ['imports', table => { delete table.pieces.a.imports.test; }],
  ['permission', table => { table.pieces.a.launches = [{ piece: 'b' }]; }],
  ['permission target', table => { table.pieces.a.imports.runtime = [null]; }],
  ['permission path', table => { table.pieces.a.imports.runtime = [{ piece: 'b', paths: ['/outside/**'] }]; }],
  ['testOnly', table => { table.pieces.a.testOnly = 'yes'; }],
  ['readers missing', table => { delete table.pieces.a.readers; }],
  ['readers duplicate', table => { table.pieces.a.readers = ['node', 'node']; }],
  ['meta', table => { table.pieces.a.meta = []; }],
  ['node bool', table => { table.pieces.a.node = { lexicalLoads: 1 }; }],
  ['node names', table => { table.pieces.a.node = { names: [1] }; }],
  ['node pattern', table => { table.pieces.a.node = { forbiddenText: [{ paths: ['**'], pattern: '[' }] }; }],
  ['node fields', table => { table.pieces.a.node = { manifest: { paths: [], fields: { dependencies: true } } }; }],
  ['artifact absolute', table => { table.artifacts.input.contract = '/outside.md'; }],
  ['exception phase', table => { table.exceptions = [{ file: 'packages/a/index.mjs', phase: 'maybe', kind: 'computed', target: 'x', detail: '', reason: 'why' }]; }],
]) test(`schema rejects malformed ${label}`, t => {
  const { table } = fixture(t, {}, mutate);
  const expected = {
    "pieceRoots": "pieceRoots: expected a list of strings",
    "testPaths": "testPaths: expected a list of portable repository paths or globs",
    "external": "a.external.runtime: expected a list of strings",
    "external pattern": "a.external.test: expected a list of portable repository paths or globs",
    "imports": "a.imports.test: expected a list of permissions",
    "permission": "a.launches[0].paths: expected a list of strings",
    "permission target": "a.imports.runtime[0]: expected a map",
    "permission path": "a.imports.runtime[0].paths: expected a list of portable repository paths or globs",
    "testOnly": "a.testOnly: expected a boolean",
    "readers missing": "a.readers: expected a list of strings",
    "readers duplicate": "a.readers: duplicate reader",
    "meta": "a.meta: expected a map",
    "node bool": "a.node.lexicalLoads: expected a boolean",
    "node names": "a.node.names: expected a list of strings",
    "node pattern": "a.node.forbiddenText[0]: invalid regular expression",
    "node fields": "a.node.manifest.fields.dependencies: expected a list of strings",
    "artifact absolute": "input: contract must name an existing file under contractRoots (portable repository path required)",
    "exception phase": "exceptions[0].phase: expected runtime or test"
};
  assert.deepEqual(validateTable(table), [expected[label]]);
});

test('schema permits opaque nested meta and declared manifest field maps without mutating the table', t => {
  const { result, table, dir } = fixture(t, {}, table => {
    table.pieces.a.meta = { when: 'manual', arbitrary: [{ version: null, nested: true }] };
    table.pieces.a.node = { manifest: { paths: [], fields: { customDependencies: ['x'] } } };
  });
  assert.deepEqual(result.problems, []);
  const original = structuredClone(table);
  assert.deepEqual(scan(dir, table).problems, []);
  assert.deepEqual(table, original);
});


test('schema versions fail before touching the governed filesystem', () => {
  assert.match(scan('/nonexistent-structure-project', { version: 2 }).problems.join('\n'), /unsupported schema major 2/);
});

test('shared resolution accepts reader imports of external modules and launches of non-Node targets', t => {
  const reader = { name: 'custom', files: ['**/*.mjs'], edges(file) {
    return file === 'packages/a/index.mjs' ? [{ kind: 'import', to: 'external-lib' }, { kind: 'launch', to: 'packages/b/entry.bin' }] : [];
  } };
  const { result } = fixture(t, { 'packages/b/entry.bin': '' }, table => {
    for (const row of Object.values(table.pieces)) row.readers = ['custom'];
  }, [reader]);
  assert.deepEqual(result.edges.map(({ kind, target }) => [kind, target]), [['external', 'external-lib'], ['launch', 'b']]);
});

test('unowned Node imports retain the original spelling in normalized detail', t => {
  const { result } = fixture(t, { 'packages/a/index.mjs': "import '../../missing.mjs';", 'missing.mjs': '' });
  assert.deepEqual(result.edges, [{ file: 'packages/a/index.mjs', from: 'a', phase: 'runtime', kind: 'unowned-import', target: 'missing.mjs', detail: '../../missing.mjs' }]);
});
