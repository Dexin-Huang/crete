// Browser side of the owner's view, drawn like his whiteboard: a white, hand-drawn Excalidraw page with plain boxes,
// folders as frames listing the parts inside, and arrows in the direction data flows, named for the data. A folder
// unfolds in place into a frame around its own boxes. ELK places the boxes; the page decides nothing about state,
// which comes from the server. The side panel is the key until a chip is picked, then that chip's data sheet and API.
import React from 'react';
import { createRoot } from 'react-dom/client';
import { Excalidraw, convertToExcalidrawElements, viewportCoordsToSceneCoords } from 'https://esm.sh/@excalidraw/excalidraw@0.18.0?external=react,react-dom';
import ELK from 'https://esm.sh/elkjs@0.9.3/lib/elk.bundled.js';

const elk = new ELK();
const $ = id => document.getElementById(id);
const detail = $('detail');
let api, data, placed, layoutKey, traced, picked, sheet, typed;

// Fill = measured checks, in Excalidraw's own palette. Ink is the whiteboard's.
const INK = '#1e1e1e', GREY = '#868e96', TRACE = '#e8590c', PICK = '#1971c2', WORK = '#9c36b5', PLAN = '#0c8599', GONE = '#e03131';
const FILL = { passed: '#b2f2bb', failed: '#ffc9c9', unmeasured: '#e9ecef', unwatched: '#ffffff', planned: '#ffffff', outside: 'transparent' };
const KIND = {
  module: 'folder', logic: 'pure logic', programs: 'runs programs', model: 'calls an AI model', screen: 'draws a screen',
  service: 'serves the network', storage: 'database / storage', check: 'check', part: 'part', outside: 'outside this folder',
};
// Below this scale a page's words cannot be read as it opens: it is drawn without the names on its arrows.
const CROWDED = 0.6;
const FONT = 5, SIZE = 20, SMALL = 18, CHAR = 0.56, BOX = 250, ROW = 36, SHOWN = 8, PORT = 26;
const codeLabel = label => ['import', 'launch', 'database'].includes(label);
const unique = list => [...new Set(list)];
const param = name => new URLSearchParams(location.search).get(name);
const folderParam = () => param('folder') ?? '.';
// Folders unfolded in place, kept in the address (`open=a,b`) so a page can be shared as it is drawn.
const unfolded = () => (param('open') ?? '').split(',').filter(Boolean);
const groupId = folder => 'group:' + folder;
const leaf = folder => folder.split('/').at(-1);
const textWidth = (text, size) => text.length * size * CHAR;
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const short = names => names.length > 2 ? `${names.slice(0, 2).join(', ')} +${names.length - 2}` : names.join(', ');

function ago(time) {
  const s = (Date.now() - time) / 1000;
  return s < 90 ? 'just now' : s < 5400 ? `${Math.round(s / 60)} min ago` : s < 129600 ? `${Math.round(s / 3600)} h ago` : `${Math.round(s / 86400)} days ago`;
}

// One line per piece of work on a box: who (the workspace's branch) and, when the gate has it, what the gate did.
function workLine(entry) {
  if (entry.gate?.waiting) return `⏳ at the gate: ${entry.name}`;
  if (entry.gate?.state === 'rejected') return `✗ gate refused: ${entry.name}`;
  if (entry.gate?.state === 'stale') return `↻ main moved, land again: ${entry.name}`;
  return `⚒ ${entry.name}`;
}

function title(box) {
  const where = box.folder === '.' ? data.repo : box.folder;
  return box.self ? "this folder's own files" : box.expanded ? leaf(where) + "'s own files" : box.own ? where + "'s own files" : box.outside ? where : leaf(box.folder);
}
const groupTitle = box => `${box.folder === '.' ? data.repo : leaf(box.folder)}   (double-click here to fold)`;

function wrap(text, size, room, most = 3) {
  const lines = [];
  for (const word of text.split(' ')) {
    const last = lines.at(-1);
    if (last !== undefined && textWidth(last + ' ' + word, size) <= room) lines[lines.length - 1] = last + ' ' + word;
    else lines.push(word);
  }
  return lines.length > most ? [...lines.slice(0, most - 1), lines[most - 1] + '…'] : lines;
}

// A folder of several parts lists them, unless the table says what the folder is: then the box says that.
const listed = box => box.kind === 'module' && !box.does;

// What a box says: its name, then what it does. A check, drawn as a diamond with little room, says its name only (what
// it does is in the panel).
function words(box) {
  const mark = box.proposed ? ['(proposed)'] : box.removed ? ['(to be removed)'] : [];
  if (box.kind === 'check') return [...wrap(title(box), SMALL, BOX * 0.55), ...mark].join('\n');
  if (box.outside || listed(box)) return [title(box), ...mark].join('\n');
  if (box.kind === 'module') return [`${title(box)}  (${box.blocks.length} parts)`, ...wrap(box.does, SMALL, BOX * 1.4 - 30, 5), ...mark].join('\n');
  const kept = [box.database && plural(box.database.length, 'table'), box.stores && plural(box.stores.length, 'store')].filter(Boolean).join(', ');
  if (kept) return [title(box), ...wrap(box.does ?? '', SMALL, BOX - 30), `keeps ${kept}`, ...mark].join('\n');
  return [title(box), ...wrap(box.does ?? '(what it does: not written yet)', SMALL, BOX - 30), ...mark].join('\n');
}

// The shape says what a box is: a part that keeps data is an ellipse, a check a diamond, any other part a rectangle.
// The round ones need more room for the same words.
const shapeOf = box => box.outside || box.kind === 'module' ? 'rectangle' : box.kind === 'storage' ? 'ellipse' : box.kind === 'check' ? 'diamond' : 'rectangle';
const ROOM = { rectangle: [1, 1], ellipse: [1.3, 1.7], diamond: [1.15, 2] };

