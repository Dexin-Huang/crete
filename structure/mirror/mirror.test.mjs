import assert from 'node:assert/strict';
import { test } from 'node:test';
import { copyFileSync, mkdirSync, rmSync, symlinkSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { executeNode, judge, minimize, workspace } from './core.mjs';
import { generateNode, catalogue } from './catalogue-node.mjs';
const fixture = (body, extension = 'mjs', extra = {}) => ({ entry: `main.${extension}`, files: {
  [`main.${extension}`]: body + `\n__mirrorDone('main.${extension}');`, ...extra,
} });
const leaf = "exports.value = 1;\n__mirrorDone('leaf.cjs');";
test('mirror seed and index reproduce the complete module set', () => {
  assert.deepEqual(generateNode(42, 120), generateNode(42, 120));
  assert.notDeepEqual(generateNode(42, 120), generateNode(43, 120));
  assert.ok(catalogue.length > 100);
});
test('oracle records ESM resolution, CJS resolution, globals, and actual launches', () => {
  for (const [body, extension] of [["import './leaf.cjs';", 'mjs'], ["require('./leaf.cjs');", 'cjs'], ["type require = number; require('./leaf.cjs');", 'cts'], ["type require = number; require('./leaf.cjs');", 'ts']]) {
    const result = executeNode(fixture(body, extension, { 'leaf.cjs': leaf }));
    assert.notEqual(result.verdict, 'discarded', result.reason);
    assert.ok(result.actual.some(e => e.key === 'dependency:leaf.cjs'));
    if (extension !== 'mjs') assert.ok(result.events.some(e => e.global === 'require'));
  }
  const result = executeNode(fixture("process.getBuiltinModule('node:child_process').spawnSync('/usr/bin/true');"));
  assert.notEqual(result.verdict, 'discarded', result.reason);
  assert.ok(result.actual.some(e => e.key === 'dependency:node:child_process'));
  assert.ok(result.actual.some(e => e.key === 'launch:true'));
  assert.ok(result.events.some(e => e.global === 'process'));
});
test('reduction terminates with an empty required source file', () => {
  const script = `import {minimize} from ${JSON.stringify(new URL('./core.mjs', import.meta.url).href)}; const result = await minimize({entry:'main.rs',files:{'main.rs':''}},()=>({verdict:'false-finding',extra:['main.rs\\tdep']}),{kind:'extra',key:'main.rs\\tdep'}); console.log(JSON.stringify(result.sample.files));`;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], { timeout: 3000, encoding: 'utf8' });
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { 'main.rs': '' });
});

test('engine binding lookup distinguishes local names and erased types', () => {
  const local = executeNode(fixture('function f(process, require, module, global) { return [process, require, module, global]; } f(1,2,3,4);'));
  assert.equal(local.verdict, 'agree');
  assert.deepEqual(local.events.filter(e => e.global), []);
  const typed = executeNode(fixture("type process = string; process.getBuiltinModule('node:fs');", 'mts'));
  assert.notEqual(typed.verdict, 'discarded', typed.reason);
  assert.ok(typed.events.some(e => e.global === 'process'));
});
test('oracle failure and incomplete execution are discarded', () => {
  assert.notEqual(executeNode(fixture("require('node:assert/strict').equal(process.cwd(), __dirname);", 'cjs')).verdict, 'discarded');
  assert.equal(executeNode(fixture('function unused() { return 1; }')).verdict, 'discarded');
  assert.equal(executeNode(fixture('throw new Error("incomplete");')).verdict, 'discarded');
  assert.equal(executeNode(fixture('void 1;', 'mjs', { 'unused.mjs': "__mirrorDone('unused.mjs');" })).verdict, 'discarded');
});
test('unresolved in another folder cannot conceal a missing edge; extra edges count', () => {
  assert.equal(judge([{ file: 'a/main.mjs', key: 'dependency:b' }], [{ file: 'c/main.mjs', kind: 'computed' }]).verdict, 'silent-miss');
  assert.equal(judge([{ file: 'a/main.mjs', key: 'dependency:b' }], [{ file: 'a/main.mjs', kind: 'computed' }]).verdict, 'agree');
  assert.equal(judge([], [{ file: 'a/main.mjs', key: 'dependency:b' }]).verdict, 'false-finding');
});
test('planted relative-import omission fails the real oracle and survives reduction', async () => {
  const root = workspace({});
  try {
    mkdirSync(join(root, 'readers'));
    for (const file of ['readers/node.mjs', 'readers/node-pins.mjs', 'readers/says.mjs', 'readers/node-platform.json', 'globs.mjs']) copyFileSync(new URL('../' + file, import.meta.url), join(root, file));
    symlinkSync(fileURLToPath(new URL('../../node_modules', import.meta.url)), join(root, 'node_modules'), 'dir');
    const patch = spawnSync('git', ['apply', '--recount', fileURLToPath(new URL('./planted-node.patch', import.meta.url))], { cwd: root, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
    assert.equal(patch.status, 0, patch.stderr);
    const { createNodeReader } = await import(pathToFileURL(join(root, 'readers/node.mjs')).href);
    const sample = fixture("void 123;\nimport './leaf.cjs';", 'mjs', { 'leaf.cjs': leaf });
    assert.equal(executeNode(sample).verdict, 'agree');
    const evaluate = value => executeNode(value, createNodeReader);
    assert.equal(evaluate(sample).verdict, 'silent-miss');
    const reduced = await minimize(sample, evaluate, { kind: 'silent', key: 'main.mjs\tdependency:leaf.cjs' });
    assert.equal(reduced.result.verdict, 'silent-miss');
    assert.ok(!reduced.sample.files['main.mjs'].includes('123'));
    assert.ok(reduced.attempts > 0);
    const composed = { entry: 'entry.mjs', files: {
      'entry.mjs': "import './unrelated/main.mjs';\nimport './relevant/main.mjs';\n__mirrorDone('entry.mjs');",
      'unrelated/main.mjs': "__mirrorDone('unrelated/main.mjs');",
      'relevant/main.mjs': "import './leaf.cjs';\n__mirrorDone('relevant/main.mjs');",
      'relevant/leaf.cjs': "exports.value = 1;\n__mirrorDone('relevant/leaf.cjs');",
    } };
    const isolated = await minimize(composed, evaluate, { kind: 'silent', key: 'relevant/main.mjs\tdependency:relevant/leaf.cjs' });
    assert.equal(isolated.result.verdict, 'silent-miss');
    assert.ok(!Object.keys(isolated.sample.files).some(file => file.startsWith('unrelated/')));

    const cli = spawnSync(process.execPath, [fileURLToPath(new URL('./run.mjs', import.meta.url)), '--reader', 'node', '--seed', '0', '--cases', '2', '--reader-path', join(root, 'readers/node.mjs'), '--output', join(root, 'proof'), '--max-load', 'Infinity'], { encoding: 'utf8', timeout: 600000, env: { PATH: process.env.PATH, TMPDIR: root } });
    assert.equal(cli.status, 1, cli.stdout + cli.stderr);
    const report = JSON.parse(readFileSync(join(root, 'proof/node-0-2.json'), 'utf8'));
    assert.ok(report.counts['silent-miss'] > 0);
    assert.ok(report.fixtures > 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
