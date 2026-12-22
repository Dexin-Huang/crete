import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const cli = fileURLToPath(new URL('../cli.mjs', import.meta.url));

test('selftest covers each rule independently and preserves the caller table and removes only its own temporary directories', t => {
  const dir = mkdtempSync(join(tmpdir(), 'selftest-caller-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'structure.json'), 'Do not read or rewrite this table.');
  writeFileSync(join(dir, 'caller-owned'), 'keep');
  const result = spawnSync(process.execPath, [cli, 'selftest', '--json'], { cwd: dir, encoding: 'utf8', env: { ...process.env, TMPDIR: dir, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
  assert.equal(result.status, 0, result.stderr + result.stdout);
  const report = JSON.parse(result.stdout);
  for (const rule of ['parse failures', 'launch grammar', 'module bindings', 'program permissions', 'interpreters', 'launch declarations', 'declared dynamism', 'schema', 'version', 'ownership', 'tracked scope', 'symlinks', 'missing rows', 'dependencies', 'phases', 'closed flows', 'runtime liveness', 'guard validation', 'guard liveness', 'exceptions', 'reader coverage', 'diagram drift']) {
    assert.ok(report.cases.some(item => item.rule === rule), `missing ${rule}`);
  }
  assert.ok(report.cases.length >= 20);
  assert.ok(report.cases.every(item => item.passed), JSON.stringify(report));
  assert.equal(report.failed, 0);
  assert.deepEqual(readdirSync(dir).filter(name => name.startsWith('structure-selftest-')), []);
  assert.equal(readFileSync(join(dir, 'caller-owned'), 'utf8'), 'keep');
  assert.equal(readFileSync(join(dir, 'structure.json'), 'utf8'), 'Do not read or rewrite this table.');
});

test('selftest does not accept an unrelated failure as evidence of the intended rule', async () => {
  const { diagnose } = await import('../selftest.mjs');
  assert.equal(diagnose(['a: wrong failure'], [/import -> b/]), false);
  assert.equal(diagnose(['import -> b', 'a: wrong failure'], [/import -> b/]), false);
  assert.equal(diagnose([], [/import -> b/]), false);
  assert.equal(diagnose(['import -> b'], [/import -> b/]), true);
});