function size(box) {
  if (listed(box)) return { width: BOX, height: 48 + (Math.min(box.blocks.length, SHOWN) + (box.blocks.length > SHOWN ? 1 : 0)) * ROW };
  const [wide, tall] = ROOM[shapeOf(box)];
  return { width: BOX * (box.kind === 'module' ? 1.4 : wide), height: Math.max(56, 22 + words(box).split('\n').length * SMALL * 1.35) * tall };
}

// Outside inputs, and deliverables, that touch exactly the same boxes share one node and its wires.
function ports() {
  return ['in', 'out'].flatMap(side => {
    const touching = new Map();
    for (const box of data.boxes) for (const name of side === 'in' ? box.ins : box.outs) touching.set(name, [...touching.get(name) ?? [], box.folder]);
    return [...Map.groupBy(touching.keys(), name => touching.get(name).join('\n'))].map(([, names]) => ({ id: `${side}:${names.join(',')}`, side, names, boxes: touching.get(names[0]) }));
  });
}

// A folder unfolded in place is a frame (`group`) around the boxes one step below it; the pieces that own the folder
// itself are one more box inside it.
function nodes() {
  const out = [];
  for (const box of data.boxes) {
    const parent = box.parent && groupId(box.parent);
    if (!box.expanded) { out.push({ id: box.folder, box, parent, ...size(box) }); continue; }
    out.push({ id: groupId(box.folder), group: box, parent });
    if (box.pieces.length) out.push({ id: box.folder, box, parent: groupId(box.folder), ...size(box) });
  }
  const ids = new Set(out.map(node => node.id));
  for (const node of out) if (!ids.has(node.parent)) node.parent = undefined;
  for (const { id, side, names } of ports()) out.push({ id, side, names, width: Math.max(...names.map(name => textWidth(name, SMALL))) + 28, height: 8 + names.length * PORT });
  return out;
}

// Wires: an outside input to each box reading it, each box to its deliverables, and one wire per pair of boxes
// carrying named data. Code use without named data is listed in the panel, not drawn.
function wires() {
  const out = [];
  const proposed = new Set(data.boxes.filter(box => box.proposed).map(box => box.folder));
  for (const { id, side, names, boxes } of ports()) for (const folder of boxes) out.push({ ...(side === 'in' ? { from: id, to: folder } : { from: folder, to: id }), names, port: true, proposed: proposed.has(folder) });
  for (const { from, to, labels, confirmed, proposed = [] } of data.arrows) {
    const names = labels.filter(label => !codeLabel(label));
    if (names.length) out.push({ from, to, names, confirmed: names.every(name => confirmed.includes(name)), proposed: names.some(name => proposed.includes(name)), plan: names.filter(name => proposed.includes(name)) });
  }
  return out;
}

// The same wires with no names, a wire each way between two boxes as one with two heads: what a crowded page shows until
// something on it is clicked.
function calm(edges) {
  const out = [];
  for (const edge of edges) {
    const back = !edge.port && out.find(other => !other.port && other.from === edge.to && other.to === edge.from);
    if (back) Object.assign(back, { both: true, names: unique([...back.names, ...edge.names]), confirmed: back.confirmed && edge.confirmed, proposed: back.proposed || edge.proposed, plan: unique([...back.plan, ...edge.plan]) });
    else out.push({ ...edge });
  }
  return out;
}

async function layOut() {
  const list = nodes();
  let edges = wires();
  const key = JSON.stringify([data.folder, list.map(node => [node.id, node.parent, node.width, node.height]), edges.map(edge => [edge.from, edge.to, edge.names])]);
  if (key === layoutKey) {
    const fresh = new Map(data.boxes.map(box => [box.folder, box]));
    placed.nodes.forEach(node => { if (node.box) node.box = fresh.get(node.box.folder); if (node.group) node.group = fresh.get(node.group.folder); });
    return;
  }
  layoutKey = key;
  const child = node => node.group ? {
    id: node.id, children: list.filter(other => other.parent === node.id).map(child),
    layoutOptions: { 'elk.padding': '[top=50,left=22,bottom=22,right=22]', 'elk.nodeSize.constraints': 'MINIMUM_SIZE', 'elk.nodeSize.minimum': `(${Math.round(textWidth(groupTitle(node.group), SIZE)) + 40},72)` },
  } : {
    id: node.id, width: node.width, height: node.height, ...(node.side && { layoutOptions: { 'elk.layered.layering.layerConstraint': node.side === 'in' ? 'FIRST' : 'LAST' } }),
  };
  // Wires that cross a frame are routed in straight runs with corners: ELK's curves do not hold across frames.
  const framed = list.some(node => node.group);
  const arrange = (direction, named = true) => elk.layout({
    id: 'page',
    layoutOptions: {
      'elk.algorithm': 'layered', 'elk.direction': direction, 'elk.edgeRouting': framed ? 'ORTHOGONAL' : 'SPLINES', 'elk.hierarchyHandling': 'INCLUDE_CHILDREN',
      'elk.layered.spacing.nodeNodeBetweenLayers': '46', 'elk.spacing.nodeNode': named ? '40' : '24', 'elk.spacing.edgeEdge': named ? '14' : '8',
      ...(!named && { 'elk.layered.spacing.edgeEdgeBetweenLayers': '6', 'elk.layered.spacing.edgeNodeBetweenLayers': '10', 'elk.spacing.edgeNode': '10' }),
      'elk.layered.nodePlacement.strategy': 'NETWORK_SIMPLEX', 'elk.edgeLabels.inline': 'true',
    },
    children: list.filter(node => !node.parent).map(child),
    edges: edges.map((edge, i) => ({
      id: 'e' + i, sources: [edge.from], targets: [edge.to],
      labels: edge.port || !named ? [] : [{ text: short(edge.names), width: textWidth(short(edge.names), 13) + 8, height: 18 }],
    })),
  });
  // Left to right is the reading order, unless a long chain of boxes would shrink it well below what top to bottom shows.
  const canvas = $('canvas').getBoundingClientRect();
  const scale = drawing => Math.min(canvas.width / drawing.width, canvas.height / drawing.height, 1);
  let across = await arrange('RIGHT'), tall = scale(across) < CROWDED ? await arrange('DOWN') : across;
  const crowded = Math.max(scale(across), scale(tall)) < CROWDED;
  if (crowded) {
    edges = calm(edges);
    [across, tall] = [await arrange('RIGHT', false), await arrange('DOWN', false)];
  }
  const down = scale(tall) > scale(across) * 1.25, graph = down ? tall : across;
  // ELK places a box relative to the frame around it, and a wire relative to the frame it names as its container.
  const at = new Map(), origin = new Map([['page', { x: 0, y: 0 }]]);
  const walk = (children, dx, dy, depth) => {
    for (const item of children) {
      const x = dx + item.x, y = dy + item.y;
      origin.set(item.id, { x, y });
      at.set(item.id, { ...list.find(node => node.id === item.id), x, y, width: item.width, height: item.height, depth });
      if (item.children) walk(item.children, x, y, depth + 1);
    }
  };
  walk(graph.children, 0, 0, 0);
  const drawn = new Map(graph.edges.map(edge => [edge.id, edge]));
  placed = {
    nodes: at, framed, down, crowded,
    edges: edges.flatMap((edge, i) => {
      const line = drawn.get('e' + i);
      if (!line?.sections?.length) return [];
      const { x, y } = origin.get(line.container) ?? origin.get('page');
      const move = point => ({ ...point, x: point.x + x, y: point.y + y });
      const points = line.sections.flatMap(({ startPoint, bendPoints = [], endPoint }) => [startPoint, ...bendPoints, endPoint]).map(move);
      return [{ ...edge, points, label: line.labels?.[0] && move(line.labels[0]) }];
    }),
  };
}

