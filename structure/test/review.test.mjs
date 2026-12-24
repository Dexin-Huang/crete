import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { fixture } from './fixtures.mjs';
import rust from '../readers/rust.mjs';
import { validateTable } from '../schema.mjs';

for (const name of ['package.json', 'launch.json']) test(`invalid ${name} cannot use dynamic permission`, t => {
  const file = `packages/a/${name}`;
  const { result } = fixture(t, { [file]: '{ "dependencies": { "evil": "1" }, }' }, table => {
    table.launchFiles = [file];
    table.pieces.a.dynamic = { runtime: 'Configured launches.' };
  });
  assert.deepEqual(result.problems, [
    `${file} (runtime): invalid -> unparseable JSON`,
    'a: stale dynamic declaration for runtime',
  ]);
  assert.deepEqual(result.edges.map(({ kind, status }) => [kind, status]), [['invalid', undefined]]);
});

test('invalid JSON can only use an exact invalid exception', t => {
  const { result } = fixture(t, { 'packages/a/package.json': '{' }, table => {
    table.exceptions.push({ file: 'packages/a/package.json', phase: 'runtime', kind: 'invalid', target: 'unparseable JSON', detail: '', reason: 'Known malformed fixture.' });
  });
  assert.deepEqual(result.problems, []);
});

test('invalid Rust retains recovered use, mod and include edges', () => {
  rust.setup([
    { file: 'a/Cargo.toml', text: '[package]\nname="a"\nedition="2021"\n[dependencies]\nb={path="../b"}' },
    { file: 'b/Cargo.toml', text: '[package]\nname="b"\nedition="2021"' },
  ], ['a/src/lib.rs', 'a/src/child.rs', 'b/src/lib.rs']);
  assert.deepEqual(rust.edges('a/src/lib.rs', 'use b::Secret; mod child; include!("../../b/src/lib.rs"); fn bad() { let = ; }'), [
    { kind: 'invalid', to: 'unparseable Rust' },
    { kind: 'import', to: 'a/src/child.rs' },
    { kind: 'import', to: 'b/src/lib.rs' },
  ]);
});

test('invalid Rust cannot use dynamic permission or hide forbidden imports', t => {
  const { result } = fixture(t, {
    'packages/a/Cargo.toml': '[package]\nname="a"\nedition="2021"\n[dependencies]\nb={path="../b"}',
    'packages/b/Cargo.toml': '[package]\nname="b"\nedition="2021"',
    'packages/a/src/lib.rs': 'use b::Secret; fn bad() { let = ; }',
    'packages/b/src/lib.rs': '',
  }, table => {
    table.pieces.a.readers.push('rust'); table.pieces.b.readers.push('rust');
    table.pieces.a.dynamic = { runtime: 'Configured macros.' };
  });
  assert.deepEqual(result.problems, [
    'packages/a/Cargo.toml (runtime): import -> b [packages/b/src/lib.rs]',
    'packages/a/src/lib.rs (runtime): invalid -> unparseable Rust',
    'packages/a/src/lib.rs (runtime): import -> b [packages/b/src/lib.rs]',
    'a: stale dynamic declaration for runtime',
  ]);
});

const launchCode = source => ({ 'packages/a/index.mjs': `import { spawnSync, execSync, fork } from 'node:child_process'; ${source}` });
const signatures = result => result.edges.map(({ kind, target, detail }) => [kind, target, detail]);
const program = name => ['external-program', name, ''];
const script = name => ['launch', 'b', `packages/b/${name}`];
const scripts = Object.fromEntries(['packages/a/local.mjs', 'packages/a/local.sh', 'packages/a/script.sh', 'packages/b/run', 'packages/b/run.sh', 'packages/b/evil.cjs', 'packages/b/evil.mjs', 'packages/b/evil.sh', 'packages/b/other.mjs'].map(file => [file, '']));
for (const [source, target] of [
  ['import("./b/x.mjs").then(m => m.f())', 'b/x.mjs'],
  ['(await import("./b/x.mjs")).f()', 'b/x.mjs'],
  ['React.lazy(() => import("./b/x.mjs").then(m => ({ default: m.X })))', 'b/x.mjs'],
  ['import("./kit").then(({ loadKit }) => loadKit())', 'kit/index.mjs'],
  ['const specifier = "./b/" + "x.mjs"; import(specifier).then(m => m.f())', 'b/x.mjs'],
  ['require("./b/x.mjs").f()', 'b/x.mjs'],
  ['const specifier = "./b/" + "x.mjs"; const { f } = require(specifier); f()', 'b/x.mjs'],
]) test(`ordinary load result: ${source}`, t => {
  const { result } = fixture(t, { 'packages/index.mjs': source, [`packages/${target}`]: '' }, table => {
    table.pieceRoots = [];
    table.pieces.a.paths = ['packages/**'];
    table.pieces.b.paths = [`packages/${target.split('/')[0]}/**`];
    table.pieces.a.imports.runtime = ['b'];
  });
  assert.deepEqual(signatures(result), [['import', 'b', `packages/${target}`]]);
  assert.deepEqual(result.problems, []);
});

