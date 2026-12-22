import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { isStale } from './state.mjs';
import { checkOf } from '../schema.mjs';

export const git = (root, ...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();

// Where the view keeps every check's last result: the repository's git directory, never the tracked tree.
export const storeOf = root => join(resolve(root, git(root, 'rev-parse', '--git-common-dir')), 'crete', 'checks.json');

export function changedSince(root, commit) {
  try { return git(root, 'diff', '--name-only', commit, 'HEAD').split('\n').filter(Boolean); } catch { return; }
}

// The stored results and which of them no longer speak for the code; a result whose commit is gone counts as stale.
export function measured(root, table) {
  const store = storeOf(root);
  const results = existsSync(store) ? JSON.parse(readFileSync(store, 'utf8')) : {};
  for (const name of Object.keys(results)) if (!table.pieces[name] || !checkOf(table.pieces[name])) delete results[name];
  const stale = new Set(Object.keys(results).filter(name => {
    const changed = changedSince(root, results[name].head);
    return !changed || isStale(table, name, results[name], changed);
  }));
  return { results, stale };
}
