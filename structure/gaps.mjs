// What does not fit: every file in the project, placed on the map, and the ones that break it, belong to nothing or
// cannot be read. A clean `check` speaks only for what was read; this names the rest.
import { matches } from './globs.mjs';
import { isCheck, checkOf } from './schema.mjs';
import { ownersOf, pieceFolders } from './folders.mjs';

// Every kind, in the order to clean them up.
export const KINDS = {
  broken: { means: 'the code breaks the table', close: 'change the code; or, when the design itself changed, ask the owner to change the table' },
  excused: { means: 'the code breaks the table and an exception lets it', close: 'do what its reason says, then delete the exception' },
  unused: { means: 'the table lets a part use, start or touch something, and the checker sees no code doing it', close: 'delete the permission from its row, unless code the checker cannot follow needs it' },
  stray: { means: 'a file git neither tracks nor ignores', close: 'delete it, commit it where it belongs, or ignore it' },
  loose: { means: 'nothing that belongs uses this file, names it or reads its folder: probably left over', close: 'delete it, or name it where it is used' },
  unread: { means: 'code in a language no reader reads: what it does and touches is unknown', close: 'for Python, add `python` to its part\'s readers; otherwise move it to Rust, TypeScript, JavaScript or Python, or out of the repository' },
  computed: { means: 'code that chooses while running what it loads or starts', close: 'name what it loads or starts in the code' },
  unnamed: { means: 'two parts use each other\'s code and no data between them is named', close: 'name the data that passes as an artifact, or remove the link' },
  unwatched: { means: 'no check covers this part', close: 'add tests, and a check that runs them' },
};

/** Every permission no code the checker reads uses any more: the part that has it, and what it allows. */
export function unusedPermissions(table, edges) {
  const found = [], add = (part, where) => found.push({ part, where });
  const used = new Set(edges.flatMap(({ from, kind, phase, target }) => [`${from} ${kind} ${phase} ${target}`, `${from} ${kind} ${target}`]));
  const target = item => typeof item === 'string' ? item : item.piece;
  for (const [name, row] of Object.entries(table.pieces)) {
    for (const phase of ['runtime', 'test']) for (const item of row.imports[phase]) {
      if (item !== '*' && !used.has(`${name} import ${phase} ${target(item)}`)) add(name, `table allows using ${target(item)} (${phase}), the checker sees no code doing it`);
    }
    for (const item of row.launches) if (item !== '*' && !used.has(`${name} launch ${target(item)}`)) add(name, `table allows starting ${target(item)}, the checker sees no code doing it`);
    for (const item of row.tables ?? []) {
      if (!edges.some(edge => edge.kind === 'table' && edge.from === name && matches(`${edge.target}.${edge.detail}`, [item]))) add(name, `table allows touching ${item}, the checker sees no SQL doing it`);
    }
  }
  return found;
}

// Built by place, by tools that read no path: what uses it cannot be seen.
const BUILT = /\.(c|h|cc|cpp|cxx|hh|hpp|hxx|m|mm|cs|go|java|kt|kts|swift|usf|ush)$/i;
const CODE = /\.(py|pyi|ipynb|sh|bash|zsh|fish|ps1|bat|c|h|cc|cpp|cxx|hh|hpp|hxx|m|mm|cs|go|java|kt|kts|swift|rb|php|lua|scala|dart|ex|exs|erl|hs|ml|zig|nim|jl|pl|r|vue|svelte|astro|glsl|hlsl|wgsl|metal|usf|ush)$/i;

/**
 * Everything that does not fit, from the table, one scan, and the `stray` files beside them. The same files always give
 * the same list.
 * @returns {{ kind: string, part?: string, where: string, why?: string }[]}
 */
