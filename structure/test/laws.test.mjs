import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixture } from './fixtures.mjs';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const code = text => ({ 'packages/a/index.mjs': `import { spawnSync } from 'node:child_process'; ${text}` });

for (const global of ['globalThis', 'global']) {
  test(`unknown global-object key stays unresolved: ${global}`, t => {
    const source = `${global}[['pro','cess'].join('')].getBuiltinModule('node:fs');`;
    const { result } = fixture(t, { 'packages/a/index.mjs': source }, table => { table.pieces.a.node = { builtins: [] }; });
    assert.ok(result.edges.some(edge => edge.file === 'packages/a/index.mjs' && edge.kind === 'computed'));
  });

  test(`known global-object key stays silent: ${global}`, t => {
    const { result } = fixture(t, { 'packages/a/index.mjs': `${global}['process'].pid;` });
    assert.deepEqual(result.edges, []);
    assert.deepEqual(result.problems, []);
  });
}

test('PATH programs have separate per-phase external permissions', t => {
  const files = code(`spawnSync('git', args, { cwd, env, stdio, encoding, input, maxBuffer, timeout });`);
  const denied = fixture(t, files).result;
  assert.deepEqual(denied.problems, ['packages/a/index.mjs (runtime): external-program -> git']);
  assert.deepEqual(fixture(t, files, table => {
    table.pieces.a.external.programs = { runtime: ['g*'], test: [] };
  }).result.problems, []);
  assert.deepEqual(fixture(t, files, table => {
    table.pieces.a.external.runtime = ['git'];
    table.pieces.a.external.programs = { runtime: [], test: ['git'] };
  }).result.problems, denied.problems);
});

test('only relative targets depend on unresolved cwd', t => {
  const { result } = fixture(t, code(`spawnSync('../b/run', [], { cwd }); spawnSync('/outside/run', [], { cwd });`));
  assert.deepEqual(result.problems, [
    "packages/a/index.mjs (runtime): computed -> spawnSync('../b/run', [], { cwd })",
    'packages/a/index.mjs (runtime): unowned-launch -> /outside/run',
  ]);
});

for (const program of ['node', 'bun', 'deno', 'python3', 'sh', 'bash']) test(`${program} declares both interpreter and static script`, t => {
  const { result } = fixture(t, { ...code(`spawnSync('${program}', [${['bun', 'deno'].includes(program) ? "'run', " : ''}'../b/run', argument], { env });`), 'packages/b/run': '' });
  assert.deepEqual(result.edges.map(({ kind, target }) => [kind, target]), [['external-program', program], ['launch', 'b']]);
});
for (const args of ["['-c', 'echo hello']", "['--eval=1']", "['--print=1']", "[script]", "['--require', preload, '../b/run']"]) test(`interpreter uncertainty remains visible: ${args}`, t => {
  const { result } = fixture(t, code(`spawnSync('sh', ${args});`));
  assert.ok(result.edges.some(edge => edge.kind === 'external-program' && edge.target === 'sh'));
  assert.ok(result.edges.some(edge => edge.kind === 'computed'));
});
test('static interpreter preloads and scripts are independent resolved edges', t => {
  const { result } = fixture(t, { ...code(`spawnSync('node', ['--import', 'tsx', '--require', '../b/preload.cjs', '../b/run', arg]);`), 'packages/b/preload.cjs': '', 'packages/b/run': '' });
  assert.deepEqual(result.edges.map(({ kind, target, detail }) => [kind, target, detail]), [
    ['external-program', 'node', ''], ['external', 'tsx', ''], ['launch', 'b', 'packages/b/preload.cjs'], ['launch', 'b', 'packages/b/run'],
  ]);
});

test('dynamic permissions retain computed inventory with their reason and do not allow resolved edges', t => {
  const { result } = fixture(t, { ...code(`spawnSync(program); spawnSync('../b/run'); spawnSync('/outside/run');`), 'packages/b/run': '' }, table => {
    table.pieces.a.dynamic = { runtime: 'Selects a program from user configuration.' };
  });
  assert.deepEqual(result.problems, [
    'packages/a/index.mjs (runtime): launch -> b [packages/b/run]',
    'packages/a/index.mjs (runtime): unowned-launch -> /outside/run',
  ]);
  assert.equal(result.edges[0].status, 'permitted-dynamic');
  assert.equal(result.edges[0].reason, 'Selects a program from user configuration.');
});
test('dynamic is phase-specific and unused declarations are stale', t => {
  const { result } = fixture(t, code('spawnSync(program);'), table => { table.pieces.a.dynamic = { test: 'Generated test programs.' }; });
  assert.deepEqual(result.problems, [
    'packages/a/index.mjs (runtime): computed -> spawnSync(program)',
    'a: stale dynamic declaration for test',
  ]);
});
test('dynamic reasons must be nonempty and phases known', t => {
  const { result } = fixture(t, {}, table => { table.pieces.a.dynamic = { runtime: ' ', build: 'Builds.' }; });
  assert.ok(result.problems.includes('a.dynamic.runtime: expected a non-empty string'));
  assert.ok(result.problems.includes('a.dynamic: unknown field build'));
});

