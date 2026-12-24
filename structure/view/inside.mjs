// What a part looks like inside, read from its code and git: its files, how they use each other and the other parts,
// what each declares and how long it is, the database tables each touches, and how often each changed. Nothing here
// is declared in the table, so it stays true however the code is arranged.
import { ownersOf, pieceFolders } from '../folders.mjs';

function merged(piece, touches) {
  const out = new Map();
  for (const { part, name, how } of touches) {
    const key = part + '\n' + name, seen = out.get(key) ?? out.set(key, { table: name, ...(part !== piece && { part }), how: [] }).get(key);
    for (const each of how) if (!seen.how.includes(each)) seen.how.push(each);
  }
  return [...out.values()];
}

const unique = list => [...new Set(list)].sort();

// How big each part's own code is, tests apart, and how many commits changed it.
export function sizes(table, inventory, history) {
  const out = Object.fromEntries(Object.keys(table.pieces).map(name => [name, { files: 0, lines: 0, testLines: 0, commits: new Set() }]));
  for (const { file, from, phase, lines } of inventory.sizes) {
    const size = out[from];
    if (phase === 'test') { size.testLines += lines; continue; }
    size.files++;
    size.lines += lines;
    for (const commit of history.get(file)?.commits ?? []) size.commits.add(commit);
  }
  return Object.fromEntries(Object.entries(out).map(([name, size]) => [name, { ...size, commits: size.commits.size }]));
}

const LARGEST = 5;

// `file` names one of the part's files for everything it declares; without it each file gives its largest five.
export function inside(table, inventory, name, { history = new Map(), file: only } = {}) {
  if (!table.pieces[name]) throw new Error(`no piece named ${name}`);
  const folders = pieceFolders(table);
  const own = inventory.inside(name), code = own.filter(item => item.phase === 'runtime');
  if (only && !code.some(item => item.file === only)) throw new Error(`${name} has no source file ${only}`);
  const uses = new Map(code.map(item => [item.file, unique(item.uses.filter(use => use.phase === 'runtime' && use.to !== item.file).map(use => use.to))]));
  const doors = new Map();
  for (const edge of inventory.edges) if (edge.kind === 'import' && edge.phase === 'runtime' && edge.target === name) (doors.get(edge.detail) ?? doors.set(edge.detail, []).get(edge.detail)).push(edge.from);
  const files = code.filter(item => !only || item.file === only).map(({ file, lines, declares, touches }) => {
    // A string belongs to the smallest declaration around it: a method before its class.
    const at = line => declares.filter(item => item.line <= line && line < item.line + item.lines).sort((a, b) => a.lines - b.lines)[0];
    const listed = declares.map(item => ({ ...item, tables: merged(name, touches.filter(({ line }) => at(line) === item).flatMap(({ found }) => found)) }))
      .map(({ tables, ...item }) => ({ ...item, ...(tables.length && { tables }) }));
    const edges = inventory.edges.filter(edge => edge.file === file && edge.phase === 'runtime');
    return {
      file, lines, commits: history.get(file)?.commits.size ?? 0, ...(history.get(file) && { last: history.get(file).last }),
      uses: uses.get(file), usedBy: [...uses].filter(([, list]) => list.includes(file)).map(([from]) => from).sort(),
      parts: unique(edges.filter(edge => edge.kind === 'import' || edge.kind === 'launch').map(edge => edge.target)), usedByParts: unique(doors.get(file) ?? []),
      libraries: unique(edges.filter(edge => edge.kind === 'external').map(edge => edge.target)), programs: unique(edges.filter(edge => edge.kind === 'external-program').map(edge => edge.target)),
      tables: merged(name, touches.flatMap(({ found }) => found)),
      declared: declares.length, declares: only ? listed : [...listed].sort((a, b) => b.lines - a.lines).slice(0, LARGEST),
    };
  }).sort((a, b) => b.lines - a.lines);
  return {
    name, folder: folders.get(name), size: sizes(table, inventory, history)[name], files,
    // Files here that no reader can see into.
    unread: inventory.outsideCoverage.filter(file => ownersOf(file, folders)[0] === name),
  };
}