for (const source of [
  'import("node:child_process").then(cp => cp.spawnSync("node", ["../b/x.mjs"]))',
  'require("node:child_process").spawnSync("node", ["../b/x.mjs"])',
  'import(specifier).then(m => m.f())',
  'require(specifier).f()',
]) test(`sensitive or unresolved load is not a silent pass: ${source}`, t => {
  const { result } = fixture(t, { 'packages/a/index.mjs': source, 'packages/b/x.mjs': '' });
  assert.ok(result.problems.length, JSON.stringify(result.edges));
  assert.ok(result.edges.some(edge => edge.kind === 'computed' || (edge.kind === 'launch' && edge.target === 'b')));
});

for (const [source, expected] of [
  ["spawnSync('node ../b/index.mjs', [], { shell: true })", [program('node'), script('index.mjs')]],
  ["spawnSync('git', ['status', '&&', 'node', '../b/index.mjs'], { shell: true })", ['computed']],
  ["execSync('PATH=/usr/bin node ../b/index.mjs')", ['computed']],
  ["fork('./local.mjs', [], { execPath: '../b/run', execArgv: ['--require', '../b/evil.cjs', '-e', '1'] })", [script('run'), script('evil.cjs'), 'computed']],
  ["fork('../b/index.mjs', [], { execPath: unknown, execArgv: ['--require', '../b/evil.cjs'] })", ['computed', script('evil.cjs'), script('index.mjs')]],
  ["fork('../b/index.mjs', [], { execArgv: unknown })", ['computed', program('node'), script('index.mjs')]],
  ["spawnSync('bun', ['test', '../b/index.mjs'])", [program('bun'), 'computed']],
  ["spawnSync('deno', ['eval', \"import('../b/index.mjs')\"])", [program('deno'), 'computed']],
  ["spawnSync('deno', ['-q', 'run', '../b/index.mjs'])", [program('deno'), script('index.mjs')]],
  ["spawnSync('node', ['--test', './local.mjs', '../b/index.mjs', '../b/other.mjs'])", [program('node'), script('index.mjs'), script('other.mjs')]],
  ["spawnSync('node', ['-e', '1', '--require', '../b/evil.mjs'])", [program('node'), 'computed', script('evil.mjs')]],
  ["spawnSync('node', ['-e', '1', '--import', '../b/evil.mjs'])", [program('node'), 'computed', script('evil.mjs')]],
  ["spawnSync('sh', ['-e', '../b/run.sh'])", [program('sh'), script('run.sh')]],
  ["spawnSync('sh', ['-e', './local.sh'])", [program('sh')]],
  ["spawnSync('bash', ['-r', 'script.sh'])", [program('bash')]],
  ["spawnSync('bun', ['install'], { cwd: 'packages/b' })", [program('bun'), 'computed']],
  ["spawnSync('node', ['--test'])", [program('node'), 'computed']],
  ["spawnSync('git', ['status'], { shell: unknown })", ['computed', program('git')]],
]) test(`review launch law: ${source}`, t => {
  const { result } = fixture(t, { ...launchCode(source), ...scripts });
  assert.deepEqual(signatures(result), expected.map(edge => edge === 'computed' ? ['computed', source, ''] : edge));
});

for (const text of ['node ../b/run; git status', 'node *.mjs', 'node $(pwd)', 'node (run)', 'node ~user/run', 'node `pwd`', 'node ../b/run?']) test(`shell grammar rejects ${text}`, t => {
  const source = `execSync(${JSON.stringify(text)})`;
  assert.deepEqual(signatures(fixture(t, launchCode(source)).result), [['computed', source, '']]);
});

