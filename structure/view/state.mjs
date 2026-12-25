import { view } from '../draw.mjs';
import { checkOf, isCheck } from '../schema.mjs';
import { ownersOf, pieceFolders } from '../folders.mjs';
import { confirmedWires } from '../flows.mjs';
import { compare, reached } from '../shapes.mjs';
import { sizes } from './inside.mjs';

const segments = folder => folder === '.' ? [] : folder.split('/');

// What kind of part a block is, from what the checker measured it uses: outside libraries and launched programs.
// A library's meaning is this fixed list; a block none of it applies to is a plain part, never a guess.
const SCREEN = /^(three|react|react-dom|@earendil-works\/pi-tui|ratatui|bevy|egui|eframe|@excalidraw\/excalidraw|pixi\.js|wgpu|winit)(\/|$)/;
const MODEL = /^(@earendil-works\/pi-ai|@anthropic-ai\/sdk|openai|anthropic|@google\/genai|async-openai)(\/|$)/;
const SERVICE = /^(axum|hyper|actix-web|warp|express|fastify|koa|ws|flask|fastapi|django|aiohttp)(\/|$)/;
const STORAGE = /^(rusqlite|sqlx|diesel|sea-orm|redb|sled|rocksdb|heed|lmdb|tokio-postgres|postgres|mongodb|redis|ioredis|duckdb|better-sqlite3|sqlite3|node:sqlite|pg|mysql2|@prisma\/client|drizzle-orm|knex|level|psycopg|psycopg2|sqlalchemy|pymongo)(\/|$)/;
// A block that creates database tables keeps data, whichever library it opens them with (`keeps`).
export function kindOf(rows, keeps = false) {
  const blocks = rows.filter(row => !isCheck(row));
  if (!blocks.length) return rows.length ? 'check' : 'part';
  const uses = blocks.flatMap(row => row.external.runtime);
  if (uses.some(name => SCREEN.test(name))) return 'screen';
  if (uses.some(name => MODEL.test(name))) return 'model';
  if (uses.some(name => SERVICE.test(name))) return 'service';
  if (keeps || uses.some(name => STORAGE.test(name))) return 'storage';
  if (blocks.some(row => row.launches.length || row.external.programs?.runtime?.length)) return 'programs';
  if (blocks.every(row => row.pure)) return 'logic';
  return 'part';
}

const under = (folder, top) => top === '.' || folder === top || folder.startsWith(top + '/');

// A check's last result no longer speaks for the code when its command changed, or when a commit since then changed
// a file owned by the check or by a piece it guards. A piece's own check concerns that piece alone.
export function isStale(table, name, result, changed) {
  const row = table.pieces[name];
  if (result.command !== checkOf(row).command) return true;
  const concerned = new Set([name, ...(isCheck(row) ? row.guards : [])]);
  const folders = pieceFolders(table);
  return changed.some(file => ownersOf(file, folders).some(owner => concerned.has(owner)));
}

const target = item => typeof item === 'string' ? item : item.piece;

// What a piece does: its table row's line, else the line its code states (the two must agree when both exist).
const doesOf = (table, inventory, name) => table.pieces[name].does ?? (inventory.does ?? []).find(item => item.from === name)?.does;
// A piece's public functions, as the checker read them from its code.
const pinsOf = (inventory, names) => (inventory.pins ?? []).filter(pin => names.includes(pin.from)).map(({ from, ...pin }) => pin);

// The rules a piece promises to keep, each with the test that proves it, as read from its tests.
const promisesOf = (inventory, name) => (inventory.promises ?? []).filter(item => item.from === name).map(({ from, ...promise }) => promise);

// Where each piece keeps data outside SQL: `name`, and the other pieces that put data there or take it out.
export function keptBy(table, inventory) {
  const folders = pieceFolders(table), of = files => [...new Set(files.map(file => ownersOf(file, folders)[0]))], out = {};
  for (const { where, puts, takes } of inventory.stores?.() ?? []) {
    const fill = of(puts), empty = of(takes);
    for (const piece of fill) (out[piece] ??= []).push({ name: where, filledBy: fill.filter(name => name !== piece), readBy: empty.filter(name => name !== piece && !fill.includes(name)), puts, takes });
  }
  return out;
}
const keepsData = (inventory, names, kept) => names.some(name => inventory.databases?.[name] || kept[name]);
// Approved and code side by side: `approved` when they are equal, `differs` when not, `not approved yet` when the
// table holds no copy.
const sheet = (name, approved, code, rest = {}) => {
  const fields = compare(approved, code);
  return { name, ...rest, state: !approved ? 'not approved yet' : fields.every(field => field.state === 'match') && code ? 'approved' : 'differs', fields: approved ? fields : fields.map(({ name, type }) => ({ name, type })) };
};
const databaseOf = (table, inventory, piece) => {
  const approved = table.pieces[piece].database, code = inventory.databases?.[piece] ?? {};
  return [...new Set([...Object.keys(code), ...Object.keys(approved ?? {})])].map(name => sheet(name, approved && (approved[name] ?? {}), code[name]));
};