// Focus: following a piece of data lights its wires; picking a box lights the box and every wire in or out of it;
// picking an unfolded folder's frame lights every wire of the boxes inside it. Everything else goes faint.
const focused = () => traced || picked;
const inside = (id, frame) => {
  for (let node = placed.nodes.get(id); node?.parent; node = placed.nodes.get(node.parent)) if (node.parent === frame) return true;
  return false;
};
const ends = (edge, id) => edge.from === id || edge.to === id || inside(edge.from, id) || inside(edge.to, id);
const lit = edge => traced ? edge.names.includes(traced) : ends(edge, picked);

function touched(id) {
  return !focused() || !traced && (id === picked || inside(id, picked)) || placed.edges.some(edge => lit(edge) && ends(edge, id));
}

function elements() {
  const out = [];
  const label = (text, size, colour = INK) => ({ text, fontSize: size, fontFamily: FONT, strokeColor: colour });
  const all = [...placed.nodes.values()];
  // Frames first, the outer ones before the inner, so every box is drawn over the frame around it.
  for (const node of [...all.filter(item => item.group).sort((a, b) => a.depth - b.depth), ...all.filter(item => !item.group)]) {
    const opacity = touched(node.id) ? 100 : 30;
    if (node.group) {
      const on = picked === node.id;
      out.push({ type: 'rectangle', x: node.x, y: node.y, width: node.width, height: node.height, opacity, backgroundColor: node.depth % 2 ? '#ffffff' : '#f8f9fa', fillStyle: 'solid', strokeColor: on ? PICK : GREY, strokeWidth: on ? 3 : 1.5, roundness: { type: 3 } });
      out.push({ type: 'text', x: node.x + 16, y: node.y + 14, text: groupTitle(node.group), fontSize: SIZE, fontFamily: FONT, strokeColor: INK, opacity });
      continue;
    }
    if (node.side) {
      const plain = node.side === 'in' ? '#1971c2' : '#2f9e44', colour = name => traced === name ? TRACE : plain;
      out.push({ type: 'rectangle', x: node.x, y: node.y, width: node.width, height: node.height, strokeColor: node.names.length === 1 ? colour(node.names[0]) : plain, roundness: { type: 3 }, opacity });
      node.names.forEach((name, i) => out.push({ type: 'text', x: node.x + 14, y: node.y + 6 + i * PORT, text: name, fontSize: SMALL, fontFamily: FONT, strokeColor: colour(name), opacity }));
      continue;
    }
    const { box } = node;
    const stroke = picked === box.folder ? PICK : box.proposed ? PLAN : box.removed ? GONE : box.outside ? '#adb5bd' : INK;
    box.work.slice(0, 2).forEach((entry, i) => out.push({
      type: 'text', x: node.x + 4, y: node.y - 20 - i * 18, text: workLine(entry) + (i === 1 && box.work.length > 2 ? ` +${box.work.length - 2}` : ''),
      fontSize: 13, fontFamily: FONT, strokeColor: WORK, opacity,
    }));
    const frame = {
      type: shapeOf(box), x: node.x, y: node.y, width: node.width, height: node.height, opacity,
      backgroundColor: FILL[box.status], fillStyle: 'solid', strokeColor: stroke, strokeWidth: picked === box.folder || box.proposed || box.removed ? 3 : 1.5,
      strokeStyle: box.outside || box.proposed || box.removed || box.status === 'unwatched' ? 'dashed' : 'solid',
    };
    if (!listed(box)) {
      out.push({ ...frame, label: { ...label(words(box), SMALL, box.proposed ? PLAN : box.removed ? GONE : box.outside ? GREY : INK), textAlign: 'center', verticalAlign: 'middle' } });
      continue;
    }
    out.push(frame);
    out.push({ type: 'text', x: node.x + 12, y: node.y + 10, text: `${title(box)}  (${box.blocks.length} parts)${box.proposed ? '  proposed' : box.removed ? '  to be removed' : ''}`, fontSize: SIZE, fontFamily: FONT, opacity });
    const rows = box.blocks.slice(0, SHOWN).concat(box.blocks.length > SHOWN ? [`+${box.blocks.length - SHOWN} more`] : []);
    rows.forEach((name, i) => out.push({
      type: 'rectangle', x: node.x + 14, y: node.y + 42 + i * ROW, width: node.width - 28, height: ROW - 8, opacity,
      backgroundColor: '#ffffff', fillStyle: 'solid', strokeColor: INK, label: label(name, 16),
    }));
  }
  const front = [];
  for (const edge of placed.edges) {
    const on = focused() && lit(edge);
    // While a plan is laid over the page and nothing is followed, what the plan does not add steps back.
    const back = data.proposal && !focused() && !edge.proposed;
    const [first] = edge.points;
    const arrow = {
      type: 'arrow', x: first.x, y: first.y, points: edge.points.map(point => [point.x - first.x, point.y - first.y]),
      strokeColor: on ? TRACE : edge.proposed ? PLAN : INK, strokeWidth: on || edge.proposed ? 3 : 1.5, strokeStyle: edge.port || edge.confirmed ? 'solid' : 'dashed',
      opacity: focused() && !on || back ? 20 : 100, roundness: placed.framed ? null : { type: 2 }, endArrowhead: 'arrow', startArrowhead: edge.both ? 'arrow' : null,
    };
    const name = edge.label && { type: 'text', x: edge.label.x + 4, y: edge.label.y, text: edge.label.text, fontSize: 13, fontFamily: FONT, strokeColor: on ? TRACE : edge.proposed ? PLAN : '#495057', opacity: focused() && !on || back ? 25 : 100 };
    (on ? front : out).push(arrow, ...(name ? [name] : []));
    // On a crowded page a wire says what it carries only while it is followed, or when a plan adds it.
    const added = data.proposal && !focused() && edge.plan?.length;
    if ((on || added) && placed.crowded && !edge.port) {
      const [a, b] = [edge.points[Math.floor((edge.points.length - 1) / 2)], edge.points[Math.ceil((edge.points.length - 1) / 2)]];
      front.push({ type: 'text', x: (a.x + b.x) / 2 + 6, y: (a.y + b.y) / 2 - 10, text: short(on ? edge.names : edge.plan), fontSize: SMALL, fontFamily: FONT, strokeColor: on ? TRACE : PLAN });
    }
  }
  // Fixed seeds keep the hand-drawn strokes still when only colours change.
  return convertToExcalidrawElements([...out, ...front]).map((element, i) => ({ ...element, seed: i + 1, versionNonce: i + 1 }));
}

