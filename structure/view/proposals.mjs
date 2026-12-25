import { apply, validateProposal } from '../proposal.mjs';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { matches } from '../globs.mjs';
import { scan } from '../scan.mjs';
import { checkOf, isCheck, validateTable } from '../schema.mjs';
import { page } from './state.mjs';
import { pieceFolders } from '../folders.mjs';
import { changedShapes, shapeFindings } from '../shapes.mjs';

// A proposal is a plan written beside the table, in `proposals/<name>.json`: `why` (the hypothesis), `checks` (the
// checks, by piece, that must pass for it to have worked) and `table`, a JSON merge patch (RFC 7386) of structure.json in
// its own schema: objects merge, arrays replace, null deletes. It is measured against the code exactly as the table
// is: the patched table is validated and scanned, and each item is built or not by what the code holds, never by
// what anyone says.
export const FOLDER = 'proposals';
const target = item => typeof item === 'string' ? item : item.piece;
const pair = (from, to) => from + '\n' + to;
const names = text => new Set(text.match(/[\w.@/-]+/g) ?? []);

export function readProposals(root) {
  const dir = join(root, FOLDER);
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter(file => file.endsWith('.json')).sort().map(file => {
    const name = file.slice(0, -5);
    try { return { name, proposal: JSON.parse(readFileSync(join(dir, file), 'utf8')) }; } catch (error) { return { name, error: `not JSON: ${error.message}` }; }
  });
}

// Piece-to-piece links the table declares: data one produces and another consumes, and declared use or starts.
function links(table) {
  const rows = Object.entries(table.pieces).filter(([, row]) => !isCheck(row));
  const out = new Set();
  for (const [from, a] of rows) {
    for (const [to, b] of rows) if (from !== to && a.produces.some(name => b.consumes.includes(name))) out.add(pair(from, to));
    for (const item of [...a.imports.runtime, ...a.launches]) out.add(pair(from, target(item)));
  }
  return out;
}

const problemsOf = (proposal, extra) => ({ status: 'invalid', ...(proposal?.why && { why: proposal.why }), items: [], checks: [], problems: extra });

// What of a proposal the code holds. Items: each new piece (built once a tracked file is its), each removal (done once
// none is), each new link between pieces (built once code in one uses the other), each planned shape. `problems` are the checker's
// findings against the patched table that it does not have against the table, apart from a new piece owning no files
// yet: where the code went another way. Status: invalid, not started, building, contradicted,
// built, failed or worked (every named check passed on the current code).
export function measure(root, table, proposal, { results = {}, stale = new Set(), before = scan(root, table) } = {}) {
  const shape = validateProposal(proposal);
  if (shape.length) return problemsOf(typeof proposal === 'object' ? proposal : undefined, shape);
  const merged = apply(table, proposal);
  const invalid = validateTable(merged);
  if (invalid.length) return problemsOf(proposal, invalid);
  const after = scan(root, merged);
  const tracked = [...new Set([...before.files, ...after.files])];
  const owned = row => tracked.filter(file => matches(file, row.paths)).length;
  const added = Object.keys(merged.pieces).filter(name => !table.pieces[name]);
  const removed = Object.keys(table.pieces).filter(name => !merged.pieces[name]);
  const items = [
    ...added.map(name => ({ kind: 'piece', name, files: owned(merged.pieces[name]), built: owned(merged.pieces[name]) > 0 })),
    ...removed.map(name => ({ kind: 'removal', name, files: owned(table.pieces[name]), built: owned(table.pieces[name]) === 0 })),
  ];
  const code = new Set(after.edges.filter(edge => edge.phase === 'runtime' && (edge.kind === 'import' || edge.kind === 'launch')).flatMap(edge => [pair(edge.from, edge.target), pair(edge.target, edge.from)]));
  // One item per pair of pieces the patched table newly links, whichever way the data or the use runs.
  const either = link => [link, link.split('\n').reverse().join('\n')];
  const old = new Set([...links(table)].flatMap(either)), seen = new Set();
  for (const link of links(merged)) if (!old.has(link) && !seen.has(link)) {
    either(link).forEach(each => seen.add(each));
    const [from, to] = link.split('\n');
    items.push({ kind: 'link', from, to, built: code.has(link) });
  }
  // A planned type or database table is built once the code has exactly the planned fields.
  const differing = shapeFindings(merged, after);
  const plannedShapes = new Set(changedShapes(table, merged));
  for (const name of plannedShapes) items.push({ kind: 'shape', name, built: !differing.some(finding => finding.name === name) });
  const awaited = new Set(differing.filter(finding => plannedShapes.has(finding.name)).map(finding => finding.message));
  // A piece not built yet is expected to own no files; every other new finding is the code going another way.
  const unbuilt = new Set(items.filter(item => item.kind === 'piece' && !item.built).map(item => item.name));
  const known = new Set(before.problems);
  const problems = after.problems.filter(problem => !known.has(problem) && !awaited.has(problem) && ![...names(problem)].some(name => unbuilt.has(name)));
  const checks = (proposal.checks ?? []).map(name => {
    const result = results[name];
    if (!merged.pieces[name] || !checkOf(merged.pieces[name])) return { name, result: 'no such check' };
    return { name, result: result && !stale.has(name) ? result.result : 'not measured', ...(result && { at: result.at }) };
  });
  const done = items.filter(item => item.built).length;
  const status = problems.length ? 'contradicted'
    : done < items.length ? (done ? 'building' : 'not started')
    : checks.some(check => check.result !== 'passed' && check.result !== 'not measured') ? 'failed'
    : checks.length && checks.every(check => check.result === 'passed') ? 'worked' : 'built';
  return { status, ...(proposal.why && { why: proposal.why }), items, checks, problems };
}

