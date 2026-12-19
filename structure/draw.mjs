import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { isCheck } from './flows.mjs';
import { pieceFolders } from './folders.mjs';
import { readLegacyTable } from './legacy.mjs';
import { validateTable } from './schema.mjs';
import { scan } from './scan.mjs';

export const START = '<!-- factory:begin -->';
export const END = '<!-- factory:end -->';
const label = value => String(value).replaceAll('&', '&amp;').replaceAll('"', '#quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

export function draw(table, inventory, { level = 1, focus, depth = 1 } = {}) {
  if (!Number.isSafeInteger(level) || level < 1) throw new Error('level must be a positive integer');
  if (!Number.isSafeInteger(depth) || depth < 0) throw new Error('depth must be a nonnegative integer');
  const folders = pieceFolders(table);
  const tracked = new Set(['.', ...inventory.directories]);
  const tree = new Set(['.']);
  for (const folder of folders.values()) {
    if (!tracked.has(folder)) throw new Error(`piece folder is not tracked: ${folder}`);
    if (folder !== '.') for (let n = 1; n <= folder.split('/').length; n++) tree.add(folder.split('/').slice(0, n).join('/'));
  }
  if (focus !== undefined && !tree.has(focus)) throw new Error(`unknown folder in the piece tree: ${focus}`);
  const folderDepth = folder => folder === '.' ? 0 : folder.split('/').length;
  const limit = focus === undefined ? level : folderDepth(focus) + depth;
  const inside = folder => focus === undefined || focus === '.' || folder === focus || folder.startsWith(focus + '/');
  const pieces = Object.entries(table.pieces).filter(([name]) => inside(folders.get(name)));
  const ancestor = folder => folder === '.' || limit === 0 ? '.' : folder.split('/').slice(0, limit).join('/');
  const visible = [...tree].filter(folder => inside(folder) && folderDepth(folder) <= limit && (folder !== '.' || focus === '.' || [...folders.values()].includes('.'))).sort();
  const ids = new Map(visible.map((folder, i) => [folder, `folder${i}`]));
  const station = name => ids.get(ancestor(folders.get(name)));
  const selected = new Set(pieces.map(([name]) => name));
  const inputs = table.inputs.filter(artifact => pieces.some(([, row]) => row.consumes.includes(artifact)));
  const outputs = table.deliverables.filter(artifact => pieces.some(([, row]) => row.produces.includes(artifact)));
  const lines = ['flowchart LR'];
  if (inputs.length) {
    lines.push('  subgraph outside_inputs["Outside inputs"]', '    direction TB');
    for (const name of inputs) lines.push(`    input${table.inputs.indexOf(name)}(["${label(name)}"])`);
    lines.push('  end');
  }
  const parent = folder => folder.includes('/') ? folder.slice(0, folder.lastIndexOf('/')) : '.';
  function node(folder, indent) {
    const children = visible.filter(child => child !== folder && parent(child) === folder);
    const id = ids.get(folder);
    if (children.length) {
      lines.push(`${indent}subgraph ${id}["${label(folder)}"]`, `${indent}  direction TB`);
      for (const child of children) node(child, indent + '  ');
      lines.push(`${indent}end`);
    } else lines.push(`${indent}${id}["${label(folder)}"]`);
  }
  for (const folder of visible.filter(folder => folder === '.' || !ids.has(parent(folder)))) node(folder, '  ');
  if (outputs.length) {
    lines.push('  subgraph outside_outputs["Deliverables"]', '    direction TB');
    for (const name of outputs) lines.push(`    output${table.deliverables.indexOf(name)}(["${label(name)}"])`);
    lines.push('  end');
  }
  const edges = new Map();
  function edge(from, to, text, guard = false) {
    if (from === to) return;
    const key = `${from}:${to}:${guard}`;
    if (!edges.has(key)) edges.set(key, { from, to, guard, labels: new Set() });
    edges.get(key).labels.add(text);
  }
  for (const artifact of Object.keys(table.artifacts)) {
    const producers = pieces.filter(([, row]) => row.produces.includes(artifact));
    const consumers = pieces.filter(([, row]) => row.consumes.includes(artifact));
    for (const [from] of producers) for (const [to] of consumers) edge(station(from), station(to), artifact);
  }
  for (const { from, target, kind } of inventory.edges) {
    if (selected.has(from) && selected.has(target) && ['import', 'relative-import', 'package-subpath', 'launch'].includes(kind)) {
      edge(station(from), station(target), kind === 'launch' ? 'launch' : 'import');
    }
  }
  for (const [name, row] of pieces) {
    for (const artifact of inputs) if (row.consumes.includes(artifact)) edge(`input${table.inputs.indexOf(artifact)}`, station(name), artifact);
    for (const artifact of outputs) if (row.produces.includes(artifact)) edge(station(name), `output${table.deliverables.indexOf(artifact)}`, artifact);
    if (isCheck(row)) for (const target of row.guards) if (selected.has(target)) edge(station(name), station(target), name, true);
  }
  for (const { from, to, guard, labels } of edges.values()) {
    const text = (guard ? 'guards: ' : '') + [...labels].join(', ');
    lines.push(`  ${from} ${guard ? '-.->' : '-->'}|"${label(text)}"| ${to}`);
  }
  const excepted = [...new Set(table.exceptions.filter(item => item.kind === 'dead-station' && selected.has(item.piece)).map(item => station(item.piece)))];
  if (excepted.length) lines.push('  classDef excepted fill:#fff4df,stroke:#a66b00,stroke-dasharray:5 5', `  class ${excepted.join(',')} excepted`);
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

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { values } = parseArgs({ options: { level: { type: 'string' }, focus: { type: 'string' }, depth: { type: 'string' }, check: { type: 'string' } } });
    const options = { level: values.level === undefined ? 1 : Number(values.level), focus: values.focus, depth: values.depth === undefined ? 1 : Number(values.depth) };
    const table = readLegacyTable(process.cwd());
    const problems = validateTable(table);
    if (problems.length) { console.error(problems.join('\n')); process.exitCode = 1; }
    else {
      const inventory = scan(process.cwd(), table);
      if (values.check !== undefined) {
        const problem = checkDiagram(readFileSync(values.check, 'utf8'), table, inventory, options);
        if (problem) { console.error(`${values.check}: ${problem}`); process.exitCode = 1; }
      } else process.stdout.write(draw(table, inventory, options));
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}