function trail() {
  const node = $('trail');
  node.replaceChildren();
  [...data.trail, data.folder].forEach((folder, i, all) => {
    if (i) node.append(' › ');
    const name = folder === '.' ? data.repo : folder.split('/').at(-1);
    const item = document.createElement(i === all.length - 1 ? 'b' : 'a');
    item.textContent = name;
    if (i < all.length - 1) item.onclick = () => go(folder);
    node.append(item);
  });
}

function append(parent, tag, text = '') {
  const item = document.createElement(tag);
  item.textContent = text;
  parent.append(item);
  return item;
}

function buttons(names) {
  const section = append(detail, 'section');
  if (!names.length) append(section, 'p', 'none');
  for (const name of names) {
    const button = append(section, 'button', name);
    if (name === traced) button.className = 'on';
    button.onclick = () => { traced = name === traced ? null : name; paint(); };
  }
}

function list(heading, items) {
  if (!items.length) return;
  append(detail, 'h3', heading);
  for (const item of items) append(detail, 'code', item);
}

function checkLine(check) {
  if (check.result) return `${check.name}: ${check.result} · ${ago(check.at)}${check.stale ? ' · code changed since' : ''}`;
  if (!data.runsChecks) return `${check.name}: not measured (this view runs no checks; start it with --run-checks)`;
  return `${check.name}: ${check.running ? 'checking now' : check.safe ? 'waiting' : 'not run here (may cost or need setup)'}`;
}

// Fields, one a row: the name, then its type. Against an approved copy, a field that differs says how.
function fields(parent, { fields: rows, state }) {
  const grid = append(parent, 'div');
  grid.className = 'fields';
  for (const field of rows) {
    const row = append(grid, 'code');
    append(row, 'b', field.name);
    if (field.type) row.append(' ' + field.type);
    if (field.state === undefined || field.state === 'match') continue;
    row.className = 'off';
    append(row, 'em', field.state === 'changed' ? `the design says: ${field.approved || 'nothing'}` : field.state === 'only in the code' ? 'not in the design' : 'in the design, not in the code');
  }
  if (!rows.length) append(grid, 'code', 'no fields');
}
const VERDICT = { approved: ['ok', '✓ matches the design'], differs: ['off', '✗ differs from the design'], 'not approved yet': ['', 'read from the code; not in the design yet'] };
function verdict(parent, state) {
  const [name, text] = VERDICT[state];
  append(parent, 'p', text).className = 'verdict ' + name;
}
const lastName = type => type.split('::').at(-1);

