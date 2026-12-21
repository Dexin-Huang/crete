import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixture } from './fixtures.mjs';
import { draft, diff } from '../draft.mjs';
import { scan } from '../scan.mjs';

// A Rust workspace (engine uses rules) next to a TypeScript package (app uses lib, runs git).
const repo = {
  'Cargo.toml': '[workspace]\nmembers = ["crates/rules", "crates/engine"]\n',
  'crates/rules/Cargo.toml': '[package]\nname = "rules"\nversion = "0.1.0"\n',
  'crates/rules/src/lib.rs': 'pub fn legal() -> bool { true }\n',
  'crates/engine/Cargo.toml': '[package]\nname = "engine"\nversion = "0.1.0"\n\n[dependencies]\nrules = { path = "../rules" }\n',
  'crates/engine/src/lib.rs': 'pub fn step() -> bool { rules::legal() }\n',
  'web/lib/package.json': '{ "name": "@demo/lib" }\n',
  'web/lib/index.mjs': 'export const x = 1;\n',
  'web/app/package.json': '{ "name": "@demo/app", "dependencies": { "@demo/lib": "*" } }\n',
  'web/app/index.mjs': "import { x } from '@demo/lib';\nimport { spawnSync } from 'node:child_process';\nspawnSync('git', ['status']);\nexport default x;\n",
};

test('draft: one station per package, every link the code makes becomes a permission', t => {
  const { dir } = fixture(t, repo);
  const table = draft(dir);
  assert.deepEqual(Object.fromEntries(Object.entries(table.pieces).map(([name, row]) => [name, row.paths[0]])), {
    [Object.keys(table.pieces).find(name => table.pieces[name].paths[0] === '**')]: '**',
    engine: 'crates/engine/**', rules: 'crates/rules/**', app: 'web/app/**', lib: 'web/lib/**',
  });
  assert.deepEqual(table.pieces.engine.imports.runtime, ['rules']);
  assert.deepEqual(table.pieces.app.imports.runtime, ['lib']);
  assert.deepEqual(table.pieces.app.external.programs.runtime, ['git']);
  assert.deepEqual(table.pieces.app.node.names, ['@demo/app']);
  assert.deepEqual(table.pieces.rules.imports.runtime, []);
});

test('draft: the drafted table holds the code to itself; only the data is left for the owner', t => {
  const { dir } = fixture(t, repo);
  const table = draft(dir);
  const problems = scan(dir, table).problems;
  assert.ok(problems.length > 0);
  assert.ok(problems.every(line => line.startsWith('dead station ')), problems.join('\n'));
  assert.deepEqual(diff(dir, table), []);
});

test('a guarded draft root still needs its own input-to-deliverable path', t => {
  const { dir } = fixture(t, { ...repo, 'checks/layout/run.sh': 'true\n' });
  const table = draft(dir);
  const root = Object.keys(table.pieces).find(name => table.pieces[name].paths[0] === '**');
  table.contractRoots = ['Cargo.toml'];
  table.artifacts = { request: { contract: 'Cargo.toml', meaning: 'input' }, answer: { contract: 'Cargo.toml', meaning: 'output' } };
  table.inputs = ['request'];
  table.deliverables = ['answer'];
  for (const [name, row] of Object.entries(table.pieces)) if (name !== root) {
    row.consumes = ['request'];
    row.produces = ['answer'];
  }
  table.pieces.layout = { ...structuredClone(table.pieces[root]), paths: ['checks/**'], kind: 'check', guards: Object.keys(table.pieces), command: 'true', readers: [] };
  assert.deepEqual(scan(dir, table).problems, [`dead station ${root}: no path from an input`]);
  table.pieces[root].consumes = ['request'];
  table.pieces[root].produces = ['answer'];
  assert.deepEqual(scan(dir, table).problems, []);
  assert.deepEqual(table.exceptions, []);
});

test('draft --diff: a refused link, an unused permission and a package without a station', t => {
  const { dir } = fixture(t, repo);
  const table = draft(dir);
  table.pieces.engine.imports.runtime = [];
  table.pieces.lib.imports.runtime = ['rules'];
  delete table.pieces.app;
  delete table.pieces.lib.node;
  const lines = diff(dir, table);
  assert.ok(lines.some(line => line.startsWith('crates/engine/') && line.includes('(runtime): import -> rules')), lines.join('\n'));
  assert.ok(lines.includes('lib: table allows using rules (runtime), the checker sees no code doing it'), lines.join('\n'));
  assert.ok(lines.includes('web/app: package app has no station of its own'), lines.join('\n'));
});