// The data sheet of an artifact or of a named type: its fields as the code has them against the approved copy in the
// table, then those of every type inside it. An artifact whose `type` the table does not name has no `shapes`.
export function data(table, inventory, name) {
  const artifact = Object.hasOwn(table.artifacts, name) ? table.artifacts[name] : undefined;
  const type = artifact ? artifact.type : name;
  if (!artifact && !Object.hasOwn(inventory.shapes ?? {}, type)) throw new Error(`no artifact or type named ${name}`);
  const side = key => Object.entries(table.pieces).filter(([, row]) => row[key].includes(name)).map(([piece]) => piece);
  const names = type === undefined ? [] : [...new Set([type, ...reached(inventory.shapes ?? {}, type)])];
  return {
    name, ...(artifact && { meaning: artifact.meaning, contract: artifact.contract, from: side('produces'), to: side('consumes') }), ...(type !== undefined && { type }),
    shapes: names.map(id => sheet(id, table.shapes?.[id], inventory.shapes[id]?.fields, { file: inventory.shapes[id]?.file })),
  };
}

// One chip's data sheet: what it is, the data it takes and gives, and the functions the code of other pieces can call
// (`functions`), apart from those only its own files use (`inner`).
export function api(table, inventory, name) {
  const row = table.pieces[name];
  if (!row) throw new Error(`no piece named ${name}`);
  const pins = pinsOf(inventory, [name]), kept = keptBy(table, inventory);
  return {
    name, folder: pieceFolders(table).get(name), kind: isCheck(row) ? 'check' : kindOf([row], keepsData(inventory, [name], kept)), does: doesOf(table, inventory, name),
    promises: promisesOf(inventory, name), consumes: row.consumes, produces: row.produces,
    ...(inventory.databases?.[name] || row.database ? { database: databaseOf(table, inventory, name) } : {}),
    ...(kept[name] && { stores: kept[name] }),
    functions: pins.filter(pin => !pin.inner), inner: pins.filter(pin => pin.inner).map(({ inner, ...pin }) => pin),
  };
}

// One entry per piece of work, its files from every piece of the box.
function joined(entries) {
  const out = new Map();
  for (const entry of entries) {
    const seen = out.get(entry.name);
    out.set(entry.name, seen ? { ...seen, files: [...new Set([...seen.files, ...entry.files])].sort() } : entry);
  }
  return [...out.values()];
}

const statusOf = checks => {
  const measured = checks.filter(check => check.result);
  return !checks.length ? 'unwatched' : measured.some(check => check.result !== 'passed') ? 'failed' : measured.length === checks.length ? 'passed' : 'unmeasured';
};

// The whole map in one object, for agents: every station with what it is, what flows in and out, what it uses, its
// checks and their last measured results, and the checker's findings. Pages are views of this; this is the state.
export function map(table, inventory, { results = {}, stale = new Set(), running = new Set(), work = {}, history = new Map() } = {}) {
  const size = sizes(table, inventory, history), kept = keptBy(table, inventory);
  const folders = pieceFolders(table);
  const measure = name => {
    const result = results[name];
    return { name, safe: checkOf(table.pieces[name]).safe, running: running.has(name), ...(result && { result: result.result, at: result.at, stale: stale.has(name) }) };
  };
  const stations = Object.entries(table.pieces).map(([name, row]) => {
    const checks = Object.entries(table.pieces).filter(([other, r]) => other === name ? checkOf(r) : isCheck(r) && r.guards.includes(name)).map(([other]) => measure(other));
    const does = doesOf(table, inventory, name);
    return {
      name, folder: folders.get(name), kind: isCheck(row) ? 'check' : kindOf([row], keepsData(inventory, [name], kept)), ...(does && { does }), pure: row.pure === true,
      consumes: row.consumes, produces: row.produces, size: size[name],
      uses: [...new Set(row.imports.runtime.map(target))], launches: [...new Set(row.launches.map(target))],
      libraries: row.external.runtime.filter(name => !name.endsWith('/**')), programs: row.external.programs?.runtime ?? [],
      ...(isCheck(row) && { guards: row.guards, command: row.command }),
      checks, status: statusOf(checks), work: work[name] ?? [], functions: pinsOf(inventory, [name]).filter(pin => !pin.inner).length, promises: promisesOf(inventory, name).length,
      ...(inventory.databases?.[name] && { database: Object.keys(inventory.databases[name]) }), ...(kept[name] && { stores: kept[name].map(({ puts, takes, ...store }) => store) }),
      unseen: Boolean(row.dynamic), excused: table.exceptions.some(item => item.kind === 'dead-station' && item.piece === name),
    };
  });
  return { artifacts: table.artifacts, inputs: table.inputs, deliverables: table.deliverables, stations, wires: confirmedWires(table, inventory), problems: inventory.problems };
}

