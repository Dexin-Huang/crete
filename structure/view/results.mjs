import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { isStale } from './state.mjs';
import { checkOf } from '../schema.mjs';

export const git = (root, ...args) => execFileSync('git', ['-C', root, '-c', 'core.quotePath=false', ...args], { encoding: 'utf8', maxBuffer: Infinity, stdio: ['ignore', 'pipe', 'ignore'] }).trim();

// Every commit that changed each file, under the file's present name, and when the last one was made.
export function historyOf(root) {
  const files = new Map();
  for (const entry of git(root, 'log', '--no-renames', '--format=%x00%h %cI', '--name-only', 'HEAD').split('\0').slice(1)) {
    const [head, ...names] = entry.split('\n').filter(Boolean), [commit, at] = head.split(' ');
    for (const name of names) (files.get(name) ?? files.set(name, { commits: new Set(), last: at }).get(name)).commits.add(commit);
  }
  return files;
}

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