// What a piece of data holds: the panel of a followed wire, input or output, and of a type picked in an API.
const dataSheets = new Map();
function dataPanel(name) {
  const key = data.head + name;
  if (!dataSheets.has(key)) {
    const node = document.createElement('div');
    dataSheets.set(key, node);
    fetch(`/data?${new URLSearchParams({ name })}`).then(response => response.json()).then(found => {
      append(node, 'small', found.meaning === undefined ? 'data type' : 'data');
      append(node, 'h2', found.meaning === undefined ? lastName(name) : name);
      append(append(node, 'section'), 'button', '‹ Back').onclick = () => { if (typed) typed = null; else traced = null; paint(); };
      if (found.error) return append(node, 'p', 'not in the code yet');
      if (found.meaning) append(node, 'p', found.meaning);
      if (found.from) append(node, 'p', `From ${found.from.join(', ') || 'outside'} to ${found.to.join(', ') || 'outside'}.`);
      if (!found.shapes.length) append(node, 'p', `Its shape is not stated: the design does not say which type of the code it is. It is described in ${found.contract}.`);
      found.shapes.forEach((shape, i) => {
        if (i === 1) append(node, 'h3', 'The types inside it');
        const part = i ? append(node, 'details') : append(node, 'div');
        if (i) append(part, 'summary', lastName(shape.name) + (shape.state === 'differs' ? '  ✗ differs' : ''));
        else append(part, 'h3', `Its fields: ${lastName(shape.name)}`);
        verdict(part, shape.state);
        fields(part, shape);
        if (shape.file) append(part, 'small', shape.file).className = 'file';
      });
    });
  }
  detail.append(dataSheets.get(key));
}

// A piece's API: the functions other pieces can call, by the module or type they belong to, then those only its own
// files use. Built once per piece and commit, so what was typed in its search stays while the page refreshes.
const sheets = new Map();
function functions(parent, pins) {
  const groups = Map.groupBy(pins, pin => pin.fn.split('::').slice(0, -1).join('::'));
  for (const [group, members] of [...groups].sort(([a], [b]) => a.localeCompare(b))) {
    const section = append(parent, 'div');
    if (group) append(section, 'h4', group);
    for (const pin of members) {
      const row = append(section, 'div');
      row.className = 'fn';
      row.dataset.text = `${pin.fn} ${pin.signature} ${pin.says ?? ''}`.toLowerCase();
      const call = append(row, 'code');
      append(call, 'b', pin.fn.split('::').at(-1));
      call.append(pin.signature);
      if (pin.says) append(row, 'p', pin.says);
      const types = unique([...pin.takes, ...pin.gives]).filter(type => !type.startsWith('builtin:') && !type.startsWith('std::') && type.includes('::'));
      if (types.length) {
        const chips = append(row, 'section');
        for (const type of types) append(chips, 'button', lastName(type)).onclick = () => { typed = type; paint(); };
      }
    }
  }
}
function apiOf(piece) {
  const key = data.head + piece;
  if (sheets.has(key)) return sheets.get(key);
  const node = document.createElement('div');
  node.className = 'api';
  sheets.set(key, node);
  append(node, 'h3', 'API');
  fetch(`/api?${new URLSearchParams({ piece })}`).then(response => response.json()).then(found => {
    if (found.error) return append(node, 'p', 'not in the code yet');
    const { functions: open, inner, database } = found;
    if (database) {
      const tables = document.createElement('div');
      node.prepend(tables);
      append(tables, 'h3', `Database: ${database.length} ${database.length === 1 ? 'table' : 'tables'}`);
      for (const item of database) {
        const part = append(tables, 'details');
        append(part, 'summary', `${item.name} (${item.fields.length})${item.state === 'differs' ? '  ✗ differs' : ''}`);
        verdict(part, item.state);
        fields(part, item);
      }
    }
    [...node.children].findLast(item => item.tagName === 'H3').textContent = `API: what others can call (${open.length})`;
    if (!open.length) append(node, 'p', 'No function other code can call. It is used by running it or through its files.');
    if (open.length + inner.length > 8) {
      const search = append(node, 'input');
      search.placeholder = 'Find a function';
      search.oninput = () => {
        const wanted = search.value.toLowerCase();
        for (const row of node.querySelectorAll('.fn')) row.hidden = !row.dataset.text.includes(wanted);
        for (const heading of node.querySelectorAll('h4')) heading.parentNode.hidden = !heading.parentNode.querySelector('.fn:not([hidden])');
      };
    }
    functions(node, open);
    if (!inner.length) return;
    const details = append(node, 'details');
    append(details, 'summary', `Inside only (${inner.length}): used by its own files`);
    functions(details, inner);
  });
  return node;
}

// One part of a folder's box, picked from the drawing or the panel: what it does and its API, without leaving the page.
function partPanel(box) {
  const part = box.parts.find(item => item.name === sheet);
  append(detail, 'small', `part of ${title(box)}`);
  append(detail, 'h2', part.name);
  append(detail, 'p', part.does ?? 'What it does is not written yet.');
  append(append(detail, 'section'), 'button', `‹ Back to ${title(box)}`).onclick = () => { sheet = null; paint(); };
  detail.append(apiOf(part.name));
}

const MARK = { true: '✓', false: '○' };
const itemLine = item => `${MARK[item.built]} ${item.kind === 'shape' ? `${item.name}: ${item.built ? 'the code has it as planned' : 'the code does not have it as planned yet'}` : item.kind === 'link' ? `${item.from} → ${item.to}: code links them` : item.kind === 'removal' ? `remove ${item.name}: ${item.built ? 'its files are gone' : `${item.files} files left`}` : `new part ${item.name}: ${item.built ? `${item.files} files` : 'no files yet'}`}`;