test('dynamic inline evaluation retains the forbidden preload diagnostic', t => {
  const source = "spawnSync('node', ['-e', '1', '--require', '../b/evil.mjs'])";
  const { result } = fixture(t, { ...launchCode(source), ...scripts }, table => { table.pieces.a.dynamic = { runtime: 'Evaluates configured code.' }; });
  assert.deepEqual(result.problems, ['packages/a/index.mjs (runtime): launch -> b [packages/b/evil.mjs]']);
});

test('test mode retains later files after an unresolved operand', t => {
  const source = "spawnSync('node', ['--test', unknown, '../b/index.mjs'])";
  assert.deepEqual(signatures(fixture(t, launchCode(source)).result), [program('node'), ['computed', source, ''], script('index.mjs')]);
});

test('declared JSON command strings use the simple-command grammar', t => {
  const { result } = fixture(t, { 'packages/a/launch.json': '{"command":"node ../b/index.mjs","driver":"PATH=/usr/bin node ../b/other.mjs"}' }, table => { table.launchFiles = ['packages/a/launch.json']; });
  assert.deepEqual(signatures(result), [program('node'), script('index.mjs'), ['computed', '"PATH=/usr/bin node ../b/other.mjs"', '']]);
});

for (const source of [
  "import cp = require('node:child_process'); cp.spawnSync('node', ['../b/index.mjs']);",
  "import { default as cp } from 'node:child_process'; cp.spawnSync('node', ['../b/index.mjs']);",
  "const mod = 'node:child_process'; const { spawnSync } = await import(mod); spawnSync('node', ['../b/index.mjs']);",
]) test(`review binding: ${source}`, t => {
  const { result } = fixture(t, { 'packages/a/index.ts': source });
  assert.deepEqual(signatures(result), [program('node'), script('index.mjs')]);
});

for (const source of [
  "import { default as mod } from 'node:module'; mod.createRequire(import.meta.url)('../b/index.mjs');",
  "import.meta['resolve']('../b/index.mjs');",
  "module['require']('../b/index.mjs');",
  "type T = import('./local.mjs').A<import('../b/index.mjs').B>;",
]) test(`review module loading: ${source}`, t => {
  assert.deepEqual(signatures(fixture(t, { 'packages/a/index.ts': source, ...scripts }).result), [['import', 'b', 'packages/b/index.mjs']]);
});

for (const assignment of ["[target] = ['../b/index.mjs'];", "({ path: target } = config);", "for (target of ['../b/index.mjs'])", "for (target in config)"]) test(`review reassignment: ${assignment}`, t => {
  const source = `import { fork } from 'node:child_process'; let target = './local.mjs'; ${assignment} fork(target);`;
  assert.deepEqual(signatures(fixture(t, { 'packages/a/index.mjs': source }).result), [program('node'), ['computed', 'fork(target)', '']]);
});

for (const [source, site] of [
  ["export { spawnSync } from 'node:child_process';", "export { spawnSync } from 'node:child_process';"],
  ["import { spawnSync } from 'node:child_process'; export { spawnSync };", 'spawnSync'],
  ["export * from 'node:child_process';", "export * from 'node:child_process';"],
  ["export { createRequire } from 'node:module';", "export { createRequire } from 'node:module';"],
  ["import cp from 'node:child_process'; export default cp;", 'cp'],
  ["import cp from 'node:child_process'; const holder = { run: cp.spawnSync };", 'cp.spawnSync'],
]) test(`unsupported module alias reports its reference: ${source}`, t => {
  assert.deepEqual(fixture(t, { 'packages/a/index.mjs': source }).result.problems, [`packages/a/index.mjs (runtime): computed -> ${site}`]);
});

test('relative folder imports retain the cross-piece restriction', t => {
  const { result } = fixture(t, { 'packages/a/index.mjs': "import '../b';", 'packages/b/other.mjs': '' }, (table, dir) => {
    rmSync(join(dir, 'packages/b/index.mjs'));
    table.pieces.a.node = { noCrossPieceRelativeImports: true };
    table.pieces.a.imports.runtime = ['b'];
  });
  assert.deepEqual(result.problems, ['packages/a/index.mjs (runtime): relative-import -> b [packages/b]']);
});

