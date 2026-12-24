import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pieceFolder, pieceFolders, ownersOf } from './folders.mjs';
import { matches } from './globs.mjs';

// One table, kept where the code is: `structure.json` holds the rules of the whole project, and a folder may hold its
// own row as `part.json`, so adding or changing a part touches that folder only. Everything reads the joined table.
export const TABLE = 'structure.json';
export const PART = 'part.json';
export const isPart = file => file.endsWith(`/${PART}`);
export const isTable = file => file === TABLE || isPart(file);

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const MAPS = ['artifacts', 'shapes'], SETS = ['inputs', 'deliverables'];

function parse(file, text) {
  let value;
  try { value = JSON.parse(text); } catch { throw new Error(`${file}: invalid JSON`); }
  if (!object(value)) throw new Error(`${file}: expected a map`);
  return value;
}

/**
 * The table a project's files state. `read` gives a file's text; `files` are the project's tracked paths. A part under
 * the table's test paths is a fixture, not a part. Two files stating one name is an error, never a silent choice.
 */
export function joinTable(files, read) {
  const table = parse(TABLE, read(TABLE));
  const parts = files.filter(file => isPart(file) && !matches(file, Array.isArray(table.testPaths) ? table.testPaths : [])).sort();
  if (!parts.length) return table;
  const joined = { ...table, pieces: { ...table.pieces }, exceptions: [...table.exceptions ?? []] };
  for (const key of MAPS) if (table[key]) joined[key] = { ...table[key] };
  for (const file of parts) {
    const { name, artifacts, shapes, inputs, deliverables, exceptions = [], ...row } = parse(file, read(file));
    if (typeof name !== 'string' || !name.trim()) throw new Error(`${file}: expected the part's name`);
    if ('paths' in row) throw new Error(`${file}: a part owns the folder it is in; remove paths`);
    if (Object.hasOwn(joined.pieces, name)) throw new Error(`${file}: ${name} already has a row`);
    joined.pieces[name] = { paths: [`${file.slice(0, -PART.length)}**`], ...row };
    for (const [key, own] of Object.entries({ artifacts, shapes })) for (const [item, value] of Object.entries(own ?? {})) {
      if (Object.hasOwn(joined[key] ??= {}, item)) throw new Error(`${file}: ${key}.${item} is already stated`);
      joined[key][item] = value;
    }
    for (const [key, own] of Object.entries({ inputs, deliverables })) if (own) joined[key] = [...new Set([...joined[key] ?? [], ...own])];
    joined.exceptions.push(...exceptions);
  }
  return joined;
}

// One git does not track yet counts too: a part is on the map from the moment its row is written.
const partFiles = root => (spawnSync('git', ['-C', root, 'ls-files', '--cached', '--others', '--exclude-standard', '-z', '--', `*/${PART}`], { encoding: 'utf8', maxBuffer: 1 << 28 }).stdout ?? '')
  .split('\0').filter(file => isPart(file) && !file.split('/').includes('node_modules') && existsSync(join(root, file)));

/** The table of the working tree at `root`. */
export const readTable = root => joinTable(partFiles(root), file => readFileSync(join(root, file), 'utf8'));

/**
 * Write `table` back to the files that state it, each name staying where it is. A new row goes to its own folder once
 * the project keeps rows there; `split` moves every row to its folder. Returns the files written.
 */
export function writeTable(root, table, { split = false } = {}) {
  const text = file => readFileSync(join(root, file), 'utf8');
  const parts = partFiles(root).filter(file => !matches(file, table.testPaths)), folders = pieceFolders(table);
  const before = parse(TABLE, text(TABLE)), rows = parts.map(file => parse(file, text(file)));
  const own = new Map(Object.entries(table.pieces).flatMap(([name, row]) => {
    const folder = pieceFolder(row.paths), file = `${folder}/${PART}`;
    // A `part.json` among the tests is a fixture: the row of a part there stays in the whole table.
    const there = parts.includes(file) || folder !== '.' && !matches(file, table.testPaths) && (split || parts.length > 0 && !Object.hasOwn(before.pieces, name));
    return there ? [[name, { file, folder }]] : [];
  }));
  // The one part a new thing belongs to: an artifact to its only producer, a shape to the part that defines it.
  const only = names => names.length === 1 && own.has(names[0]) ? names[0] : undefined;
  const users = (key, artifact) => Object.keys(table.pieces).filter(name => table.pieces[name][key].includes(artifact));
  const home = {
    artifacts: artifact => only(users('produces', artifact)),
    // `contracts::Order` is defined by the part `contracts`, or the one whose folder ends in that name.
    shapes: shape => {
      const crate = shape.slice(0, Math.max(0, shape.search(/[.:]/)));
      return Object.hasOwn(table.pieces, crate) ? only([crate]) : only([...folders].filter(([, folder]) => folder.split('/').at(-1) === crate).map(([name]) => name));
    },
    deliverables: artifact => only(users('produces', artifact)),
    inputs: artifact => only(users('consumes', artifact)),
    exceptions: item => only(item.kind === 'dead-station' ? [item.piece] : ownersOf(item.file, folders)),
  };
  // The part that states a thing: the one that does already, none when the whole table does, else where it belongs.
  const place = (key, item, id = item) => {
    const has = stated => Array.isArray(stated) ? stated.some(value => (typeof value === 'string' ? value : JSON.stringify(value)) === id) : Object.hasOwn(stated ?? {}, id);
    const there = rows.find(row => own.has(row.name) && has(row[key]));
    return there?.name ?? (!split && has(before[key]) ? undefined : home[key](item));
  };
  const central = { ...table, pieces: {}, exceptions: [] }, mine = new Map([...own].map(([name, { file }]) => [name, { file, value: { name } }]));
  for (const [name, row] of Object.entries(table.pieces)) {
    const { paths, ...rest } = row;
    if (own.has(name)) Object.assign(mine.get(name).value, rest); else central.pieces[name] = row;
  }
  for (const key of MAPS) if (table[key]) {
    central[key] = {};
    for (const [item, value] of Object.entries(table[key])) {
      const name = place(key, item);
      (name ? mine.get(name).value[key] ??= {} : central[key])[item] = value;
    }
  }
  for (const key of SETS) {
    central[key] = [];
    for (const item of table[key]) {
      const name = place(key, item);
      (name ? mine.get(name).value[key] ??= [] : central[key]).push(item);
    }
  }
  for (const item of table.exceptions) {
    const name = place('exceptions', item, JSON.stringify(item));
    (name ? mine.get(name).value.exceptions ??= [] : central.exceptions).push(item);
  }
  const written = [];
  for (const { file, value } of [{ file: TABLE, value: central }, ...mine.values()]) {
    const path = join(root, file), next = JSON.stringify(value, null, 2) + '\n';
    if (existsSync(path) && JSON.stringify(JSON.parse(readFileSync(path, 'utf8'))) === JSON.stringify(value)) continue;
    writeFileSync(path, next);
    written.push(file);
  }
  return written;
}