test('drawings label unseen operations and distinguish runtime from test dynamism', async t => {
  const { draw } = await import('../draw.mjs');
  const { result, table } = fixture(t, {}, table => {
    table.pieces.a.dynamic = { runtime: 'Configured program.' };
    table.pieces.b.dynamic = { test: 'Generated fixtures.' };
  });
  const diagram = draw(table, result, { level: 2 });
  assert.match(diagram, /a: runtime dynamic \(unseen operations\)/);
  assert.match(diagram, /b: test dynamic \(unseen operations\)/);
  assert.match(diagram, /class folder\d+ dynamicRuntime/);
  assert.match(diagram, /class folder\d+ dynamicTest/);
  assert.match(diagram, /classDef dynamicRuntime .*stroke-width:3px/);
  assert.match(diagram, /classDef dynamicTest .*stroke-dasharray:5 5/);
});

test('JSON command arrays are inert unless launchFiles selects the file', t => {
  const files = { 'packages/a/data.json': '{"command":["till"],"driver":["salvage"]}' };
  assert.deepEqual(fixture(t, files).result.edges, []);
  const { result } = fixture(t, files, table => { table.launchFiles = ['packages/a/*.json']; });
  assert.deepEqual(result.edges.map(({ kind, target }) => [kind, target]), [['external-program', 'till'], ['external-program', 'salvage']]);
});

test('standard system bin paths name external programs, other absolute paths stay paths', t => {
  const { result } = fixture(t, code("spawnSync('/bin/sh', ['-c', source]); spawnSync('/usr/bin/git', args, {}); spawnSync('/opt/custom/git', args, {});"));
  assert.deepEqual(result.edges.map(({ kind, target }) => [kind, target]), [
    ['external-program', 'sh'], ['computed', "spawnSync('/bin/sh', ['-c', source])"], ['external-program', 'git'], ['unowned-launch', '/opt/custom/git'],
  ]);
});

for (const options of ['options', '{ ...options }', '{ cwd, env, stdio, encoding, input, maxBuffer, timeout }']) test(`PATH arguments and options do not hide the program: ${options}`, t => {
  const { result } = fixture(t, code(`spawnSync('git', args, ${options});`));
  assert.deepEqual(result.edges.map(({ kind, target }) => [kind, target]), [
    ...(options === '{ cwd, env, stdio, encoding, input, maxBuffer, timeout }' ? [] : [['computed', `spawnSync('git', args, ${options})`]]),
    ['external-program', 'git'],
  ]);
});
test('runtime program permissions do not grant test permissions', t => {
  const { result } = fixture(t, { 'packages/a/test/run.mjs': "import { spawnSync } from 'node:child_process'; spawnSync('git');" }, table => {
    table.pieces.a.external.programs = { runtime: ['git'], test: [] };
  });
  assert.deepEqual(result.problems, ['packages/a/test/run.mjs (test): external-program -> git']);
});
test('resolved cwd anchors relative scripts, absolute scripts ignore unknown cwd', t => {
  const { result } = fixture(t, { ...code(`
    spawnSync('node', ['run.mjs'], { cwd: new URL('../b/', import.meta.url) });
    spawnSync('node', [new URL('../b/absolute.mjs', import.meta.url)], { cwd });
  `), 'packages/b/run.mjs': '', 'packages/b/absolute.mjs': '' });
  assert.deepEqual(result.problems, [
    'packages/a/index.mjs (runtime): launch -> b [packages/b/run.mjs]',
    'packages/a/index.mjs (runtime): launch -> b [packages/b/absolute.mjs]',
  ]);
});
test('computed preloads do not hide a resolved forbidden script', t => {
  const { result } = fixture(t, { ...code("spawnSync('node', ['--import', preload, '../b/run']);"), 'packages/b/run': '' }, table => {
    table.pieces.a.dynamic = { runtime: 'Configured preload.' };
  });
  assert.deepEqual(result.problems, ['packages/a/index.mjs (runtime): launch -> b [packages/b/run]']);
  assert.equal(result.edges.find(edge => edge.kind === 'computed').status, 'permitted-dynamic');
});
test('dynamic does not permit undeclared programs or imports', t => {
  const { result } = fixture(t, code("spawnSync(program); spawnSync('git'); import 'undeclared';"), table => {
    table.pieces.a.dynamic = { runtime: 'Configured programs.' };
  });
  assert.deepEqual(result.problems, ['packages/a/index.mjs (runtime): external-program -> git', 'packages/a/index.mjs (runtime): external -> undeclared']);
});
test('schema validates launchFiles and both program phases', t => {
  const { result } = fixture(t, {}, table => {
    table.launchFiles = '../outside.json';
    table.pieces.a.external.programs = { runtime: ['git'] };
  });
  assert.ok(result.problems.includes('launchFiles: expected a list of strings'));
  assert.ok(result.problems.includes('a.external.programs.test: expected a list of strings'));
});

test('bare executable names are literal PATH lookups even with wildcard characters', t => {
  const { result } = fixture(t, code("spawnSync('tool*', args, { cwd });"));
  assert.deepEqual(result.problems, ['packages/a/index.mjs (runtime): external-program -> tool*']);
});