for (const [body, site] of [
  ['const run = choose ? cp.spawn : cp.fork;', ['cp.spawn', 'cp.fork']],
  ['const { ...rest } = cp;', ['cp']],
  ['holder.run = cp.spawn;', ['cp.spawn']],
  ['consume(cp.spawn);', ['cp.spawn']],
  ['function select() { return cp.spawn; }', ['cp.spawn']],
]) test(`unmodeled alias escape: ${body}`, t => {
  assert.deepEqual(fixture(t, { 'packages/a/index.mjs': `import cp from 'node:child_process'; ${body}` }).result.problems, site.map(reference => `packages/a/index.mjs (runtime): computed -> ${reference}`));
});

test('getBuiltinModule is a checked module-loading position', t => {
  const { result } = fixture(t, { 'packages/a/index.mjs': "process.getBuiltinModule('node:fs');" }, table => { table.pieces.a.node = { builtins: [] }; });
  assert.deepEqual(result.problems, ['packages/a/index.mjs (runtime): invalid -> node:fs [built-in not allowed by node.builtins]']);
});

for (const expression of ['dirname()', "join(['a'])", 'pathToFileURL()', "fileURLToPath('file://host/x')", "'file://host/x'"]) test(`invalid evaluated path does not abort later imports: ${expression}`, t => {
  const call = `import(${expression})`;
  const { result } = fixture(t, { 'packages/a/index.mjs': `import { dirname, join } from 'node:path'; import { pathToFileURL, fileURLToPath } from 'node:url'; ${call}; import '../b/index.mjs';` });
  assert.deepEqual(result.problems, [`packages/a/index.mjs (runtime): computed -> ${call}`, 'packages/a/index.mjs (runtime): import -> b [packages/b/index.mjs]']);
});

test('the absolute repository root resolves to the root owner', t => {
  const { result } = fixture(t, { ...launchCode("spawnSync('node', ['${REPO}']);"), 'root.mjs': '' }, table => {
    table.pieces.root = { ...table.pieces.a, paths: ['**'] };
  });
  assert.deepEqual(result.problems, ['packages/a/index.mjs (runtime): launch -> root']);
});

test('empty dynamic maps are rejected', t => {
  assert.deepEqual(fixture(t, {}, table => { table.pieces.a.dynamic = {}; }).result.problems, ['a.dynamic: expected at least one phase reason']);
});

test('missing inherited Rust edition defaults to 2015', () => {
  rust.setup([
    { file: 'Cargo.toml', text: '[workspace]\nmembers=["a"]' },
    { file: 'a/Cargo.toml', text: '[package]\nname="a"\nedition.workspace=true' },
  ], ['a/src/lib.rs']);
  assert.deepEqual(rust.edges('a/src/lib.rs', 'use std::fmt;'), [{ kind: 'computed', to: 'a/src/lib.rs (edition 2015 not supported)' }]);
});

test('scan validates the table once', t => {
  let reads = 0;
  const { result, table } = fixture(t, {}, table => { Object.defineProperty(table, 'version', { enumerable: true, get() { reads++; return 1; } }); });
  assert.deepEqual(result.problems, []);
  const scanReads = reads;
  reads = 0;
  assert.deepEqual(validateTable(table), []);
  assert.equal(scanReads, reads);
});

test('scan uses one tracked snapshot for readers and flows', t => {
  let root;
  const { result } = fixture(t, {}, (table, dir) => { root = dir; }, [{
    name: 'node', files: ['**/*.mjs'],
    setup() { rmSync(join(root, 'contracts/flow.md')); },
    edges() { return []; },
  }]);
  assert.deepEqual(result.problems, []);
});

test('repeated scoped bindings do not expand every alias path', () => {
  const source = Array.from({ length: 20 }, (_, n) => `function f${n}() { const a = missing; const b = a; const c = b; const d = c; const e = d; consume(e); }`).join('\n');
  const script = `import { createNodeReader } from ${JSON.stringify(new URL('../readers/node.mjs', import.meta.url).href)}; const reader = createNodeReader({root: '/repo'}); const text = ${JSON.stringify(source)}; reader.setup([{file:'index.mjs',text}]); const edges = reader.edges('index.mjs',text); console.log(JSON.stringify({ edges, seconds: process.cpuUsage().user / 1e6 }));`;
  // The work it takes, not the time: on a busy machine a second of work can take many.
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 60000 });
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  const { edges, seconds } = JSON.parse(result.stdout);
  assert.deepEqual(edges, []);
  assert.ok(seconds < 5, `${seconds} s of work`);
});

