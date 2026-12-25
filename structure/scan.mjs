import { readTracked } from './tracked.mjs';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { matches } from './globs.mjs';
import { createReaders } from './readers/index.mjs';
import { validateTable } from './schema.mjs';
import { checkFlows } from './flows.mjs';
import { pieceFolders, ownersOf } from './folders.mjs';
import { isPart } from './table.mjs';
import { checkPurity } from './purity.mjs';
import { shapeFindings } from './shapes.mjs';
import { promisesIn } from './promises.mjs';
import { looseFiles } from './loose.mjs';
import { storesOf } from './stores.mjs';
import { readTables, tableUses } from './readers/sql.mjs';

export function scan(root, table, registered) {
  const schema = validateTable(table);
  if (schema.length) return { files: [], directories: [], edges: [], pins: [], typeOwners: {}, shapes: {}, databases: {}, does: [], promises: [], problems: schema, outsideCoverage: [], loose: () => [], stores: () => [], sizes: [], inside: () => [] };
  root = realpathSync(root);
  const { files, directories, nestedModules, problems } = readTracked(root);
  const edges = [], links = [], statements = [], pins = [], does = [], promises = [], sizes = [];
  const typeOwners = {}, shapes = {}, databases = {};
  const readable = new Set(files);
  const trackedFolders = new Set(['', ...files.flatMap(file => file.split('/').slice(0, -1).map((_, i, parts) => parts.slice(0, i + 1).join('/')))]);
  // A path inside the repository that is neither a tracked file nor a folder holding one: its code is never read.
  const untracked = to => !to.startsWith('/') && !to.startsWith('../') && !readable.has(to) && !trackedFolders.has(to.replace(/\/$/, ''));
  const pieces = Object.entries(table.pieces);
  const folders = pieceFolders(table);
  const owned = new Map();
  const owners = file => owned.get(file) ?? owned.set(file, ownersOf(file, folders)).get(file);
  const owner = file => owners(file)[0];
  const phase = (file, row) => matches(file, [...table.testPaths, ...(row.testPaths ?? [])]) ? 'test' : 'runtime';
  const add = (file, kind, target, detail = '', edgePhase) => {
    const from = owner(file);
    if (from) edges.push({ file, from, phase: edgePhase ?? phase(file, table.pieces[from]), kind, target, detail });
  };
  for (const dir of directories.filter(dir => matches(dir, table.pieceRoots))) {
    if (![...folders.values()].some(folder => folder === dir || folder.startsWith(dir + '/'))) problems.push(`piece has no row: ${dir}`);
  }
  for (const [id, row] of pieces) {
    if (!files.some(file => owner(file) === id)) problems.push(`${id}: row owns no files`);
    for (const list of [row.imports.runtime, row.imports.test, row.launches]) {
      for (const target of list) {
        const name = typeof target === 'string' ? target : target.piece;
        if (target !== '*' && !Object.hasOwn(table.pieces, name)) problems.push(`${id}: unknown piece ${name}`);
      }
    }
    for (const item of row.tables ?? []) if (!pieces.some(([name]) => name !== id && item.startsWith(name + '.'))) problems.push(`${id}.tables: ${item} names no other piece's table (piece.table, or piece.*)`);
  }

  const readers = registered ?? createReaders({ root, folders, pieces: table.pieces, owner, nestedModules, launchFiles: table.launchFiles ?? [] });
  const byName = new Map(readers.map(reader => [reader.name, reader]));
  for (const [id, row] of pieces) for (const name of row.readers) {
    if (!byName.has(name)) problems.push(`${id}: unknown reader ${name}`);
  }
  const texts = new Map();
  const text = file => {
    if (!texts.has(file)) texts.set(file, readFileSync(join(root, file), 'utf8'));
    return texts.get(file);
  };
  const activeReaders = new Set(pieces.flatMap(([, row]) => row.readers));
  const failedReaders = new Set();
  for (const reader of readers) {
    if (!activeReaders.has(reader.name)) continue;
    try {
      reader.setup?.(files.filter(file => matches(file, reader.manifests ?? [])).map(file => ({ file, text: text(file) })), files);
    } catch (error) {
      problems.push(`${reader.name} reader setup: ${error.message}`);
      failedReaders.add(reader.name);
    }
  }
  const outsideCoverage = [], covered = [];
  for (const file of files) {
    if (file.endsWith('.sql') && !/\bdown\.sql$/.test(file) && owner(file) && phase(file, table.pieces[owner(file)]) === 'runtime') readTables(text(file), databases[owner(file)] ??= {}, { migration: true });
    const supported = readers.filter(reader => matches(file, reader.files) && (!reader.optional || table.pieces[owner(file)]?.readers.includes(reader.name)));
    if (!supported.length) { outsideCoverage.push(file); continue; }
    const foundOwners = owners(file);
    if (foundOwners.length !== 1) { problems.push(`${file}: expected one owner, found ${foundOwners.length}`); continue; }
    const row = table.pieces[foundOwners[0]];
    const assigned = supported.filter(reader => (row.readers).includes(reader.name));
    // The map's own file says nothing of what its part is written in.
    if (!assigned.length && isPart(file)) { outsideCoverage.push(file); continue; }
    if (!assigned.length) { problems.push(`${file}: no assigned reader for supported file`); continue; }
    covered.push(file);
    const source = text(file);
    if (!assigned.some(reader => matches(file, reader.data ?? []))) sizes.push({ file, from: foundOwners[0], phase: phase(file, row), lines: source.split('\n').length - (source.endsWith('\n') ? 1 : 0) });
    for (const { test, ...found } of promisesIn(file, source)) promises.push({ file, from: foundOwners[0], ...found });
    for (const reader of assigned) {
      if (failedReaders.has(reader.name)) continue;
      let found;
      try {
        found = reader.edges(file, source);
        const marker = reader.does?.(file, source);
        if (marker !== undefined) {
          does.push({ file, from: owner(file), does: marker });
          if (row.does !== undefined && row.does !== marker) problems.push(`${owner(file)}: does marker in ${file} disagrees with table (code: ${JSON.stringify(marker)}, table: ${JSON.stringify(row.does)})`);
        }
        if (phase(file, row) === 'runtime') for (const sql of reader.sql?.(file, source) ?? []) { statements.push({ file, sql }); readTables(sql, databases[owner(file)] ??= {}); }
        for (const pin of reader.pins?.(file, source) ?? []) pins.push({ file, from: owner(file), ...pin });
      } catch (error) {
        problems.push(`${file}: ${reader.name} reader: ${error.message}`);
        continue;
      }
      for (const { to, kind, phase: edgePhase, detail } of found) {
        if (kind === 'launch' || kind === 'import') {
          const directory = [...folders.values()].includes(to.replace(/\/$/, ''));
          const target = owner(directory ? to.replace(/\/$/, '') + '/' : to);
          const local = kind === 'launch' || detail !== undefined || directory || readable.has(to) || to.startsWith('.') || to.startsWith('/') || to.includes('/');
          if (!local) add(file, 'external', to, detail, edgePhase);
          else if (untracked(to)) add(file, 'untracked', to, kind, edgePhase);
          else if (!target) add(file, `unowned-${kind}`, to, kind === 'import' ? detail ?? to : detail, edgePhase);
          else if (target !== owner(file)) add(file, kind, target, detail ?? to, edgePhase);
          else if (kind === 'import') links.push({ file, to, phase: edgePhase ?? phase(file, row) });
        } else add(file, kind, to, detail, edgePhase);
      }
    }
  }

  for (const reader of readers) {
    if (!activeReaders.has(reader.name) || failedReaders.has(reader.name)) continue;
    for (const [type, shape] of reader.shapes?.() ?? []) if (owner(shape.file)) shapes[type] ??= shape;
    for (const [type, file] of reader.typeDefinitions?.() ?? []) {
      const piece = owner(file);
      if (piece) {
        typeOwners[type] ??= [];
        if (!typeOwners[type].includes(piece)) typeOwners[type].push(piece);
      }
    }
  }
  for (const piece of Object.keys(databases)) if (!Object.keys(databases[piece]).length) delete databases[piece];
  // A part whose SQL touches another part's table uses that part. When several parts have a table of that name, the
  // ones the table permits are meant, or any of them when it permits none.
  const uses = tableUses(databases), mayTouch = (from, part, name) => matches(`${part}.${name}`, table.pieces[from].tables ?? []);
  const touched = new Map();
  for (const { file, sql } of statements) {
    const from = owner(file), found = uses(from, sql).filter(({ part }) => part !== from);
    for (const { part, name, how } of found) {
      if (!mayTouch(from, part, name) && found.some(other => other.name === name && mayTouch(from, other.part, name))) continue;
      const key = [file, part, name].join('\n'), edge = touched.get(key) ?? touched.set(key, { file, from, phase: 'runtime', kind: 'table', target: part, detail: name, how: [] }).get(key);
      for (const each of how) if (!edge.how.includes(each)) edge.how.push(each);
    }
  }
  edges.push(...touched.values());
  const unique = [...new Map(edges.map(edge => [JSON.stringify(edge), edge])).values()];
  // A file another piece imports at runtime is a door too, whatever its package exports.
  const opened = new Set(unique.filter(edge => edge.kind === 'import' && edge.phase === 'runtime').map(edge => edge.detail));
  for (const pin of pins) if (opened.has(pin.file)) delete pin.inner;
  const uniquePins = [...new Map(pins.map(pin => [JSON.stringify(pin), pin])).values()];
  const used = new Set(), dynamic = new Set();
  function allowed(edge) {
    const row = table.pieces[edge.from];
    if (edge.kind === 'external-program') return matches(edge.target, row.external.programs?.[edge.phase] ?? []);
    if (edge.kind === 'external') return matches(edge.target, row.external[edge.phase]);
    if (edge.kind === 'table') return mayTouch(edge.from, edge.target, edge.detail);
    if (edge.kind !== 'import' && edge.kind !== 'launch') return false;
    if (edge.phase === 'runtime' && table.pieces[edge.target]?.testOnly && edge.kind === 'import') return false;
    const list = edge.kind === 'import' ? row.imports[edge.phase] : row.launches;
    return list.some(target => target === '*' || target === edge.target || (typeof target === 'object' && target.piece === edge.target && matches(edge.detail, target.paths)));
  }
  for (const edge of unique) {
    const reason = table.pieces[edge.from].dynamic?.[edge.phase];
    if (edge.kind === 'computed' && reason) {
      edge.status = 'permitted-dynamic';
      edge.reason = reason;
      dynamic.add(`${edge.from}:${edge.phase}`);
      continue;
    }
    if (allowed(edge)) continue;
    const exception = table.exceptions.findIndex(item => ['file', 'phase', 'kind', 'target', 'detail'].every(key => item[key] === edge[key]) && (!('from' in item) || item.from === edge.from));
    if (exception >= 0) used.add(exception);
    else problems.push(`${edge.file} (${edge.phase}): ${edge.kind} -> ${edge.target}${edge.detail ? ` [${edge.detail}]` : ''}`);
  }
  for (const [id, row] of pieces) for (const phase of Object.keys(row.dynamic ?? {})) {
    if (!dynamic.has(`${id}:${phase}`)) problems.push(`${id}: stale dynamic declaration for ${phase}`);
  }
  const flows = checkFlows(root, table, files);
  problems.push(...flows.problems);
  problems.push(...shapeFindings(table, { shapes, databases }).map(({ message }) => message));
  problems.push(...checkPurity(table, files, text, owner));
  for (const { piece, reason } of flows.dead) {
    const exception = table.exceptions.findIndex(item => item.kind === 'dead-station' && item.piece === piece);
    if (exception >= 0) used.add(exception);
    else problems.push(`dead station ${piece}: ${reason}`);
  }
  table.exceptions.forEach((item, i) => { if (!used.has(i)) problems.push(`stale or invalid exception: ${JSON.stringify(item)}`); });
  // Every tracked file against what the repository uses and says, read only when asked for: it takes the text of every
  // file. Binary and very large ones say nothing; tests are run by place.
  let left;
  const loose = () => {
    if (left) return left;
    const uses = Map.groupBy([...unique.filter(edge => edge.kind === 'import' || edge.kind === 'launch').map(({ file, detail }) => ({ file, to: detail })), ...links], link => link.file);
    const checks = Object.values(table.pieces).map(row => row.command ?? row.check?.command ?? '');
    return left = looseFiles(files, {
      uses: new Map([...uses].map(([file, list]) => [file, list.map(({ to }) => to)])),
      text: file => {
        if (texts.has(file)) return texts.get(file);
        if (statSync(join(root, file)).size > 2 ** 21) return undefined;
        const bytes = readFileSync(join(root, file));
        return bytes.includes(0) ? undefined : bytes.toString('utf8');
      },
      belongs: file => { const id = owner(file); return id ? phase(file, table.pieces[id]) === 'test' : matches(file, table.testPaths); },
      said: [...checks, ...table.launchFiles ?? [], ...Object.values(table.artifacts).map(({ contract }) => contract)].join('\n'),
    });
  };
  // Where the code keeps data outside SQL tables, read only when asked for: every file is followed anew.
  let kept;
  const stores = () => kept ??= (() => {
    const road = (a, b) => [...table.pieces[a].imports.runtime, ...table.pieces[a].launches].some(item => (item.piece ?? item) === b) || table.pieces[a].produces.some(name => table.pieces[b].consumes.includes(name));
    return storesOf(files, { text, part: owner, linked: (a, b) => road(a, b) || road(b, a), leave: file => !owner(file) || /(^|\/)(test_[^/]*|[^/]*_test|tests?|conftest)\.(py|rs)$/.test(file) || phase(file, table.pieces[owner(file)]) === 'test' || table.pieces[owner(file)].testOnly === true });
  })();
  // What is in one piece, file by file, read only when asked for: what each file declares (`declares`), the piece's
  // own files it uses (`uses`) and the database tables its strings touch (`touches`). A reader that resolves use between files itself says so.
  const insides = readers.filter(reader => activeReaders.has(reader.name) && !failedReaders.has(reader.name) && reader.inside).map(reader => ({ reader, read: reader.inside() }));
  const inside = piece => sizes.filter(({ from }) => from === piece).map(({ file, phase, lines }) => {
    const own = insides.find(({ reader }) => table.pieces[piece].readers.includes(reader.name) && matches(file, reader.files));
    const { declares = [], texts = [], uses: resolved } = own?.read(file, text(file)) ?? {};
    const linked = links.filter(link => link.file === file && !(resolved && matches(link.to, own.reader.files)));
    const touches = texts.map(({ text, line }) => ({ line, found: uses(piece, text) })).filter(({ found }) => found.length);
    return { file, phase, lines, declares, touches, uses: [...linked.map(({ to, phase }) => ({ to, phase })), ...(resolved ?? []).filter(to => owner(to) === piece).map(to => ({ to, phase }))] };
  });
  return { sizes, inside, files: covered, directories, edges: unique, pins: uniquePins, typeOwners, shapes, databases, does, promises, problems, outsideCoverage, loose, stores };
}
