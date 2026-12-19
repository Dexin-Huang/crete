import { spawnSync } from 'node:child_process';
import { readFileSync, lstatSync, realpathSync, statSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { matches } from './globs.mjs';
import { DEPENDENCIES } from './readers/node.mjs';
import { createReaders } from './readers/index.mjs';
import { legacyTables, readLegacyTable } from './legacy.mjs';
import { validateTable } from './schema.mjs';
import { checkFlows } from './flows.mjs';
import { pieceFolders, ownersOf } from './folders.mjs';

const CODE = new Set(['.js', '.mjs', '.cjs', '.ts', '.mts', '.cts', '.jsx', '.tsx']);
const OWNED_CODE = new Set([...CODE, '.rs', '.py', '.sh', '.c', '.h']);
export function scan(root, table, registered) {
  const schema = validateTable(table);
  if (schema.length) return { files: [], directories: [], edges: [], problems: schema, outsideCoverage: [] };
  root = realpathSync(root);
  const problems = [], edges = [], files = [], directories = [], nestedModules = [];
  const listed = spawnSync('git', ['-C', root, 'ls-files', '--stage', '-z'], { encoding: 'utf8', maxBuffer: 1 << 28 });
  if (listed.status !== 0) throw new Error(`cannot list tracked files: ${listed.stderr || listed.error?.message}`);
  const tracked = new Set();
  for (const entry of listed.stdout.split('\0').filter(Boolean)) {
    const [header, file] = [entry.slice(0, entry.indexOf('\t')), entry.slice(entry.indexOf('\t') + 1)];
    const [mode] = header.split(' ');
    if (mode === '160000') continue;
    const segments = file.split('/');
    const modules = segments.indexOf('node_modules');
    if (modules >= 0) {
      if (modules > 0) nestedModules.push(segments.slice(0, modules + 1).join('/'));
      continue;
    }
    if (tracked.has(file)) continue;
    tracked.add(file);
    const parents = segments.slice(0, -1).map((_, i) => segments.slice(0, i + 1).join('/'));
    if (mode === '120000' || [...parents, file].some(path => lstatSync(join(root, path), { throwIfNoEntry: false })?.isSymbolicLink())) {
      problems.push(`${file}: repository symlink forbidden (except node_modules)`);
      continue;
    }
    directories.push(...parents.filter(path => !directories.includes(path)));
    if (!statSync(join(root, file), { throwIfNoEntry: false })?.isFile()) {
      problems.push(`${file}: tracked file missing from working tree`);
      continue;
    }
    files.push(file);
  }
  const readable = new Set(files);
  const importSpellings = new Map();
  const pieces = Object.entries(table.pieces);
  const folders = pieceFolders(table);
  const owners = file => ownersOf(file, folders);
  const owner = file => owners(file)[0];
  const phase = (file, row) => matches(file, [...table.testPaths, ...(row.testPaths ?? [])]) ? 'test' : 'runtime';
  const add = (file, kind, target, detail = '') => {
    const from = owner(file);
    if (from) edges.push({ file, from, phase: phase(file, table.pieces[from]), kind, target, detail });
  };
  for (const dir of directories.filter(dir => matches(dir, table.pieceRoots))) {
    if (![...folders.values()].some(folder => folder === dir || folder.startsWith(dir + '/'))) problems.push(`piece has no row: ${dir}`);
  }
  for (const file of files.filter(file => OWNED_CODE.has(extname(file)))) {
    const found = owners(file);
    if (found.length !== 1) problems.push(`${file}: expected one owner, found ${found.length}`);
  }
  for (const [id, row] of pieces) {
    if (!files.some(file => owner(file) === id)) problems.push(`${id}: row owns no files`);
    for (const list of [row.imports.runtime, row.imports.test, row.launches]) {
      for (const target of list) {
        const name = typeof target === 'string' ? target : target.piece;
        if (target !== '*' && !Object.hasOwn(table.pieces, name)) problems.push(`${id}: unknown piece ${name}`);
      }
    }
    if (row.node?.noNestedModules) for (const file of nestedModules) {
      if (owner(file + '/') === id) problems.push(`${file}: nested node_modules forbidden`);
    }
  }

  function imported(file, specifier, local = false) {
    if (specifier.startsWith('node:')) {
      if (!isBuiltin(specifier)) add(file, 'invalid', specifier, 'not a Node built-in');
      return;
    }
    if (local) {
      const targetFile = specifier;
      const target = owner(targetFile);
      if (!target) for (const spelling of importSpellings.get(`${file}\0${targetFile}`) ?? [specifier]) add(file, 'unowned-import', targetFile, spelling);
      else if (target !== owner(file)) add(file, table.pieces[owner(file)]?.node?.noCrossPieceRelativeImports ? 'relative-import' : 'import', target, targetFile);
      return;
    }
    const target = pieces.find(([, row]) => row.node?.names?.some(name => specifier === name || specifier.startsWith(name + '/')));
    if (target) {
      const exact = target[1].node.names.includes(specifier);
      const kind = table.pieces[owner(file)]?.node?.exactPackageImports && !exact ? 'package-subpath' : 'import';
      if (kind === 'import' && target[0] === owner(file)) return;
      add(file, kind, target[0], specifier);
    }
    else add(file, 'external', specifier);
  }

  const readers = registered ?? createReaders({ root, folders, importSpellings, lexical: file => table.pieces[owner(file)]?.node?.lexicalLoads })
    .filter(reader => !legacyTables.has(table) || reader.name === 'node');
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
    const supported = readers.filter(reader => matches(file, reader.files));
    if (!supported.length) { outsideCoverage.push(file); continue; }
    const row = table.pieces[owner(file)];
    if (!row) continue;
    const assigned = supported.filter(reader => (row.readers).includes(reader.name));
    if (!assigned.length) { problems.push(`${file}: no assigned reader for supported file`); continue; }
    covered.push(file);
    const source = text(file);
    for (const reader of assigned) {
      if (failedReaders.has(reader.name)) continue;
      let found;
      try { found = reader.edges(file, source); } catch (error) {
        problems.push(`${file}: ${reader.name} reader: ${error.message}`);
        continue;
      }
      for (const { to, kind } of found) {
        if (kind === 'computed') add(file, kind, to);
        else if (kind === 'launch') {
          const directory = [...folders.values()].includes(to);
          const alias = pieces.find(([, piece]) => piece.node?.names?.includes(to));
          const target = alias?.[0] ?? owner(directory ? to + '/' : to);
          if (target && target !== owner(file)) add(file, kind, target, to);
        } else {
          const alias = pieces.some(([, piece]) => piece.node?.names?.some(name => to === name || to.startsWith(name + '/')));
          const before = edges.length;
          const local = importSpellings.has(`${file}\0${to}`) || readable.has(to) || (!alias && (to.startsWith('.') || to.startsWith('/') || [...folders.values()].some(folder => folder !== '.' && to.startsWith(folder + '/'))));
          imported(file, to, kind === 'import' && local);
          if (reader.name === 'node' && (file === 'package.json' || file.endsWith('/package.json'))) {
            const manifest = JSON.parse(source);
            const phases = new Set(DEPENDENCIES.filter(field => Array.isArray(manifest[field]) ? manifest[field].includes(to) : Object.hasOwn(manifest[field] ?? {}, to)).map(field => field === 'devDependencies' ? 'test' : 'runtime'));
            const added = edges.splice(before);
            for (const edge of added) for (const phase of phases) edges.push({ ...edge, phase });
          }
        }
      }
    }
    if (!assigned.some(reader => reader.name === 'node')) continue;
    if (CODE.has(extname(file))) for (const rule of row.node?.forbiddenText ?? []) {
      if (matches(file, rule.paths) && new RegExp(rule.pattern).test(source)) problems.push(`${file}: forbidden source text ${rule.pattern}`);
    }
    if (file !== 'package.json' && !file.endsWith('/package.json')) continue;
    let json;
    try { json = JSON.parse(source); } catch { continue; }
    const contract = row.node?.manifest;
    if (contract && matches(file, contract.paths)) for (const [field, expected] of Object.entries(contract.fields)) {
      const actual = json[field];
      const keys = actual === undefined ? [] : actual !== null && typeof actual === 'object' && !Array.isArray(actual) ? Object.keys(actual) : undefined;
      const valid = expected === 'absent' ? actual === undefined
        : expected === 'empty' ? keys?.length === 0
        : keys !== undefined && JSON.stringify(keys.sort()) === JSON.stringify([...expected].sort());
      if (!valid) problems.push(`${file}: manifest ${field} must be ${JSON.stringify(expected)}`);
    }
  }

  const unique = [...new Map(edges.map(edge => [JSON.stringify(edge), edge])).values()];
  const used = new Set();
  function allowed(edge) {
    const row = table.pieces[edge.from];
    if (edge.kind === 'external') return matches(edge.target, row.external[edge.phase]);
    if (edge.kind !== 'import' && edge.kind !== 'launch') return false;
    if (edge.phase === 'runtime' && table.pieces[edge.target]?.testOnly && edge.kind === 'import') return false;
    const list = edge.kind === 'import' ? row.imports[edge.phase] : row.launches;
    return list.some(target => target === '*' || target === edge.target || (typeof target === 'object' && target.piece === edge.target && matches(edge.detail, target.paths)));
  }
  for (const edge of unique) {
    if (allowed(edge)) continue;
    const exception = table.exceptions.findIndex(item => ['file', 'phase', 'kind', 'target', 'detail'].every(key => item[key] === edge[key]));
    if (exception >= 0 && table.exceptions[exception].reason?.trim()) used.add(exception);
    else problems.push(`${edge.file} (${edge.phase}): ${edge.kind} -> ${edge.target}${edge.detail ? ` [${edge.detail}]` : ''}`);
  }
  const flows = checkFlows(root, table);
  problems.push(...flows.problems);
  for (const { piece, reason } of flows.dead) {
    const exception = table.exceptions.findIndex(item => item.kind === 'dead-station' && item.piece === piece);
    if (exception >= 0 && table.exceptions[exception].reason?.trim()) used.add(exception);
    else problems.push(`dead station ${piece}: ${reason}`);
  }
  table.exceptions.forEach((item, i) => { if (!used.has(i)) problems.push(`stale or invalid exception: ${JSON.stringify(item)}`); });
  return { files: covered, directories, edges: unique, problems, outsideCoverage };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.slice(2).some(arg => arg !== '--inventory')) throw new Error('usage: scan.mjs [--inventory]');
    const root = process.cwd();
    const result = scan(root, readLegacyTable(root));
    if (process.argv.includes('--inventory')) console.log(JSON.stringify(result, null, 2));
    else {
      console.log(result.problems.join('\n') || `Structure: ${result.files.length} files checked`);
      console.log(`${result.outsideCoverage.length} tracked files outside dependency coverage; use --inventory for paths`);
      process.exitCode = result.problems.length ? 1 : 0;
    }
  } catch (error) { console.error(error.message); process.exitCode = 2; }
}