test('object keys and import metadata values do not alias module loaders', t => {
  const source = "function data() { return { module: 'file', require: 'label', url: import.meta.url }; } let worker; worker = new Worker(new URL('./worker.mjs', import.meta.url));";
  assert.deepEqual(fixture(t, { 'packages/a/index.mjs': source }).result.problems, []);
});

for (const source of [
  "import mod from 'node:module'; function f1() { const x = mod.isBuiltin; } function f2() { const x = mod.createRequire; x(import.meta.url)('../b/index.mjs'); }",
  "const load = require; function f1() { const m = load('node:path'); } function f2() { const m = load('node:child_process'); m.spawnSync('node', ['../b/index.mjs']); }",
  "const meta = import.meta; function f1() { const x = meta.url; } function f2() { const x = meta.resolve; x('../b/index.mjs'); }",
  "const m = module; function f1() { const x = m.exports; } function f2() { const x = m.require; x('../b/index.mjs'); }",
  "const p = process; function f1() { const x = p; } function f2() { const x = p.getBuiltinModule('node:child_process'); x.spawnSync('node', ['../b/index.mjs']); }",
  "export default () => cp.spawnSync;",
  "const holder = { run: () => cp.spawnSync }; holder.run()('node', ['../b/index.mjs']);",
  "export const h = Object.assign({}, { run: cp.spawnSync });",
  "(require as any)('../b/index.mjs');",
  "(spawnSync as any)('node', ['../b/index.mjs']);",
  "const run = cp.spawnSync as typeof cp.spawnSync; run('node', ['../b/index.mjs']);",
  "cp.spawnSync!('node', ['../b/index.mjs']);",
  "(process as any).getBuiltinModule('node:fs');",
  "(import.meta as any).resolve('../b/index.mjs');",
  "(cp.spawnSync satisfies Function)('node', ['../b/index.mjs']);",
  "(<Function>cp.spawnSync)('node', ['../b/index.mjs']);",
  "const getRun = () => cp.spawnSync; getRun()('node', ['../b/index.mjs']);",
  "class Runner { run = spawnSync; go() { this.run('node', ['../b/index.mjs']); } }",
  "const run = (choose ? cp.spawn : cp.fork); run('node', ['../b/index.mjs']);",
  "const run = [cp.spawnSync][0];",
  "const run = ({ s: cp.spawnSync }).s;",
  "(0, cp.spawnSync)('node', ['../b/index.mjs']);",
  "export import exported = require('node:child_process');",
  "globalThis.process.getBuiltinModule('node:child_process').spawnSync('node', ['../b/index.mjs']);",
  "const { missing } = './local.mjs'; fork(missing);",
]) test(`sensitive reference law: ${source}`, t => {
  const { result } = fixture(t, { 'packages/a/index.ts': `import cp, { spawnSync, fork } from 'node:child_process'; ${source}` }, table => { table.pieces.a.node = { builtins: ['node:child_process', 'node:module'] }; });
  assert.ok(result.edges.some(edge => ['computed', 'invalid', 'import', 'launch'].includes(edge.kind)), JSON.stringify(result.edges));
});

for (const [source, site] of [
  ["const { resolve: load } = import.meta; load('../b/index.mjs');", 'import.meta'],
  ["const { require: load } = module; load('../b/index.mjs');", 'module'],
  ["import { createRequire } from 'node:module'; const load = createRequire(import.meta.url);", 'createRequire(import.meta.url)'],
  ["const cp = require('node:child_process'); const run = cp.spawn;", 'cp.spawn'],
]) test(`only plain load bindings are trusted: ${source}`, t => {
  assert.ok(fixture(t, { 'packages/a/index.mjs': source }).result.problems.includes(`packages/a/index.mjs (runtime): computed -> ${site}`));
});

for (const source of [
  "const fs = await import('node:fs'); const read = fs.readFile;",
  "const path = require('node:path'); const at = path.join;",
]) test(`ordinary built-in load result: ${source}`, t => {
  const { result } = fixture(t, { 'packages/a/index.mjs': source });
  assert.deepEqual(result.edges, []);
  assert.deepEqual(result.problems, []);
});