// The proposal laid over the page: its hypothesis, each item built or not, the checks that decide if it worked.
function plan() {
  const { proposal } = data;
  append(detail, 'small', 'proposal');
  append(detail, 'h2', proposal.name);
  append(detail, 'p', `Status: ${proposal.status}`);
  if (proposal.why) append(detail, 'p', proposal.why);
  append(detail, 'button', 'Hide this proposal').onclick = () => show(null);
  if (proposal.adds.length) append(detail, 'h3', 'What it adds between parts');
  for (const { name, meaning, from, to } of proposal.adds) { const line = append(detail, 'p'); append(line, 'b', name); line.append(`: ${meaning} From ${from.join(', ')} to ${to.join(', ')}.`); }
  append(detail, 'h3', 'Built so far (measured from the code)');
  if (!proposal.items.length) append(detail, 'p', 'the design already holds all of it');
  for (const item of proposal.items) append(detail, 'p', itemLine(item));
  append(detail, 'h3', 'Did it work? (its checks)');
  if (!proposal.checks.length) append(detail, 'p', 'it names no check, so only "built" can be measured');
  for (const check of proposal.checks) append(detail, 'p', `${check.name}: ${check.result}${check.at ? ' · ' + ago(check.at) : ''}`);
  if (proposal.problems.length) { append(detail, 'h3', 'Where the code went another way'); for (const problem of proposal.problems) append(detail, 'code', problem); }
  append(detail, 'p', 'Teal: what the proposal adds (dashed until the code links it). Red dashed: what it removes.');
}

// A sentence whose part has changed since it was written: what changed, so a reader can judge it.
const changes = ({ added, gone, links }) => [added.length && plural(added.length, 'function') + ' added', gone.length && plural(gone.length, 'function') + ' gone', ...links].filter(Boolean).join(', ');
function reread(part) {
  const item = data.outdated.find(item => item.part === part);
  if (item) append(detail, 'p', `⚠ This sentence may be out of date. It was last read against the code ${ago(item.at)}; since then: ${changes(item)}.`);
}
function rereadList() {
  if (!data.outdated.length) return;
  const more = append(detail, 'details');
  append(more, 'summary', `⚠ ${plural(data.outdated.length, 'description')} may be out of date`);
  for (const item of data.outdated) append(more, 'p', `${item.part}: ${changes(item)}`);
}

function proposalsList() {
  if (!data.proposals.length) return;
  append(detail, 'h3', 'Proposals');
  for (const { name, status } of data.proposals) append(append(detail, 'section'), 'button', `${name} · ${status}`).onclick = () => show(name);
}

// The key: what each fill, outline, shape and line means, drawn from the same colours the page uses.
function key() {
  const svg = body => `<svg width="34" height="18" viewBox="0 0 34 18">${body}</svg>`;
  const rect = (fill, stroke = INK, dash = '', wide = 1.5) => svg(`<rect x="3" y="2.5" width="28" height="13" rx="2" fill="${fill}" stroke="${stroke}" stroke-width="${wide}" stroke-dasharray="${dash}"/>`);
  const line = (stroke, dash = '', wide = 1.5) => svg(`<path d="M2 9H27M22 5l6 4-6 4" fill="none" stroke="${stroke}" stroke-width="${wide}" stroke-dasharray="${dash}"/>`);
  const pill = stroke => svg(`<rect x="3" y="3.5" width="28" height="11" rx="5.5" fill="#fff" stroke="${stroke}" stroke-width="1.5"/>`);
  const sections = [
    ['Fill: what its checks say', [
      [rect(FILL.passed), 'its checks passed'], [rect(FILL.failed), 'a check failed'], [rect(FILL.unmeasured), 'not measured yet'], [rect(FILL.unwatched, INK, '4 3'), 'nothing checks it'],
    ]],
    ['Outline', [
      [rect('#fff'), 'built: its files exist'], [rect('#fff', PLAN, '4 3', 2.5), 'a proposal adds it'], [rect('#fff', GONE, '4 3', 2.5), 'a proposal removes it'],
      [rect('transparent', '#adb5bd', '4 3'), 'outside this page'], [rect('#fff', PICK, '', 2.5), 'the box you clicked'],
    ]],
    ['Shape: what it is', [
      [rect('#fff'), 'a part: one piece of code'],
      [svg(`<ellipse cx="17" cy="9" rx="14" ry="6.5" fill="#fff" stroke="${INK}" stroke-width="1.5"/>`), 'a part that keeps data: a database, files or browser storage'],
      [svg(`<path d="M17 1.5 31 9 17 16.5 3 9Z" fill="#fff" stroke="${INK}" stroke-width="1.5"/>`), 'a check'],
      [svg(`<rect x="2" y="1.5" width="30" height="15" rx="2" fill="#f8f9fa" stroke="${GREY}" stroke-width="1.5"/><rect x="6" y="6" width="9" height="6" fill="#fff" stroke="${INK}"/><rect x="19" y="6" width="9" height="6" fill="#fff" stroke="${INK}"/>`), 'a folder: double-click to unfold it here'],
      [pill('#1971c2'), 'data coming in from outside'], [pill('#2f9e44'), 'data delivered to the outside'],
    ]],
    ['Arrows: where data goes', [
      [line(INK), 'the code confirms it'], [line(INK, '4 3'), 'declared, not proven by the code'], [line(PLAN, '4 3', 2.5), 'a proposal adds it'], [line(TRACE, '', 2.5), 'the data or box you follow'],
    ]],
    ['Purple above a box: work under way', [
      ['⚒', 'someone is changing its files'], ['⏳', 'their change is at the gate'], ['✗', 'the gate refused it'], ['↻', 'main moved: land again'],
    ]],
  ];
  const node = document.createElement('div');
  node.id = 'key';
  for (const [heading, rows] of sections) {
    append(node, 'h3', heading);
    for (const [mark, meaning] of rows) {
      const row = append(node, 'p');
      append(row, 'span').innerHTML = mark;
      row.append(meaning);
    }
  }
  return node;
}
const KEY = key();

// An unfolded folder's frame: what is inside it, and the two ways on.
function folderPanel(box) {
  append(detail, 'small', 'folder, unfolded here');
  append(detail, 'h2', box.folder === '.' ? data.repo : leaf(box.folder));
  const section = append(detail, 'section');
  append(section, 'button', 'Fold it').onclick = () => fold(box.folder, false);
  append(section, 'button', 'Open as its own page').onclick = () => go(box.folder);
  list('Boxes inside', data.boxes.filter(item => item.parent === box.folder).map(item => leaf(item.folder)));
}