test('runtime drawing style resets test dashes when phases collapse together', async t => {
  const { draw } = await import('../draw.mjs');
  const { result, table } = fixture(t, {}, table => {
    table.pieces.a.dynamic = { runtime: 'Configured program.' };
    table.pieces.b.dynamic = { test: 'Generated program.' };
  });
  const diagram = draw(table, result, { level: 1 });
  assert.match(diagram, /class folder0 dynamicTest/);
  assert.match(diagram, /class folder0 dynamicRuntime/);
  assert.match(diagram, /classDef dynamicRuntime .*stroke-dasharray:none/);
  for (const prefix of ['classDef', 'class folder0']) {
    assert.ok(diagram.indexOf(`${prefix} dynamicTest`) >= 0);
    assert.ok(diagram.indexOf(`${prefix} dynamicTest`) < diagram.indexOf(`${prefix} dynamicRuntime`));
  }
});

for (const flags of ["'-W', 'ignore'", "'-X', 'dev'", "'--check-hash-based-pycs', 'always'", "'-Wignore'", "'-Xdev'"]) test(`Python option operands are not scripts: ${flags}`, t => {
  const { result } = fixture(t, { ...code(`spawnSync('python3', [${flags}, '../b/script.py']);`), 'packages/b/script.py': '' });
  assert.deepEqual(result.edges.map(({ kind, target, detail }) => [kind, target, detail]), [
    ['external-program', 'python3', ''], ['launch', 'b', 'packages/b/script.py'],
  ]);
});
test('unknown interpreter option shapes stay computed', t => {
  const { result } = fixture(t, code("spawnSync('node', ['--unknown-option', 'operand', '../b/script.mjs']);"));
  assert.deepEqual(result.edges.map(({ kind }) => kind), ['external-program', 'computed']);
});
test('a bare executable beginning file: is still a PATH program', t => {
  const { result } = fixture(t, code("spawnSync('file:tool', args, {});"));
  assert.deepEqual(result.problems, ['packages/a/index.mjs (runtime): external-program -> file:tool']);
});

const generated = (table, dir) => {
  mkdirSync(join(dir, 'packages/a/generated'), { recursive: true });
  writeFileSync(join(dir, 'packages/a/generated/out.mjs'), "import '../../b/index.mjs';");
  writeFileSync(join(dir, '.gitignore'), 'packages/a/generated/\n');
};
test('an import of an untracked file is reported: its code is never read', t => {
  const { result } = fixture(t, { 'packages/a/index.mjs': "import './generated/out.mjs';" }, generated);
  assert.deepEqual(result.problems, ['packages/a/index.mjs (runtime): untracked -> packages/a/generated/out.mjs [import]']);
});
test('an untracked import passes only by a reasoned exception', t => {
  const { result } = fixture(t, { 'packages/a/index.mjs': "import './generated/out.mjs';" }, (table, dir) => {
    generated(table, dir);
    table.exceptions = [{ file: 'packages/a/index.mjs', phase: 'runtime', kind: 'untracked', target: 'packages/a/generated/out.mjs', detail: 'import', reason: 'Build output of the generator.' }];
  });
  assert.deepEqual(result.problems, []);
});
test('a launch of an untracked script is reported; tracked files and folders are not', t => {
  const { result } = fixture(t, code("spawnSync('node', ['./generated/out.mjs']); spawnSync('node', ['./tool.mjs']); import('./lib/index.mjs');"), (table, dir) => {
    generated(table, dir);
    mkdirSync(join(dir, 'packages/a/lib'), { recursive: true });
    writeFileSync(join(dir, 'packages/a/tool.mjs'), '');
    writeFileSync(join(dir, 'packages/a/lib/index.mjs'), '');
    table.pieces.a.external.programs = { runtime: ['node'], test: [] };
  });
  assert.deepEqual(result.problems, ['packages/a/index.mjs (runtime): untracked -> packages/a/generated/out.mjs [launch]']);
});

test('a plain path with no cwd is read from the root unless the declaring folder holds it', t => {
  const files = code("spawnSync('node', ['packages/b/run.mjs']); spawnSync('node', ['near/run.mjs']); spawnSync('node', ['./packages/b/run.mjs']);");
  const { result } = fixture(t, { ...files, 'packages/b/run.mjs': '', 'packages/a/near/run.mjs': '' });
  assert.deepEqual(result.edges.filter(edge => edge.kind === 'launch' || edge.kind === 'untracked').map(edge => [edge.kind, edge.target]),
    [['launch', 'b'], ['untracked', 'packages/a/packages/b/run.mjs']]);
});

test('a relative import with a bundler query is an import of the file', t => {
  const { result } = fixture(t, { ...code("import kit from '../b/kit.glb?url'; import gone from './gone.wasm?url';"), 'packages/b/kit.glb': '' });
  assert.deepEqual(result.edges.map(edge => [edge.kind, edge.target]), [['import', 'b'], ['untracked', 'packages/a/gone.wasm']]);
});
