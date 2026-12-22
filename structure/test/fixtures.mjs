import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { scan } from '../scan.mjs';

// Every git a test runs, here or in a child, ignores the developer's global and system configuration.
Object.assign(process.env, { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' });

export function fixture(t, files = {}, change = () => {}, readers) {
  const dir = mkdtempSync(join(tmpdir(), 'structure-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const piece = name => ({ readers: ['node'], kind: 'runtime', consumes: [name === 'a' ? 'input' : 'middle'], produces: [name === 'a' ? 'middle' : 'output'], paths: [`packages/${name}/**`], imports: { runtime: [], test: [] }, launches: [], external: { runtime: [], test: [], programs: { runtime: ['node'], test: ['node'] } } });
  const table = { version: 1, pieceRoots: ['packages/*'], testPaths: ['**/test/**', '**/fixtures/**', '**/*.test.*', '**/journey.*'], contractRoots: ['contracts/flow.md', 'contracts/**'], artifacts: Object.fromEntries(['input', 'middle', 'output'].map(name => [name, { meaning: name, contract: 'contracts/flow.md' }])), inputs: ['input'], deliverables: ['output'], pieces: { a: piece('a'), b: piece('b') }, exceptions: [] };
  for (const [file, text] of Object.entries({ 'contracts/flow.md': 'Fixture contract.\n', 'packages/a/index.mjs': '', 'packages/b/index.mjs': '', ...files })) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), text);
  }
  change(table, dir);
  for (const args of [['init', '-q'], ['add', '--', '.']]) assert.equal(spawnSync('git', ['-C', dir, ...args]).status, 0);
  return { result: scan(dir, table, readers), table, dir };
}