// The side panel: how to read the page, or the picked box's measured details.
function inspect() {
  detail.replaceChildren();
  if (typed || traced) return dataPanel(typed ?? traced);
  const node = picked && placed.nodes.get(picked);
  if (node?.group) return folderPanel(node.group);
  const box = node?.box;
  if (!box && data.proposal) return plan();
  if (!box) {
    append(detail, 'small', placed.down ? 'read top to bottom' : 'read left to right');
    append(detail, 'h2', data.folder === '.' ? data.repo : data.folder.split('/').at(-1));
    if (data.about) append(detail, 'p', data.about).className = 'about';
    rereadList();
    append(detail, 'p', 'Each box is a chip: a folder of the code. Data comes in (blue), flows along the arrows, and goes out (green). Click a chip, or a part listed in one, to see its API: what other code can call on it. Click an input, output or arrow label to follow that data and see its fields. Click empty space to clear.');
    if (placed.crowded) append(detail, 'p', 'This page is crowded, so its arrows carry no names: click a box to see what goes in and out of it.');
    append(detail, 'p', 'Double-click a folder to unfold it here; double-click its frame to fold it again.');
    if (data.everyone.length) { append(detail, 'h3', 'Every box here reads'); buttons(data.everyone); }
    proposalsList();
    detail.append(KEY);
    return;
  }
  if (sheet && box.parts?.some(part => part.name === sheet)) return partPanel(box);
  append(detail, 'small', KIND[box.kind]);
  append(detail, 'h2', title(box));
  if (box.does) append(detail, 'p', box.does);
  else if (!box.outside && box.kind !== 'module') append(detail, 'p', 'What it does is not written yet.');
  if (!box.outside && box.piece) reread(box.piece);
  if (box.open && !box.self) {
    const section = append(detail, 'section');
    if (!box.outside && !box.expanded) append(section, 'button', 'Unfold here').onclick = () => fold(box.folder, true);
    append(section, 'button', 'Open as its own page').onclick = () => go(box.folder);
  }
  const named = side => unique(placed.edges.filter(edge => edge[side] === box.folder).flatMap(edge => edge.names)).sort();
  append(detail, 'h3', 'Takes in'); buttons(named('to'));
  append(detail, 'h3', 'Gives out'); buttons(named('from'));
  if (box.outside) return;
  if (box.stores) append(detail, 'h3', 'Keeps, outside its database');
  for (const { name, filledBy, readBy } of box.stores ?? []) {
    const line = append(detail, 'p');
    append(line, 'b', name);
    line.append((filledBy.length ? ` · also filled by ${filledBy.join(', ')}` : '') + (readBy.length ? ` · read by ${readBy.join(', ')}` : ''));
  }
  if (box.work.length) append(detail, 'h3', 'Being worked on');
  for (const entry of box.work) {
    const gate = entry.gate ? ` · gate: ${entry.gate.state}${entry.gate.reason ? ` (${entry.gate.reason})` : ''}` : '';
    append(detail, 'p', `${workLine(entry)} · ${entry.files.length} ${entry.files.length === 1 ? 'file' : 'files'} · changed ${ago(entry.at)}${gate}`);
  }
  if (box.piece) detail.append(apiOf(box.piece));
  if (box.kind === 'module') {
    append(detail, 'h3', `Parts inside (${box.parts.length}): click one for its API`);
    for (const part of box.parts) {
      const button = append(detail, 'button');
      button.className = 'part';
      append(button, 'b', part.name);
      if (part.does) button.append(': ' + part.does);
      if (data.outdated.some(item => item.part === part.name)) button.append(' ⚠ may be out of date');
      button.onclick = () => { sheet = part.name; paint(); };
    }
  }
  append(detail, 'h3', 'Checks');
  if (!box.checks.length) append(detail, 'p', 'nothing checks this');
  for (const check of box.checks) append(detail, 'p', checkLine(check));
  if (box.rust) { append(detail, 'h3', 'Purity'); append(detail, 'p', `${box.pure} of ${box.rust} Rust ${box.rust === 1 ? 'block' : 'blocks'} proven pure`); }
  const wires = side => data.arrows.filter(arrow => arrow[side] === box.folder).flatMap(arrow => arrow.labels.filter(label => !codeLabel(label)).map(label => `${label} ${side === 'to' ? 'from' : 'to'} ${arrow[side === 'to' ? 'from' : 'to'].split('/').at(-1)}: ${arrow.confirmed.includes(label) ? 'confirmed by the code' : 'declared only'}`));
  list('Data links', [...wires('to'), ...wires('from')]);
  list('Files', box.paths);
  list('Uses (measured)', [...box.uses, ...box.programs.map(name => name + ' (program)')]);
  list('Starts', box.launches);
  list('Calls code in', data.arrows.filter(arrow => arrow.from === box.folder && arrow.labels.some(codeLabel)).map(arrow => arrow.to.split('/').at(-1)));
  if (box.unseen) append(detail, 'p', '⚠ Some code here the checker cannot read.');
  if (box.excused) append(detail, 'p', '⚠ Excused: delivers nothing yet.');
}

function paint() {
  api.updateScene({ elements: elements() });
  inspect();
}

// `fit` shows the whole page, or, given a folder unfolded on it, that folder's frame.
async function load(fit) {
  const proposal = param('proposal'), open = unfolded();
  const query = new URLSearchParams({ folder: folderParam(), ...(proposal && { proposal }), ...(open.length && { expand: open.join(',') }) });
  const next = await (await fetch(`/page?${query}`)).json();
  if (next.error) { $('trail').textContent = next.error; return; }
  data = next;
  await layOut();
  if (picked && !placed.nodes.has(picked)) picked = null;
  trail();
  paint();
  if (!fit) return;
  look(typeof fit === 'string' ? placed.nodes.get(groupId(fit)) : undefined);
}