export function gapsOf(table, inventory, stray = []) {
  const found = [], folders = pieceFolders(table), owner = file => ownersOf(file, folders)[0];
  const add = (kind, part, where, why) => found.push({ kind, ...(part !== undefined && { part }), where, ...(why && { why }) });
  // A table that names no data yet, as a drafted one, cannot say which parts it reaches.
  const named = Object.keys(table.artifacts).length > 0;
  for (const problem of inventory.problems) if (named || !problem.startsWith('dead station ')) add('broken', problem.match(/^dead station (\S+):/)?.[1] ?? owner(problem.match(/^(\S+?)(?: \(\w+\))?: /)?.[1] ?? ''), problem);
  for (const { kind, piece, file, phase, target, detail, reason } of table.exceptions) {
    if (kind === 'dead-station') add('excused', piece, `${piece} is on no path from an input to a deliverable`, reason);
    else add('excused', owner(file), `${file} (${phase}): ${kind} -> ${target}${detail ? ` [${detail}]` : ''}`, reason);
  }
  for (const { part, where } of unusedPermissions(table, inventory.edges)) add('unused', part, where);
  for (const file of stray) add('stray', owner(file), file);
  const loose = new Set(inventory.loose().filter(file => !BUILT.test(file)));
  for (const file of loose) add('loose', owner(file), file);
  for (const file of inventory.outsideCoverage) if (CODE.test(file) && !loose.has(file)) add('unread', owner(file), file);
  const parts = new Set(Object.entries(table.pieces).filter(([, row]) => !isCheck(row) && !row.testOnly).map(([name]) => name));
  const passes = (a, b) => table.pieces[a].produces.some(name => table.pieces[b].consumes.includes(name));
  const unnamed = new Map();
  // Tests are no road of the map, whatever they load.
  for (const { file, from, phase, kind, target, detail, status, reason } of inventory.edges) if (phase === 'runtime') {
    if (kind === 'computed' && status) add('computed', from, [file, target, detail].filter(Boolean).join(': ').replace(/\s+/g, ' ').slice(0, 200), reason);
    if (['import', 'launch', 'table'].includes(kind) && parts.has(from) && parts.has(target) && !passes(from, target) && !passes(target, from)) unnamed.set([from, target].sort().join(' - '), target);
  }
  for (const [where, part] of unnamed) add('unnamed', part, where);
  for (const name of parts) if (!checkOf(table.pieces[name]) && !Object.values(table.pieces).some(row => isCheck(row) && row.guards.includes(name))) add('unwatched', name, name);
  const order = Object.keys(KINDS);
  return found.sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind) || (a.part ?? '').localeCompare(b.part ?? '') || a.where.localeCompare(b.where));
}

/**
 * The gaps to read: how many of each kind, with what it means and how to close it, and how many each part has. Naming a
 * part or a kind lists its gaps one by one.
 */
export function gapReport(gaps, { piece, kind } = {}) {
  const count = (list, key) => Object.fromEntries([...Map.groupBy(list, gap => gap[key] ?? '')].map(([name, of]) => [name, of.length]));
  const asked = gaps.filter(gap => (piece === undefined || gap.part === piece) && (kind === undefined || gap.kind === kind));
  return {
    kinds: Object.entries(count(asked, 'kind')).map(([name, count]) => ({ kind: name, count, ...KINDS[name] })),
    ...(piece === undefined && kind === undefined
      ? { parts: Object.fromEntries([...Map.groupBy(asked, gap => gap.part ?? '')].sort((a, b) => b[1].length - a[1].length).map(([part, of]) => [part, count(of, 'kind')])) }
      : { gaps: asked }),
  };
}

/**
 * The new gaps of every kind AFTER has more of than BEFORE: one that only moved is none. `check` refuses what is broken,
 * and a permission left unused is none: taking it away changes the table, and removing code must not need the owner.
 */
export function newGaps(before, after) {
  const count = (gaps, kind) => gaps.filter(gap => gap.kind === kind).length, had = new Set(before.map(({ kind, where }) => `${kind}\n${where}`));
  return after.filter(({ kind, where }) => kind !== 'broken' && kind !== 'unused' && count(after, kind) > count(before, kind) && !had.has(`${kind}\n${where}`));
}
