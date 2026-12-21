import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ownersOf, pieceFolders } from '../folders.mjs';

const run = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
const shellWord = value => "'" + value.replaceAll("'", "'\\''") + "'";
const lines = text => text.split('\n').filter(Boolean);
const OPEN = new Set(['received', 'checking', 'passed', 'landing']);

// Where packages/workspace/workspace.mjs keeps a repository's workspace clones and the gate's ledger for them.
export const workspacesOf = root => join(process.env.CRETE_WORKSPACES ?? join(process.env.CRETE_HOME ?? join(homedir(), '.crete-next'), 'workspaces'), basename(root));

function clones(dir) {
  if (!existsSync(dir)) return [];
  if (existsSync(join(dir, '.git'))) return [dir];
  return readdirSync(dir, { withFileTypes: true }).filter(entry => entry.isDirectory() && entry.name !== '.gate').flatMap(entry => clones(join(dir, entry.name)));
}

// The gate's latest proposal for each candidate commit, read from its ledger without owning it.
function proposals(ledger) {
  if (!existsSync(ledger)) return new Map();
  const db = new DatabaseSync(ledger, { readOnly: true });
  try {
    const rows = db.prepare('SELECT message, state, reason FROM proposals ORDER BY seq').all();
    return new Map(rows.map(row => [JSON.parse(row.message).candidate, { state: row.state, ...(row.reason && { reason: row.reason }) }]));
  } catch {
    return new Map();
  } finally {
    db.close();
  }
}

// Work under way on the repository at ROOT, as measured, never as claimed: every workspace clone with the files it
// changed against main (committed or not), when one of them last changed, and what the gate last did with its tip.
export function work(root) {
  const home = workspacesOf(root);
  const gate = proposals(join(home, '.gate', 'gate.sqlite'));
  return clones(home).flatMap(dir => {
    try {
      const base = run(dir, 'merge-base', 'HEAD', 'origin/main'), tip = run(dir, 'rev-parse', 'HEAD');
      const files = [...new Set([...lines(run(dir, 'diff', '--name-only', base)), ...lines(run(dir, 'ls-files', '--others', '--exclude-standard'))])]
        .filter(file => file !== 'node_modules' && !file.startsWith('node_modules/')).sort();
      const times = [Number(run(dir, 'log', '-1', '--format=%ct', tip)) * 1000, ...files.map(file => { try { return statSync(join(dir, file)).mtimeMs; } catch { return 0; } })];
      const name = run(dir, 'branch', '--show-current') || tip.slice(0, 7);
      const decided = tip !== base && gate.get(tip);
      return [{ name, files, at: Math.max(...times), ...(decided && { gate: { ...decided, ...(decided.reason && { reason: decided.reason.replace("<branch>", shellWord(name)) }), waiting: OPEN.has(decided.state) } }) }];
    } catch {
      return [];
    }
  });
}

// For each piece, the work touching a file it owns: { name, files, at, gate } with only that piece's files.
export function workByPiece(table, items) {
  const folders = pieceFolders(table), out = {};
  for (const item of items) {
    for (const file of item.files) {
      for (const owner of ownersOf(file, folders)) {
        const list = out[owner] ??= [];
        let mine = list.find(entry => entry.name === item.name);
        if (!mine) list.push(mine = { ...item, files: [] });
        mine.files.push(file);
      }
    }
  }
  return out;
}