// One page of the owner's view: the boxes one folder step below FOLDER, the outside boxes they connect to, and the
// measured state of every box. `results` maps a check name to its last run; `stale` and `running` are sets of names.
// `expand` names folders unfolded in place: such a box is `expanded`, stands for the pieces owning that folder itself,
// and the folders one step below it are boxes naming it as their `parent`.
export function page(table, inventory, folder, { results = {}, stale = new Set(), running = new Set(), work = {}, expand = [] } = {}) {
  const { boxes, place, edges } = view(table, inventory, { focus: folder, depth: 1, neighbours: true, expand });
  // Confirmed: the consumer's public functions take the artifact's own type, which the producer defines or returns.
  const confirmed = new Set(confirmedWires(table, inventory).filter(wire => wire.confirmed && place.has(wire.from) && place.has(wire.to))
    .map(wire => [place.get(wire.from), place.get(wire.to), wire.artifact].join('\n')));
  const folders = pieceFolders(table), kept = keptBy(table, inventory);
  const here = box => [...place].filter(([, at]) => at === box).map(([name]) => name);
  const shown = boxes.filter(box => box.folder !== folder || here(folder).length);
  const ends = new Set(shown.map(box => box.folder));
  const inner = shown.filter(box => !box.outside);
  const ins = box => edges.filter(edge => edge.to === box && edge.from.startsWith('input:')).map(edge => edge.from.slice(6));
  const everyone = inner.length > 1 ? [...new Set(inner.flatMap(box => ins(box.folder)))].filter(name => inner.every(box => ins(box.folder).includes(name))) : [];
  const measure = name => {
    const result = results[name];
    return { name, safe: checkOf(table.pieces[name]).safe, running: running.has(name), ...(result && { result: result.result, at: result.at, stale: stale.has(name) }) };
  };
  return {
    folder,
    trail: ['.', ...segments(folder).map((_, i) => segments(folder).slice(0, i + 1).join('/'))].filter(step => step !== folder),
    everyone,
    ...(table.folders?.[folder] && { about: table.folders[folder] }),
    boxes: shown.map(({ folder: at, outside, open, expanded, parent }) => {
      const pieces = here(at);
      const checks = outside ? [] : Object.entries(table.pieces)
        .filter(([name, row]) => pieces.includes(name) ? checkOf(row) : isCheck(row) && row.guards.some(target => pieces.includes(target)))
        .map(([name]) => measure(name));
      const own = under(folder, at);
      const inside = own || expanded ? pieces : [...folders].filter(([, other]) => under(other, at)).map(([name]) => name);
      const blocks = inside.filter(name => !isCheck(table.pieces[name]));
      const rows = inside.map(name => table.pieces[name]);
      const runtime = rows.filter(row => !isCheck(row));
      // The one piece a box stands for, a check too: what it does is that piece's line.
      const one = blocks.length === 1 ? blocks[0] : !blocks.length && inside.length === 1 ? inside[0] : undefined;
      return {
        folder: at, outside, open, self: at === folder, own, pieces, ...(expanded && { expanded }), ...(parent && { parent }),
        kind: outside ? 'outside' : blocks.length > 1 ? 'module' : kindOf(rows, keepsData(inventory, blocks, kept)),
        paths: rows.flatMap(row => row.paths),
        uses: [...new Set(runtime.flatMap(row => row.external.runtime).filter(name => !name.endsWith('/**')))].sort(),
        programs: [...new Set(runtime.flatMap(row => row.external.programs?.runtime ?? []))].sort(),
        launches: [...new Set(runtime.flatMap(row => row.launches))].sort(),
        stations: inside.length,
        ...(blocks.length === 1 && inventory.databases?.[blocks[0]] && { database: Object.keys(inventory.databases[blocks[0]]) }),
        ...(!outside && blocks.some(name => kept[name]) && { stores: blocks.flatMap(name => kept[name] ?? []) }),
        blocks,
        // A folder of several parts says what each one does.
        ...(blocks.length > 1 && { parts: blocks.map(name => ({ name, does: doesOf(table, inventory, name) })) }),
        does: one ? doesOf(table, inventory, one) : at === folder ? undefined : table.folders?.[at],
        ...(one && !outside && { piece: one }),
        rust: blocks.filter(name => table.pieces[name].readers.includes('rust')).length,
        pure: blocks.filter(name => table.pieces[name].pure).length,
        ins: ins(at).filter(name => !everyone.includes(name)),
        outs: edges.filter(edge => edge.from === at && edge.to.startsWith('output:')).map(edge => edge.to.slice(7)),
        unseen: pieces.some(name => table.pieces[name].dynamic),
        excused: table.exceptions.some(item => item.kind === 'dead-station' && pieces.includes(item.piece)),
        checks,
        status: outside ? 'outside' : statusOf(checks),
        work: outside ? [] : joined(inside.flatMap(name => work[name] ?? [])),
      };
    }),
    arrows: edges.filter(edge => !edge.guard && ends.has(edge.from) && ends.has(edge.to))
      .map(({ from, to, labels }) => ({ from, to, labels, confirmed: labels.filter(label => confirmed.has([from, to, label].join('\n'))) })),
  };
}