for (const source of [
  "const { fallback = cp.spawnSync } = config;",
  "import { createRequire } from 'node:module'; const load = createRequire(unknown);",
  "const object = { [cp.spawnSync]: 1 };",
  "export { cp as runner };",
  "const run = require('node:child_process')[unknown];",
  "import child = require('node:child_process'); function f(child) { child.spawnSync('node', args); }",
]) test(`sensitive references in binding and property syntax: ${source}`, t => {
  assert.ok(fixture(t, { 'packages/a/index.ts': `import cp from 'node:child_process'; ${source}` }).result.edges.some(edge => edge.kind === 'computed'));
});

test('finished origin results survive shared paths and cycles terminate', t => {
  const { result } = fixture(t, { 'packages/a/index.mjs': "const cycle = cycle(); import mod from 'node:module'; mod.isBuiltin('node:fs'); mod.createRequire(import.meta.url)('../b/index.mjs');" });
  assert.ok(result.edges.some(edge => edge.kind === 'import' && edge.target === 'b'));
});

for (const operation of ['exec', 'execSync']) for (const [args, expected] of [
  ["'node ./local.mjs', { shell: '../b/index.mjs' }", script('index.mjs')],
  ["'git status', { shell: 'zsh' }", program('zsh')],
  ["'git status', { shell: unknown }", 'computed'],
  ["'git status', opts", 'computed'],
]) test(`exec shell option: ${operation}(${args})`, t => {
  const source = `${operation}(${args})`;
  const { result } = fixture(t, { 'packages/a/index.mjs': `import { ${operation} } from 'node:child_process'; ${source}` });
  assert.ok(signatures(result).some(edge => JSON.stringify(edge) === JSON.stringify(expected === 'computed' ? ['computed', source, ''] : expected)), JSON.stringify(result.edges));
});

for (const flag of ['+e', '+x', '+o']) for (const tail of ["'../b/index.mjs'", "'-c', 'node ../b/index.mjs'"]) test(`shell plus flag ${flag} before ${tail} is unresolved`, t => {
  const { result } = fixture(t, launchCode(`spawnSync('sh', ['${flag}', ${tail}])`));
  assert.ok(result.edges.some(edge => edge.kind === 'computed'), JSON.stringify(result.edges));
  assert.ok(!result.edges.some(edge => edge.kind === 'launch' && edge.detail.endsWith(flag)));
});

for (const options of ['opts', '{ ...opts }']) for (const [argv, expected] of [
  ["[new URL('../b/index.mjs', import.meta.url), arg]", script('index.mjs')],
  ["['--import', 'tsx', arg]", ['external', 'tsx', '']],
]) test(`unknown options retain resolved operands: ${argv}, ${options}`, t => {
  const { result } = fixture(t, launchCode(`spawnSync('node', ${argv}, ${options})`), table => { table.pieces.a.dynamic = { runtime: 'Configured launch operands.' }; });
  assert.ok(signatures(result).some(edge => JSON.stringify(edge) === JSON.stringify(expected)), JSON.stringify(result.edges));
  assert.ok(result.edges.some(edge => edge.kind === 'computed' && edge.status === 'permitted-dynamic'));
});

test('an explicit shell before spread options retains its edge', t => {
  const { result } = fixture(t, { ...launchCode("spawnSync('git', ['status'], { shell: '../b/evil.sh', ...opts })"), ...scripts });
  assert.ok(result.edges.some(edge => edge.kind === 'launch' && edge.target === 'b' && edge.detail === 'packages/b/evil.sh'));
  assert.ok(result.edges.some(edge => edge.kind === 'computed'));
});

for (const source of [
  "type T = { nested: { value: import('../b/index.mjs').Value } };",
  "type T = { method(): Promise<import('../b/index.mjs').Value> };",
]) test(`type-only containers retain nested imports: ${source}`, t => {
  assert.deepEqual(signatures(fixture(t, { 'packages/a/index.ts': source }).result), [['import', 'b', 'packages/b/index.mjs']]);
});

