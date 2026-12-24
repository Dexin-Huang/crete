import { isCheck } from './schema.mjs';
import { pieceFolders } from './folders.mjs';

export const START = '<!-- factory:begin -->';
export const END = '<!-- factory:end -->';
const label = value => String(value).replaceAll('&', '&amp;').replaceAll('"', '#quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const segments = folder => folder === '.' ? [] : folder.split('/');
const parentOf = folder => folder.includes('/') ? folder.slice(0, folder.lastIndexOf('/')) : '.';

// The folder view both renderers draw: which folders are boxes, where each piece rolls up, and the edges between
// boxes. Edge endpoints are folders or `input:NAME` / `output:NAME` (folders cannot contain a colon).
// With `neighbours`, a focused view also shows every outside piece connected to the focus subtree, rolled up to the
// folder beside the focus where their paths split (or to the piece's own folder when it contains the focus).
// `expand` names folders unfolded in place: the folders one step below such a folder are boxes too (`parent` names
// it), and the folder itself stays as the box of the pieces that own it.
export function view(table, inventory, { level = 1, focus, depth = 1, neighbours = false, expand = [] } = {}) {
  if (!Number.isSafeInteger(level) || level < 1) throw new Error('level must be a positive integer');
  if (!Number.isSafeInteger(depth) || depth < 0) throw new Error('depth must be a nonnegative integer');
  const folders = pieceFolders(table);
  const tracked = new Set(['.', ...inventory.directories]);
  const tree = new Set(['.']);
  for (const folder of folders.values()) {
    if (!tracked.has(folder)) throw new Error(`piece folder is not tracked: ${folder}`);
    for (let n = 1; n <= segments(folder).length; n++) tree.add(segments(folder).slice(0, n).join('/'));
  }
  if (focus !== undefined && !tree.has(focus)) throw new Error(`unknown folder in the piece tree: ${focus}`);
  const limit = focus === undefined ? level : segments(focus).length + depth;
  const inside = folder => focus === undefined || focus === '.' || folder === focus || folder.startsWith(focus + '/');
  const unfolded = new Set(expand);
  const ancestor = folder => {
    if (folder === '.' || limit === 0) return '.';
    const own = segments(folder);
    let n = Math.min(limit, own.length);
    while (n < own.length && unfolded.has(own.slice(0, n).join('/'))) n++;
    return own.slice(0, n).join('/');
  };
  const beside = folder => {
    const own = segments(folder), at = segments(focus);
    let common = 0;
    while (common < own.length && own[common] === at[common]) common++;
    return common === own.length ? folder : own.slice(0, common + 1).join('/');
  };
  const place = new Map();
  for (const [name, folder] of folders) {
    if (inside(folder)) place.set(name, ancestor(folder));
    else if (neighbours && focus !== undefined) place.set(name, beside(folder));
  }
  const within = name => inside(folders.get(name));
  const pieces = Object.entries(table.pieces).filter(([name]) => place.has(name));
  const visible = [...tree].filter(folder => inside(folder) && ancestor(folder) === folder && (folder !== '.' || focus === '.' || [...folders.values()].includes('.'))).sort();
  const inputs = table.inputs.filter(artifact => pieces.some(([name, row]) => within(name) && row.consumes.includes(artifact)));
  const outputs = table.deliverables.filter(artifact => pieces.some(([name, row]) => within(name) && row.produces.includes(artifact)));
  const edges = new Map();
  function edge(from, to, text, guard = false) {
    if (from === to) return;
    const key = `${from}\n${to}\n${guard}`;
    if (!edges.has(key)) edges.set(key, { from, to, guard, labels: new Set() });
    edges.get(key).labels.add(text);
  }
  const touches = (a, b) => place.has(a) && place.has(b) && (within(a) || within(b));
  for (const artifact of Object.keys(table.artifacts)) {
    const producers = pieces.filter(([, row]) => row.produces.includes(artifact));
    const consumers = pieces.filter(([, row]) => row.consumes.includes(artifact));
    for (const [from] of producers) for (const [to] of consumers) if (touches(from, to)) edge(place.get(from), place.get(to), artifact);
  }
  for (const { from, target, kind } of inventory.edges) {
    if (touches(from, target) && ['import', 'relative-import', 'package-subpath', 'launch', 'table'].includes(kind)) {
      edge(place.get(from), place.get(target), kind === 'launch' ? 'launch' : kind === 'table' ? 'database' : 'import');
    }
  }
  for (const [name, row] of pieces) {
    if (within(name)) {
      for (const artifact of inputs) if (row.consumes.includes(artifact)) edge(`input:${artifact}`, place.get(name), artifact);
      for (const artifact of outputs) if (row.produces.includes(artifact)) edge(place.get(name), `output:${artifact}`, artifact);
    }
    if (isCheck(row)) for (const target of row.guards) if (touches(name, target)) edge(place.get(name), place.get(target), name, true);
  }
  const ends = new Set([...edges.values()].flatMap(item => [item.from, item.to]));
  const outside = [...new Set(pieces.filter(([name]) => !within(name)).map(([name]) => place.get(name)))].filter(folder => ends.has(folder)).sort();
  const opens = folder => [...tree].some(other => other !== folder && parentOf(other) === folder);
  return {
    boxes: [
      ...visible.map(folder => ({ folder, outside: false, open: opens(folder), ...(unfolded.has(folder) && opens(folder) && { expanded: true }), ...(segments(folder).length > limit && { parent: parentOf(folder) }) })),
      ...outside.map(folder => ({ folder, outside: true, open: opens(folder) })),
    ],
    place, inputs, outputs,
    edges: [...edges.values()].map(item => ({ ...item, labels: [...item.labels] })),
  };
}

export function draw(table, inventory, options = {}) {
  const { boxes, place, inputs, outputs, edges } = view(table, inventory, { ...options, neighbours: false });
  const ids = new Map(boxes.map(({ folder }, i) => [folder, `folder${i}`]));
  for (const name of inputs) ids.set(`input:${name}`, `input${table.inputs.indexOf(name)}`);
  for (const name of outputs) ids.set(`output:${name}`, `output${table.deliverables.indexOf(name)}`);
  const pieces = Object.entries(table.pieces).filter(([name]) => place.has(name));
  const dynamism = folder => pieces.filter(([name]) => place.get(name) === folder).flatMap(([name, row]) =>
    Object.keys(row.dynamic ?? {}).map(phase => `${name}: ${phase} dynamic (unseen operations)`));
  const lines = ['flowchart LR'];
  if (inputs.length) {
    lines.push('  subgraph outside_inputs["Outside inputs"]', '    direction TB');
    for (const name of inputs) lines.push(`    ${ids.get(`input:${name}`)}(["${label(name)}"])`);
    lines.push('  end');
  }
  function node(folder, indent) {
    const children = boxes.filter(child => child.folder !== folder && parentOf(child.folder) === folder);
    const title = [folder, ...dynamism(folder)].map(label).join('<br/>');
    if (children.length) {
      lines.push(`${indent}subgraph ${ids.get(folder)}["${title}"]`, `${indent}  direction TB`);
      for (const child of children) node(child.folder, indent + '  ');
      lines.push(`${indent}end`);
    } else lines.push(`${indent}${ids.get(folder)}["${title}"]`);
  }
  for (const { folder } of boxes.filter(({ folder }) => folder === '.' || !ids.has(parentOf(folder)))) node(folder, '  ');
  if (outputs.length) {
    lines.push('  subgraph outside_outputs["Deliverables"]', '    direction TB');
    for (const name of outputs) lines.push(`    ${ids.get(`output:${name}`)}(["${label(name)}"])`);
    lines.push('  end');
  }
  for (const { from, to, guard, labels } of edges) {
    const text = (guard ? 'guards: ' : '') + labels.join(', ');
    lines.push(`  ${ids.get(from)} ${guard ? '-.->' : '-->'}|"${label(text)}"| ${ids.get(to)}`);
  }
  const excepted = [...new Set(table.exceptions.filter(item => item.kind === 'dead-station' && place.has(item.piece)).map(item => ids.get(place.get(item.piece))))];
  if (excepted.length) lines.push('  classDef excepted fill:#fff4df,stroke:#a66b00,stroke-dasharray:5 5', `  class ${excepted.join(',')} excepted`);
  for (const phase of ['test', 'runtime']) {
    const stations = [...new Set(pieces.filter(([, row]) => row.dynamic?.[phase]).map(([name]) => ids.get(place.get(name))))];
    if (stations.length) {
      lines.push(phase === 'runtime'
        ? '  classDef dynamicRuntime fill:#ffe0e0,stroke:#b00020,stroke-width:3px,stroke-dasharray:none'
        : '  classDef dynamicTest fill:#fff4df,stroke:#a66b00,stroke-dasharray:5 5');
      lines.push(`  class ${stations.join(',')} dynamic${phase === 'runtime' ? 'Runtime' : 'Test'}`);
    }
  }
  return lines.join('\n') + '\n';
}

export function diagramBlock(table, inventory, options) {
  return `${START}\n\n\`\`\`mermaid\n${draw(table, inventory, options)}\`\`\`\n\n${END}`;
}

export function checkDiagram(document, table, inventory, options) {
  const start = document.indexOf(START), end = document.indexOf(END);
  if (start < 0 || end < start || document.indexOf(START, start + START.length) >= 0 || document.indexOf(END, end + END.length) >= 0) {
    return 'expected exactly one ordered pair of factory markers';
  }
  if (document.slice(start, end + END.length) !== diagramBlock(table, inventory, options)) return 'diagram is out of date; regenerate with draw';
}
