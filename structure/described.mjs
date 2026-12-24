// Whether what a part says it does may be out of date. No tool can judge a sentence, so this measures what can be: the
// part's functions and connections now, against those at the commit its sentence was written in. Git holds both.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { matches } from './globs.mjs';
import { scan } from './scan.mjs';
import { joinTable, PART, TABLE } from './table.mjs';

// The share of a part's functions that may come or go before its sentence is worth rereading, and the fewest.
const SHARE = 0.25, FEWEST = 5;
const { version } = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));

function git(root, ...args) {
  const done = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', maxBuffer: 1 << 28 });
  if (done.status !== 0) throw new Error(`git ${args[0]}: ${done.stderr || done.error?.message}`);
  return done.stdout;
}

// The table a commit holds, or undefined when it holds none that can be read.
function tableAt(root, commit) {
  try {
    const files = git(root, 'ls-tree', '-r', '-z', '--name-only', commit).split('\0');
    return joinTable(files, file => git(root, 'show', `${commit}:${file}`));
  } catch { return undefined; }
}

/**
 * For each part whose committed sentence is the one in `table`: the commit it was last held to the code in, as
 * { commit, at }. That is the one that wrote it, or a later one whose message says `Described: <part>`.
 */
export function writtenIn(root, table) {
  const found = {}, open = new Set(Object.keys(table.pieces).filter(name => table.pieces[name].does));
  const log = git(root, 'log', '--first-parent', '--format=%H %ct', '--', TABLE, `*/${PART}`).split('\n').filter(Boolean);
  for (const line of log) {
    if (!open.size) break;
    const [commit, seconds] = line.split(' '), then = tableAt(root, commit);
    for (const name of open) {
      if (then?.pieces?.[name]?.does === table.pieces[name].does) found[name] = { commit, at: Number(seconds) * 1000 };
      else open.delete(name);
    }
  }
  const again = git(root, 'log', '--grep=^Described: ', '--format=%H %ct %(trailers:key=Described,valueonly,separator=%x2C)').split('\n').filter(Boolean);
  for (const line of again) {
    const [commit, seconds, ...names] = line.split(' '), at = Number(seconds) * 1000;
    for (const name of names.join(' ').split(',').map(item => item.trim())) if (found[name]?.at < at) found[name] = { commit, at };
  }
  return found;
}

/** What a part is made of, as far as it is measured: the functions others can call, tests apart, and what it connects to. */
export function factsOf(table, inventory) {
  return Object.fromEntries(Object.entries(table.pieces).map(([name, row]) => {
    const edges = inventory.edges.filter(edge => edge.from === name && edge.phase === 'runtime' && ['import', 'launch', 'table'].includes(edge.kind) && Object.hasOwn(table.pieces, edge.target));
    return [name, {
      functions: [...new Set(inventory.pins.filter(pin => pin.from === name && !matches(pin.file, table.testPaths)).map(pin => pin.fn))].sort(),
      links: [...new Set([
        ...row.consumes.map(item => `takes ${item}`), ...row.produces.map(item => `gives ${item}`), ...edges.map(edge => `uses ${edge.target}`),
        ...(row.external.programs?.runtime ?? []).map(item => `runs ${item}`), ...Object.keys(inventory.databases[name] ?? {}).map(item => `keeps table ${item}`),
      ])].sort(),
    }];
  }));
}

/** The facts of every part at COMMIT, read from a clone of it that is removed again. */
export function factsAt(root, commit) {
  const dir = mkdtempSync(join(tmpdir(), 'crete-described-'));
  try {
    git(root, 'clone', '-q', '--shared', '--no-checkout', root, dir);
    git(dir, 'checkout', '-q', commit);
    const table = tableAt(root, commit), inventory = scan(dir, table);
    return inventory.files.length ? factsOf(table, inventory) : {};
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

const without = (list, other) => list.filter(item => !other.includes(item));

/**
 * The sentences to reread: every part whose connections changed, or a quarter of whose functions came or went, since
 * its sentence was last held to the code. A commit's facts never change, so they are kept in the repository's git
 * directory and each is read once.
 * @returns {{ part: string, does: string, commit: string, at: number, added: string[], gone: string[], links: string[] }[]}
 */
export function outdated(root, table, inventory) {
  const written = writtenIn(root, table), now = factsOf(table, inventory);
  const store = join(resolve(root, git(root, 'rev-parse', '--git-common-dir').trim()), 'crete', 'described.json');
  const kept = existsSync(store) ? JSON.parse(readFileSync(store, 'utf8')) : {}, commits = {};
  for (const { commit } of Object.values(written)) commits[commit] ??= (kept.version === version && kept.commits[commit]) || factsAt(root, commit);
  mkdirSync(dirname(store), { recursive: true });
  writeFileSync(`${store}.${process.pid}`, JSON.stringify({ version, commits }));
  renameSync(`${store}.${process.pid}`, store);
  return Object.entries(written).flatMap(([part, { commit, at }]) => {
    const then = commits[commit][part];
    if (!then) return [];
    const added = without(now[part].functions, then.functions), gone = without(then.functions, now[part].functions);
    const links = [...without(now[part].links, then.links).map(link => `now ${link}`), ...without(then.links, now[part].links).map(link => `no longer ${link}`)];
    const moved = added.length + gone.length;
    return links.length || moved >= Math.max(FEWEST, then.functions.length * SHARE) ? [{ part, does: table.pieces[part].does, commit, at, added, gone, links }] : [];
  });
}