for (const source of [
  "import('node:process').then(p => p.getBuiltinModule('node:child_process').spawnSync('node', ['../b/index.mjs']));",
  "import('process').then(({ getBuiltinModule }) => getBuiltinModule('node:child_process').spawnSync('node', ['../b/index.mjs']));",
  "const p = import('node:process');\np.then(m => m.getBuiltinModule('node:child_process').spawnSync('node', ['../b/index.mjs']));",
  "import('node:process').then(p => p.getBuiltinModule('node:fs'));",
]) test(`Neon final2 process Promise: ${source}`, t => {
  const { result } = fixture(t, { 'packages/a/index.mjs': source }, table => {
    table.pieces.a.node = { builtins: ['node:process'] };
  });
  assert.ok(result.edges.some(edge => edge.kind === 'computed'), JSON.stringify(result.edges));
  assert.ok(result.problems.some(problem => problem.includes('computed ->')));
});

for (const source of [
  "export { getBuiltinModule } from 'node:process';",
  "export * from 'node:process';",
  "export { default } from 'process';",
  "export * as p from 'process';",
  "export { mainModule } from 'node:process';",
]) test(`Neon final2 process re-export: ${source}`, t => {
  const { result } = fixture(t, {
    'packages/a/re.mjs': source,
    'packages/a/index.mjs': "import { getBuiltinModule } from './re.mjs';\ngetBuiltinModule('node:child_process').spawnSync('node', ['../b/index.mjs']);",
  });
  assert.ok(result.edges.some(edge => edge.file === 'packages/a/re.mjs' && edge.kind === 'computed' && edge.target === source), JSON.stringify(result.edges));
});

for (const [extension, source, expected] of [
  ['mjs', "const names = items.map(process => process.name);\nprocess.getBuiltinModule('node:child_process').spawnSync('node', ['../b/index.mjs']);", script('index.mjs')],
  ['cjs', "function format(module) { return module.name; }\nmodule.require('../b/cjs.cjs');", ['import', 'b', 'packages/b/cjs.cjs']],
  ['cjs', "function check(require) { return Boolean(require); }\nrequire('../b/cjs.cjs');", ['import', 'b', 'packages/b/cjs.cjs']],
  ['ts', "interface Runner { stop(process: unknown): void; }\nprocess.getBuiltinModule('node:child_process').spawnSync('node', ['../b/index.mjs']);", script('index.mjs')],
  ['ts', "type Fn = (module: string) => void; module.require('../b/cjs.cjs');", ['import', 'b', 'packages/b/cjs.cjs']],
  ['ts', "type Opts = { validate: (require: boolean) => void }; require('../b/cjs.cjs');", ['import', 'b', 'packages/b/cjs.cjs']],
  ['mjs', "global.process.getBuiltinModule('node:child_process').spawnSync('node', ['../b/index.mjs']);", script('index.mjs')],
  ['cjs', "process.mainModule.require('../b/cjs.cjs');", ['import', 'b', 'packages/b/cjs.cjs']],
]) test(`Neon final2 global resolution: ${source}`, t => {
  const { result } = fixture(t, { [`packages/a/index.${extension}`]: source, 'packages/b/cjs.cjs': '' });
  assert.ok(signatures(result).some(edge => JSON.stringify(edge) === JSON.stringify(expected)), JSON.stringify(result.edges));
  assert.ok(!result.edges.some(edge => edge.kind === 'computed'), JSON.stringify(result.edges));
});

const nodeGlobalCalls = {
  require: "require('../b/index.mjs');",
  module: "module.require('../b/index.mjs');",
  process: "process.getBuiltinModule('node:child_process').fork('../b/index.mjs');",
  globalThis: "globalThis.process.getBuiltinModule('node:child_process').fork('../b/index.mjs');",
  global: "global.process.getBuiltinModule('node:child_process').fork('../b/index.mjs');",
};
for (const [name, call] of Object.entries(nodeGlobalCalls)) {
  for (const declaration of [
    `function unrelated(${name}) {}`,
    `{ const ${name} = {}; }`,
    `function unrelated() { var ${name}; }`,
    `type ${name} = string;`,
    `interface ${name} { value: string; }`,
    `declare const ${name}: unknown;`,
    `declare function helper(${name}: unknown): void;`,
    `import type { ${name} } from 'node:fs';`,
    `import { type ${name} } from 'node:fs';`,
  ]) test(`Neon final2 unrelated binding: ${declaration}`, t => {
    const { result } = fixture(t, { 'packages/a/index.ts': `${declaration}\n${call}` });
    assert.ok(result.edges.some(edge => edge.target === 'b' && ['import', 'launch'].includes(edge.kind)), JSON.stringify(result.edges));
  });
  for (const source of [
    `function enclosing(${name}) { ${call} }`,
    `{ const ${name} = {}; ${call} }`,
    `function enclosing() { if (flag) { var ${name}; } ${call} }`,
    `try {} catch (${name}) { ${call} }`,
    `for (const ${name} of items) { ${call} }`,
    `const fn = function ${name}() { ${call} };`,
    `const C = class ${name} { run() { ${call} } };`,
  ]) test(`Neon final2 enclosing binding: ${source}`, t => {
    const { result } = fixture(t, { 'packages/a/index.mjs': source });
    assert.deepEqual(result.edges, []);
    assert.deepEqual(result.problems, []);
  });
}

