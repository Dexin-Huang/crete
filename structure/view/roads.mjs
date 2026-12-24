// The roads of the map: every pair of parts that touch, the data that passes between them, and how the code of one
// uses the other (imports, launches, database tables). Checks are left out: they touch everything they guard.
import { isCheck } from '../schema.mjs';
import { confirmedWires } from '../flows.mjs';
import { sizes } from './inside.mjs';

// Groups of parts that each reach every other by code use: none can be changed, tested or moved without the rest.
function loops(names, uses) {
  const index = new Map(), low = new Map(), stack = [], found = [];
  function visit(name) {
    index.set(name, index.size);
    low.set(name, index.get(name));
    stack.push(name);
    for (const next of uses.get(name) ?? []) {
      if (!index.has(next)) { visit(next); low.set(name, Math.min(low.get(name), low.get(next))); }
      else if (stack.includes(next)) low.set(name, Math.min(low.get(name), index.get(next)));
    }
    if (low.get(name) !== index.get(name)) return;
    const group = stack.splice(stack.indexOf(name));
    if (group.length > 1) found.push(group.sort());
  }
  for (const name of names) if (!index.has(name)) visit(name);
  return found;
}

export function roads(table, inventory, { piece, history = new Map() } = {}) {
  if (piece !== undefined && !table.pieces[piece]) throw new Error(`no piece named ${piece}`);
  const parts = Object.keys(table.pieces).filter(name => !isCheck(table.pieces[name]) && !table.pieces[name].testOnly);
  const pairs = new Map(), uses = new Map(parts.map(name => [name, new Set()]));
  const road = (a, b) => {
    const between = [a, b].sort(), key = between.join('\n');
    return pairs.get(key) ?? pairs.set(key, { between, data: [], uses: [] }).get(key);
  };
  for (const { from, to, artifact, confirmed } of confirmedWires(table, inventory)) {
    if (from !== to && uses.has(from) && uses.has(to)) road(from, to).data.push({ name: artifact, from, to, confirmed });
  }
  for (const { file, from, target, kind, phase, detail, how } of inventory.edges) {
    if (phase !== 'runtime' || !['import', 'launch', 'table'].includes(kind) || !uses.has(from) || !uses.has(target)) continue;
    uses.get(from).add(target);
    const { uses: list } = road(from, target);
    const use = list.find(item => item.from === from) ?? list[list.push({ from, to: target, files: [], launches: false, tables: [] }) - 1];
    if (!use.files.includes(file)) use.files.push(file);
    if (kind === 'launch') use.launches = true;
    if (kind === 'table') {
      const seen = use.tables.find(item => item.table === detail) ?? use.tables[use.tables.push({ table: detail, how: [] }) - 1];
      for (const each of how) if (!seen.how.includes(each)) seen.how.push(each);
    }
  }
  const size = sizes(table, inventory, history), lines = parts.reduce((sum, name) => sum + size[name].lines, 0);
  const all = [...pairs.values()], usedBy = name => parts.filter(other => uses.get(other).has(name));
  const [largest] = [...parts].sort((a, b) => size[b].lines - size[a].lines);
  return {
    shape: {
      parts: parts.length, roads: all.length, largest: { name: largest, share: lines ? Math.round(size[largest].lines / lines * 100) / 100 : 0 },
      // Roads the code uses with no data declared on them, and data declared between parts whose code never meets.
      unnamed: all.filter(item => !item.data.length).length, unused: all.filter(item => !item.uses.length).length,
      loops: loops(parts, uses),
    },
    parts: parts.filter(name => piece === undefined || name === piece).map(name => ({ name, lines: size[name].lines, uses: [...uses.get(name)].sort(), usedBy: usedBy(name) })),
    // The files are named for one part's roads; over the whole map their number is enough.
    roads: piece === undefined ? all.map(item => ({ ...item, uses: item.uses.map(use => ({ ...use, files: use.files.length })) })) : all.filter(item => item.between.includes(piece)),
  };
}
