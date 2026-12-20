import { view } from '../draw.mjs';
import { isCheck } from '../schema.mjs';
import { ownersOf, pieceFolders } from '../folders.mjs';

const segments = folder => folder === '.' ? [] : folder.split('/');
const under = (folder, top) => top === '.' || folder === top || folder.startsWith(top + '/');

// A check's last result no longer speaks for the code when its command changed, or when a commit since then changed
// a file owned by the check or by a piece it guards.
export function isStale(table, name, result, changed) {
  const row = table.pieces[name];
  if (result.command !== row.command) return true;
  const concerned = new Set([name, ...row.guards]);
  const folders = pieceFolders(table);
  return changed.some(file => ownersOf(file, folders).some(owner => concerned.has(owner)));
}

// One page of the owner's view: the boxes one folder step below FOLDER, the outside boxes they connect to, and the
// measured state of every box. `results` maps a check name to its last run; `stale` and `running` are sets of names.
export function page(table, inventory, folder, { results = {}, stale = new Set(), running = new Set() } = {}) {
  const { boxes, place, edges } = view(table, inventory, { focus: folder, depth: 1, neighbours: true });
  const folders = pieceFolders(table);
  const here = box => [...place].filter(([, at]) => at === box).map(([name]) => name);
  const shown = boxes.filter(box => box.folder !== folder || here(folder).length);
  const ends = new Set(shown.map(box => box.folder));
  const inner = shown.filter(box => !box.outside);
  const ins = box => edges.filter(edge => edge.to === box && edge.from.startsWith('input:')).map(edge => edge.from.slice(6));
  const everyone = inner.length > 1 ? [...new Set(inner.flatMap(box => ins(box.folder)))].filter(name => inner.every(box => ins(box.folder).includes(name))) : [];
  const measure = name => {
    const row = table.pieces[name], result = results[name];
    return { name, safe: row.safe === true, running: running.has(name), ...(result && { result: result.result, at: result.at, stale: stale.has(name) }) };
  };
  return {
    folder,
    trail: ['.', ...segments(folder).map((_, i) => segments(folder).slice(0, i + 1).join('/'))].filter(step => step !== folder),
    everyone,
    boxes: shown.map(({ folder: at, outside, open }) => {
      const pieces = here(at);
      const checks = outside ? [] : Object.entries(table.pieces)
        .filter(([name, row]) => isCheck(row) && (pieces.includes(name) || row.guards.some(target => pieces.includes(target))))
        .map(([name]) => measure(name));
      const results = checks.filter(check => check.result);
      const own = under(folder, at);
      const inside = own ? pieces : [...folders].filter(([, other]) => under(other, at)).map(([name]) => name);
      const blocks = inside.filter(name => !isCheck(table.pieces[name]));
      return {
        folder: at, outside, open, self: at === folder, own, pieces,
        stations: inside.length,
        does: pieces.length === 1 && (own || !open) ? table.pieces[pieces[0]].does : undefined,
        rust: blocks.filter(name => table.pieces[name].readers.includes('rust')).length,
        pure: blocks.filter(name => table.pieces[name].pure).length,
        ins: ins(at).filter(name => !everyone.includes(name)),
        outs: edges.filter(edge => edge.from === at && edge.to.startsWith('output:')).map(edge => edge.to.slice(7)),
        unseen: pieces.some(name => table.pieces[name].dynamic),
        excused: table.exceptions.some(item => item.kind === 'dead-station' && pieces.includes(item.piece)),
        checks,
        status: outside ? 'outside'
          : !checks.length ? 'unwatched'
          : results.some(check => check.result !== 'passed') ? 'failed'
          : results.length === checks.length ? 'passed' : 'unmeasured',
      };
    }),
    arrows: edges.filter(edge => !edge.guard && ends.has(edge.from) && ends.has(edge.to)).map(({ from, to, labels }) => ({ from, to, labels })),
  };
}
