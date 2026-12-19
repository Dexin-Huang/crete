import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { fixture } from './fixtures.mjs';

const cli = fileURLToPath(new URL('../cli.mjs', import.meta.url));

for (const [name, use, dependency] of [
  ['forbidden use and path dependency', true, true],
  ['forbidden use without a dependency declaration', true, false],
  ['forbidden unused path dependency', false, true],
  ['clean crate with a tracked module', false, false],
]) test(`registered Rust reader checks policy: ${name}`, t => {
  const files = {
    'packages/a/Cargo.toml': `[package]\nname = "a"\nedition = "2021"\n[workspace]\nmembers = ["../b"]\n` +
      (dependency ? '[dependencies]\nb = { path = "../b" }\n' : ''),
    'packages/a/src/lib.rs': 'mod child;\n' + (use ? 'use b::Secret;\n' : ''),
    'packages/a/src/child.rs': 'pub fn run() {}\n',
    'packages/b/Cargo.toml': '[package]\nname = "b"\nedition = "2021"\n',
    'packages/b/src/lib.rs': 'pub struct Secret;\n',
  };
  const { dir, table } = fixture(t, files, (table, dir) => {
    for (const [id, piece] of Object.entries(table.pieces)) {
      piece.readers = ['rust'];
      rmSync(join(dir, `packages/${id}/index.mjs`));
    }
  });
  writeFileSync(join(dir, 'structure.json'), JSON.stringify(table));
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], { cwd: dir, encoding: 'utf8' });
  const expected = [];
  if (dependency) expected.push('packages/a/Cargo.toml (runtime): import -> b [packages/b/src/lib.rs]');
  if (use) expected.push('packages/a/src/lib.rs (runtime): import -> b [packages/b/src/lib.rs]');
  const check = run('check');
  assert.equal(check.status, expected.length ? 1 : 0, check.stderr + check.stdout);
  for (const problem of expected) assert.ok((check.stderr + check.stdout).includes(problem), problem);
  const inventory = run('scan', '--json');
  assert.equal(inventory.status, check.status, inventory.stderr);
  const result = JSON.parse(inventory.stdout);
  assert.deepEqual(result.problems, expected);
  assert.deepEqual(result.files, Object.keys(files).sort());
  assert.deepEqual(result.outsideCoverage, ['contracts/flow.md']);
});
