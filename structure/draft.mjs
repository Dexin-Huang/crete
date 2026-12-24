import { posix as path } from 'node:path';
import { readFileSync, realpathSync } from 'node:fs';
import { parse } from 'smol-toml';
import { readTracked } from './tracked.mjs';
import { scan } from './scan.mjs';
import { pieceFolders } from './folders.mjs';
import { matches } from './globs.mjs';
import { validateTable } from './schema.mjs';

const TEST_PATHS = ['**/test/**', '**/tests/**', '**/fixtures/**', '**/benches/**', '**/*.test.*', '**/*.spec.*'];
const READERS = { node: ['**/*.{js,mjs,cjs,jsx,ts,mts,cts,tsx}', '**/package.json'], rust: ['**/*.rs', '**/Cargo.toml'] };
const COMPUTED = 'found by draft: a computed import or launch; say why it is needed';

// A station is a folder whose manifest names a package; the root holds everything else.
function stations(root, files) {
  const found = new Map();
  const add = (folder, name, reader) => {
    const row = found.get(folder) ?? { name, readers: new Set(), names: [] };
    row.readers.add(reader);
    if (reader === 'node') row.names.push(name);
    found.set(folder, row);
  };
  for (const file of files) {
    const base = path.basename(file), folder = path.dirname(file);
    if (base === 'Cargo.toml') {
      const name = parse(readFileSync(path.join(root, file), 'utf8')).package?.name;
      if (name) add(folder, name, 'rust');
    } else if (base === 'package.json') {
      const name = JSON.parse(readFileSync(path.join(root, file), 'utf8')).name;
      if (name) add(folder, name, 'node');
    }
  }
  if (!found.has('.')) found.set('.', { name: path.basename(root), readers: new Set(), names: [] });
  const taken = new Set(), aliases = new Set();
  return [...found].sort(([a], [b]) => a.localeCompare(b)).map(([folder, row]) => {
    let name = row.name.replace(/^@[^/]+\//, '').replace(/[^a-z0-9-]+/gi, '-').toLowerCase();
    if (taken.has(name)) name = folder.replaceAll('/', '-');
    taken.add(name);
    // Two package.json files with one name: only the first can own the alias; the checker would refuse both.
    const names = row.names.filter(alias => !aliases.has(alias));
    names.forEach(alias => aliases.add(alias));
    return { folder, name, names };
  });
}

function skeleton(root, files) {
  const found = stations(root, files);
  const folders = new Map(found.map(station => [station.name, station.folder]));
  const pieces = {};
  for (const { folder, name, names } of found) {
    const own = files.filter(file => owner(file, folders) === name);
    pieces[name] = {
      paths: [folder === '.' ? '**' : `${folder}/**`],
      kind: 'runtime', consumes: [], produces: [],
      imports: { runtime: [], test: [] }, launches: [],
      external: { runtime: [], test: [], programs: { runtime: [], test: [] } },
      readers: Object.keys(READERS).filter(reader => own.some(file => matches(file, READERS[reader]))),
      ...(names.length ? { node: { names } } : {}),
    };
  }
  return { version: 1, pieceRoots: [], testPaths: TEST_PATHS, contractRoots: ['structure.json'], artifacts: {}, inputs: [], deliverables: [], pieces, exceptions: [] };
}

function owner(file, folders) {
  let best, depth = -1;
  for (const [name, folder] of folders) {
    const d = folder === '.' ? 0 : folder.split('/').length;
    if ((folder === '.' || file.startsWith(folder + '/')) && d > depth) [best, depth] = [name, d];
  }
  return best;
}

const add = (list, value) => { if (!list.includes(value)) list.push(value); list.sort(); };

// One scan of the permission-free skeleton lists every link the code makes; each becomes a permission.
export function draft(root) {
  root = realpathSync(root);
  const table = skeleton(root, readTracked(root).files);
  const problems = validateTable(table);
  if (problems.length) throw new Error(`draft: ${problems.join('; ')}`);
  const { edges } = scan(root, table);
  for (const edge of edges) {
    const row = table.pieces[edge.from];
    if (edge.kind === 'import') add(row.imports[edge.phase], edge.target);
    else if (edge.kind === 'launch') add(row.launches, edge.target);
    else if (edge.kind === 'table') add(row.tables ??= [], `${edge.target}.${edge.detail}`);
    else if (edge.kind === 'external') add(row.external[edge.phase], edge.target);
    else if (edge.kind === 'external-program') add(row.external.programs[edge.phase], edge.target);
    else if (edge.kind === 'computed') (row.dynamic ??= {})[edge.phase] = COMPUTED;
  }
  return table;
}

// Against an existing table, using the checker's own scan so the two never disagree about a link:
// what the code does that the table refuses (exactly check's findings), what the table allows that
// no code does any more, and which packages have no station of their own.
export function diff(root, table) {
  root = realpathSync(root);
  const { edges, problems, databases } = scan(root, table);
  const lines = problems.filter(line => /\): (import|launch|table) -> /.test(line));
  const used = new Set(edges.map(edge => `${edge.from} ${edge.kind} ${edge.phase} ${edge.target}`));
  const usedAnyPhase = new Set(edges.map(edge => `${edge.from} ${edge.kind} ${edge.target}`));
  const target = item => typeof item === 'string' ? item : item.piece;
  for (const [name, row] of Object.entries(table.pieces)) {
    for (const phase of ['runtime', 'test']) for (const item of row.imports[phase]) {
      if (item !== '*' && !used.has(`${name} import ${phase} ${target(item)}`)) lines.push(`${name}: table allows using ${target(item)} (${phase}), the checker sees no code doing it`);
    }
    for (const item of row.launches) {
      if (item !== '*' && !usedAnyPhase.has(`${name} launch ${target(item)}`)) lines.push(`${name}: table allows starting ${target(item)}, the checker sees no code doing it`);
    }
  }
  for (const [name, row] of Object.entries(table.pieces)) for (const item of row.tables ?? []) {
    if (!edges.some(edge => edge.kind === 'table' && edge.from === name && matches(`${edge.target}.${edge.detail}`, [item]))) lines.push(`${name}: table allows touching ${item}, the checker sees no SQL doing it`);
  }
  for (const name of Object.keys(databases)) if (!table.pieces[name].database) lines.push(`${name}: creates database tables (${Object.keys(databases[name]).join(', ')}) the table does not hold; run structure record`);
  const folders = new Set(pieceFolders(table).values());
  for (const { folder, name } of stations(root, readTracked(root).files)) {
    if (!folders.has(folder)) lines.push(`${folder}: package ${name} has no station of its own`);
  }
  return lines;
}
