import { view } from '../draw.mjs';
import { checkOf, isCheck } from '../schema.mjs';
import { ownersOf, pieceFolders } from '../folders.mjs';
import { confirmedWires } from '../flows.mjs';

const segments = folder => folder === '.' ? [] : folder.split('/');

// What kind of part a block is, from what the checker measured it uses: outside libraries and launched programs.
// A library's meaning is this fixed list; a block none of it applies to is a plain part, never a guess.
const SCREEN = /^(three|react|react-dom|@earendil-works\/pi-tui|ratatui|bevy|egui|eframe|@excalidraw\/excalidraw|pixi\.js|wgpu|winit)(\/|$)/;
const MODEL = /^(@earendil-works\/pi-ai|@anthropic-ai\/sdk|openai|@google\/genai|async-openai)(\/|$)/;
const SERVICE = /^(axum|hyper|actix-web|warp|express|fastify|koa|ws)(\/|$)/;
const STORAGE = /^(rusqlite|sqlx|diesel|sea-orm|redb|sled|rocksdb|heed|lmdb|tokio-postgres|postgres|mongodb|redis|ioredis|duckdb|better-sqlite3|sqlite3|node:sqlite|pg|mysql2|@prisma\/client|drizzle-orm|knex|level)(\/|$)/;
export function kindOf(rows) {
  const blocks = rows.filter(row => !isCheck(row));
  if (!blocks.length) return rows.length ? 'check' : 'part';
  const uses = blocks.flatMap(row => row.external.runtime);
  if (uses.some(name => SCREEN.test(name))) return 'screen';
  if (uses.some(name => MODEL.test(name))) return 'model';
  if (uses.some(name => SERVICE.test(name))) return 'service';
  if (uses.some(name => STORAGE.test(name))) return 'storage';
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

// One chip's data sheet: what it is, the data it takes and gives, and the functions the code of other pieces can call
// (`functions`), apart from those only its own files use (`inner`).
export function api(table, inventory, name) {
  const row = table.pieces[name];
  if (!row) throw new Error(`no piece named ${name}`);
  const pins = pinsOf(inventory, [name]);
  return {
    name, folder: pieceFolders(table).get(name), kind: isCheck(row) ? 'check' : kindOf([row]), does: doesOf(table, inventory, name),
    consumes: row.consumes, produces: row.produces,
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
export function map(table, inventory, { results = {}, stale = new Set(), running = new Set(), work = {} } = {}) {
  const folders = pieceFolders(table);
  const measure = name => {
    const result = results[name];
    return { name, safe: checkOf(table.pieces[name]).safe, running: running.has(name), ...(result && { result: result.result, at: result.at, stale: stale.has(name) }) };
  };
  const stations = Object.entries(table.pieces).map(([name, row]) => {
    const checks = Object.entries(table.pieces).filter(([other, r]) => other === name ? checkOf(r) : isCheck(r) && r.guards.includes(name)).map(([other]) => measure(other));
    const does = doesOf(table, inventory, name);
    return {
      name, folder: folders.get(name), kind: isCheck(row) ? 'check' : kindOf([row]), ...(does && { does }), pure: row.pure === true,
      consumes: row.consumes, produces: row.produces,
      uses: [...new Set(row.imports.runtime.map(target))], launches: [...new Set(row.launches.map(target))],
      libraries: row.external.runtime.filter(name => !name.endsWith('/**')), programs: row.external.programs?.runtime ?? [],
      ...(isCheck(row) && { guards: row.guards, command: row.command }),
      checks, status: statusOf(checks), work: work[name] ?? [], pins: pinsOf(inventory, [name]),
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
  // A wire is confirmed when the consumer's public functions take a type the producer defines (structure's rule).
  const confirmed = new Set(confirmedWires(table, inventory).filter(wire => wire.confirmed && place.has(wire.from) && place.has(wire.to))
    .map(wire => [place.get(wire.from), place.get(wire.to), wire.artifact].join('\n')));
  const folders = pieceFolders(table);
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
        kind: outside ? 'outside' : blocks.length > 1 ? 'module' : kindOf(rows),
        paths: rows.flatMap(row => row.paths),
        uses: [...new Set(runtime.flatMap(row => row.external.runtime).filter(name => !name.endsWith('/**')))].sort(),
        programs: [...new Set(runtime.flatMap(row => row.external.programs?.runtime ?? []))].sort(),
        launches: [...new Set(runtime.flatMap(row => row.launches))].sort(),
        stations: inside.length,
        blocks,
        // A folder of several parts says what each one does.
        ...(blocks.length > 1 && { parts: blocks.map(name => ({ name, does: doesOf(table, inventory, name) })) }),
        does: one && doesOf(table, inventory, one),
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