// The data a plan newly passes between parts: what it is, who gives it and who takes it.
export function addedData(table, proposal) {
  const merged = apply(table, proposal), rows = table => Object.entries(table.pieces), had = new Set(rows(table).flatMap(([name, row]) => [...row.produces.map(item => `${name} gives ${item}`), ...row.consumes.map(item => `${name} takes ${item}`)]));
  return Object.entries(merged.artifacts).flatMap(([name, { meaning }]) => {
    const from = rows(merged).filter(([, row]) => row.produces.includes(name)).map(([part]) => part), to = rows(merged).filter(([, row]) => row.consumes.includes(name)).map(([part]) => part);
    return [...from.map(part => `${part} gives ${name}`), ...to.map(part => `${part} takes ${name}`)].some(item => !had.has(item)) && from.length && to.length ? [{ name, meaning, from, to }] : [];
  });
}

// A page with a proposal laid over it: the page of the table with the proposal applied, its boxes marked `proposed`
// (new) and the boxes it removes kept and marked `removed`, and on each arrow the data names the proposal adds.
export function proposedPage(root, table, inventory, proposal, folder, state = {}) {
  const merged = apply(table, proposal);
  const invalid = validateTable(merged);
  if (invalid.length) throw new Error(`the proposal does not make a valid table:\n${invalid.join('\n')}`);
  // A planned part's folder may not exist yet; the plan still draws it.
  const planned = scan(root, merged);
  planned.directories = [...new Set([...planned.directories, ...pieceFolders(merged).values()])];
  const base = page(table, inventory, folder, state), next = page(merged, planned, folder, state);
  const added = new Set(Object.keys(merged.pieces).filter(name => !table.pieces[name]));
  const removed = new Set(Object.keys(table.pieces).filter(name => !merged.pieces[name]));
  const had = new Set(base.boxes.map(box => box.folder));
  const before = new Map(base.arrows.map(arrow => [pair(arrow.from, arrow.to), new Set(arrow.labels)]));
  // A planned box no file of which exists yet has no measured state: it is drawn as planned, whatever its checks say.
  const unbuilt = box => box.pieces.every(name => !planned.files.some(file => matches(file, merged.pieces[name].paths)));
  return {
    ...next,
    boxes: [
      ...next.boxes.map(box => {
        const proposed = !box.outside && (!had.has(box.folder) || box.pieces.some(name => added.has(name)));
        return { ...box, proposed, ...(proposed && unbuilt(box) && { status: 'planned' }) };
      }),
      ...base.boxes.filter(box => !box.outside && box.pieces.some(name => removed.has(name)) && !next.boxes.some(other => other.folder === box.folder))
        .map(box => ({ ...box, removed: true })),
    ],
    arrows: next.arrows.map(arrow => ({ ...arrow, proposed: arrow.labels.filter(label => !before.get(pair(arrow.from, arrow.to))?.has(label)) })),
  };
}