// Show one node, or the whole page, as large as it fits between the title and the zoom buttons. Excalidraw's own fit rounds down to a tenth.
function look(node) {
  const { width, height } = $('canvas').getBoundingClientRect(), top = 56, bottom = 56, edge = 24;
  const boxes = node ? [node] : [...placed.nodes.values(), ...placed.edges.flatMap(wire => wire.points.map(point => ({ ...point, width: 0, height: 0 })))];
  const left = Math.min(...boxes.map(box => box.x)), up = Math.min(...boxes.map(box => box.y));
  const wide = Math.max(...boxes.map(box => box.x + box.width)) - left, tall = Math.max(...boxes.map(box => box.y + box.height)) - up;
  const zoom = Math.max(0.1, Math.min(1, (width - 2 * edge) / wide, (height - top - bottom) / tall));
  api.updateScene({ appState: { zoom: { value: zoom }, scrollX: width / 2 / zoom - left - wide / 2, scrollY: (top + (height - top - bottom) / 2) / zoom - up - tall / 2 } });
}

function address(folder, proposal, open = []) {
  const query = new URLSearchParams({ ...(folder !== '.' && { folder }), ...(proposal && { proposal }), ...(open.length && { open: open.join(',') }) }).toString();
  return query ? '/?' + query : '/';
}

// Unfold a folder in place, or fold it and everything unfolded inside it. Back undoes it.
function fold(folder, on) {
  const open = unfolded().filter(other => other !== folder && (on || !other.startsWith(folder + '/')));
  traced = picked = null;
  history.pushState(null, '', address(folderParam(), param('proposal'), on ? [...open, folder] : open));
  return load(on ? folder : true);
}

// Every folder on the page unfolded, and each folder that shows inside it, until only parts are left.
async function unfoldAll() {
  traced = picked = null;
  history.pushState(null, '', location.href);
  for (let round = 0; round < 12; round++) {
    const more = data.boxes.filter(box => !box.outside && !box.self && box.open && !box.expanded).map(box => box.folder);
    if (!more.length) break;
    history.replaceState(null, '', address(folderParam(), param('proposal'), [...unfolded(), ...more]));
    await load(false);
  }
  look();
}

function foldAll() {
  traced = picked = null;
  history.pushState(null, '', address(folderParam(), param('proposal')));
  load(true);
}

function go(folder) {
  traced = picked = null;
  history.pushState(null, '', address(folder, param('proposal')));
  load(true);
}

function show(proposal) {
  traced = picked = null;
  history.pushState(null, '', address(folderParam(), proposal, unfolded()));
  load(true);
}

const within = (point, x, y, width, height) => point.x >= x && point.x <= x + width && point.y >= y && point.y <= y + height;
// The innermost thing under the point: a box before the frame around it.
const nodeAt = point => [...placed.nodes.values()].filter(node => within(point, node.x, node.y, node.width, node.height)).sort((a, b) => a.width * a.height - b.width * b.height)[0];

// A click on an input, output or arrow label follows that data; on a box picks it; on empty space clears both.
function click(event) {
  if (event.target.tagName !== 'CANVAS') return; // Excalidraw's own buttons sit in the same container
  const point = viewportCoordsToSceneCoords(event, api.getAppState());
  const node = nodeAt(point);
  const edge = placed.edges.find(item => item.label && within(point, item.label.x, item.label.y, item.label.width, item.label.height));
  if (node?.side) {
    const name = node.names[Math.min(node.names.length - 1, Math.max(0, Math.floor((point.y - node.y - 4) / PORT)))];
    traced = name === traced ? null : name;
  }
  else if (edge) traced = edge.names[0] === traced ? null : edge.names[0];
  else if (node) {
    // A row of a folder's box is one of its parts.
    const row = node.box && listed(node.box) ? Math.floor((point.y - node.y - 42) / ROW) : -1;
    const part = row >= 0 && row < SHOWN ? node.box.blocks[row] : undefined;
    if (part && !(node.id === picked && part === sheet)) { picked = node.id; sheet = part; }
    else { picked = node.id === picked ? null : node.id; sheet = null; }
    traced = null;
  }
  else traced = picked = null;
  typed = null;
  paint();
}

// A double-click unfolds a folder where it stands, folds an unfolded folder's frame, and opens the page of a folder
// outside this one.
function open(event) {
  const node = nodeAt(viewportCoordsToSceneCoords(event, api.getAppState())), box = node?.box ?? node?.group;
  if (!box || box.self) return;
  if (node.group) fold(box.folder, false);
  else if (box.outside) go(box.folder);
  else if (box.open && !box.expanded) fold(box.folder, true);
}

$('unfold').onclick = unfoldAll;
$('fold').onclick = foldAll;
const canvas = $('canvas');
canvas.addEventListener('click', click);
canvas.addEventListener('dblclick', open);
// Words are measured as they are drawn: draw them again once their font is there, or they are cut short.
document.fonts.addEventListener('loadingdone', () => { if (placed) paint(); });
addEventListener('popstate', () => { traced = picked = null; load(true); });
createRoot(canvas).render(React.createElement(Excalidraw, {
  viewModeEnabled: true,
  UIOptions: { canvasActions: { changeViewBackgroundColor: false, clearCanvas: false, export: false, loadScene: false, saveToActiveFile: false, toggleTheme: false, saveAsImage: false } },
  excalidrawAPI: value => {
    if (api) return;
    api = value;
    load(true);
    new EventSource('/events').onmessage = () => load(false);
    setInterval(() => load(false), 60000);
  },
}));