test('Neon final2 require.resolve options are computed', t => {
  const source = "require.resolve('./index.mjs', { paths: [require('node:path').resolve(__dirname, '../b')] });";
  const { result } = fixture(t, { 'packages/a/index.cjs': source });
  assert.deepEqual(signatures(result), [['computed', source.slice(0, -1), '']]);
});

test('Neon final2 import.meta.resolve returns a string', t => {
  const source = "const u = import.meta.resolve('node:child_process'); console.log(u);";
  const { result } = fixture(t, { 'packages/a/index.mjs': source });
  assert.deepEqual(result.edges, []);
  assert.deepEqual(result.problems, []);
});

for (const [source, target] of [
  ["spawnSync('git', ['status'], { shell: '../b/evil.sh' } as const)", 'evil.sh'],
  ["fork('./local.mjs', [], { execPath: '../b/run' } as ForkOptions)", 'run'],
  ["spawnSync('git', { shell: '../b/evil.sh' } satisfies Options)", 'evil.sh'],
]) test(`Neon final2 wrapped launch options: ${source}`, t => {
  const { result } = fixture(t, { 'packages/a/index.ts': `import { spawnSync, fork } from 'node:child_process'; ${source}`, ...scripts }, table => {
    table.pieces.a.dynamic = { runtime: 'Configured launches.' };
  });
  assert.ok(signatures(result).some(edge => JSON.stringify(edge) === JSON.stringify(script(target))), JSON.stringify(result.edges));
  assert.ok(result.problems.some(problem => problem.includes(`launch -> b [packages/b/${target}]`)));
  assert.ok(!result.edges.some(edge => edge.kind === 'computed'), JSON.stringify(result.edges));
});

for (const source of [
  "export import fs = require('node:fs');",
  'module.exports = { a: 1 };',
]) test(`Neon final2 ordinary export: ${source}`, t => {
  const { result } = fixture(t, { 'packages/a/index.ts': source });
  assert.deepEqual(result.edges, []);
  assert.deepEqual(result.problems, []);
});

for (const source of [
  "(await import('node:process')).getBuiltinModule('node:child_process').spawnSync('node', ['../b/index.mjs']);",
  "const p = import('node:process'); (await p).getBuiltinModule('node:child_process').spawnSync('node', ['../b/index.mjs']);",
]) test(`Neon final2 awaited process stays parsed: ${source}`, t => {
  const { result } = fixture(t, { 'packages/a/index.mjs': source });
  assert.deepEqual(signatures(result), [program('node'), script('index.mjs')]);
});

test('Neon final2 awaited process env stays data', t => {
  const { result } = fixture(t, { 'packages/a/index.mjs': "console.log((await import('node:process')).env);" });
  assert.deepEqual(result.edges, []);
});

test('Neon final2 CommonJS exports still inspect sensitive values', t => {
  const { result } = fixture(t, { 'packages/a/index.cjs': "module.exports = { run: require('node:child_process').spawnSync };" });
  assert.deepEqual(signatures(result), [['computed', "require('node:child_process').spawnSync", '']]);
});

for (const name of Object.keys(nodeGlobalCalls)) test(`Neon final2 scoped reassignment: ${name}`, t => {
  const source = `let ${name} = await import('node:process'); ${name} = other; ${name}.getBuiltinModule('node:child_process').fork('../b/index.mjs');`;
  const { result } = fixture(t, { 'packages/a/index.mjs': source });
  assert.ok(result.edges.some(edge => edge.kind === 'computed'), JSON.stringify(result.edges));
  assert.ok(!result.edges.some(edge => edge.kind === 'launch'), JSON.stringify(result.edges));
});
