// Browser side of the owner's view, drawn like his whiteboard: a white, hand-drawn Excalidraw page with plain boxes,
// folders as frames listing the parts inside, and arrows in the direction data flows, named for the data. ELK places
// the boxes; the page decides nothing about state, which comes from the server.
import React from 'react';
import { createRoot } from 'react-dom/client';
import { Excalidraw, convertToExcalidrawElements, viewportCoordsToSceneCoords } from 'https://esm.sh/@excalidraw/excalidraw@0.18.0?external=react,react-dom';
import ELK from 'https://esm.sh/elkjs@0.9.3/lib/elk.bundled.js';

const elk = new ELK();
const $ = id => document.getElementById(id);
const detail = $('detail');
let api, data, placed, layoutKey, traced, picked;

// Fill = measured checks, in Excalidraw's own palette. Ink is the whiteboard's.
const INK = '#1e1e1e', GREY = '#868e96', TRACE = '#e8590c', PICK = '#1971c2', WORK = '#9c36b5', PLAN = '#0c8599', GONE = '#e03131';
const FILL = { passed: '#b2f2bb', failed: '#ffc9c9', unmeasured: '#e9ecef', unwatched: '#ffffff', planned: '#ffffff', outside: 'transparent' };
const KIND = {
  module: 'folder', logic: 'pure logic', programs: 'runs programs', model: 'calls an AI model', screen: 'draws a screen',
  service: 'serves the network', storage: 'database / storage', check: 'check', part: 'part', outside: 'outside this folder',
};
const FONT = 5, SIZE = 16, SMALL = 14, CHAR = 0.56, BOX = 230, ROW = 34, SHOWN = 8;
const codeLabel = label => label === 'import' || label === 'launch';
const unique = list => [...new Set(list)];
const param = name => new URLSearchParams(location.search).get(name);
const folderParam = () => param('folder') ?? '.';
const textWidth = (text, size) => text.length * size * CHAR;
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
  return box.self ? "this folder's own files" : box.own ? where + "'s own files" : box.outside ? where : box.folder.split('/').at(-1);
}

function wrap(text, size, room) {
  const lines = [];
  for (const word of text.split(' ')) {
    const last = lines.at(-1);
    if (last !== undefined && textWidth(last + ' ' + word, size) <= room) lines[lines.length - 1] = last + ' ' + word;
    else lines.push(word);
  }
  return lines.length > 3 ? [...lines.slice(0, 2), lines[2] + '…'] : lines;
}

// What a box says: its name, then what it does. A folder of several parts is a frame listing them instead.
function words(box) {
  const mark = box.proposed ? ['(proposed)'] : box.removed ? ['(to be removed)'] : [];
  if (box.outside || box.kind === 'module') return [title(box), ...mark].join('\n');
  return [title(box), ...wrap(box.does ?? '(what it does: not written yet)', SMALL, BOX - 30), ...mark].join('\n');
}

function nodes() {
  const out = [];
  for (const box of data.boxes) {
    if (box.kind === 'module') {
      const rows = Math.min(box.blocks.length, SHOWN) + (box.blocks.length > SHOWN ? 1 : 0);
      out.push({ id: box.folder, box, width: BOX, height: 48 + rows * ROW });
    } else {
      const lines = words(box).split('\n').length;
      out.push({ id: box.folder, box, width: BOX, height: Math.max(56, 22 + lines * SMALL * 1.35) });
    }
  }
  for (const box of data.boxes) {
    for (const [side, names] of [['in', box.ins], ['out', box.outs]]) {
      for (const name of names) {
        const id = side + ':' + name;
        if (!out.some(node => node.id === id)) out.push({ id, side, name, width: textWidth(name, SMALL) + 28, height: 34 });
      }
    }
  }
  return out;
}

// Wires: an outside input to each box reading it, each box to its deliverables, and one wire per pair of boxes
// carrying named data. Code use without named data is listed in the panel, not drawn.
function wires() {
  const out = [];
  for (const box of data.boxes) {
    for (const name of box.ins) out.push({ from: 'in:' + name, to: box.folder, names: [name], port: true, proposed: box.proposed });
    for (const name of box.outs) out.push({ from: box.folder, to: 'out:' + name, names: [name], port: true, proposed: box.proposed });
  }
  for (const { from, to, labels, confirmed, proposed = [] } of data.arrows) {
    const names = labels.filter(label => !codeLabel(label));
    if (names.length) out.push({ from, to, names, confirmed: names.every(name => confirmed.includes(name)), proposed: names.some(name => proposed.includes(name)) });
  }
  return out;
}

async function layOut() {
  const list = nodes(), edges = wires();
  const key = JSON.stringify([data.folder, list.map(node => [node.id, node.width, node.height]), edges.map(edge => [edge.from, edge.to, edge.names])]);
  if (key === layoutKey) { placed.nodes.forEach(node => { if (node.box) node.box = data.boxes.find(box => box.folder === node.id); }); return; }
  layoutKey = key;
  const graph = await elk.layout({
    id: 'page',
    layoutOptions: {
      'elk.algorithm': 'layered', 'elk.direction': 'RIGHT', 'elk.edgeRouting': 'SPLINES',
      'elk.layered.spacing.nodeNodeBetweenLayers': '110', 'elk.spacing.nodeNode': '44', 'elk.spacing.edgeEdge': '14',
      'elk.layered.nodePlacement.strategy': 'NETWORK_SIMPLEX', 'elk.edgeLabels.inline': 'true',
    },
    children: list.map(({ id, width, height, side }) => ({
      id, width, height, ...(side && { layoutOptions: { 'elk.layered.layering.layerConstraint': side === 'in' ? 'FIRST' : 'LAST' } }),
    })),
    edges: edges.map((edge, i) => ({
      id: 'e' + i, sources: [edge.from], targets: [edge.to],
      labels: edge.port ? [] : [{ text: short(edge.names), width: textWidth(short(edge.names), 13) + 8, height: 18 }],
    })),
  });
  placed = {
    nodes: new Map(graph.children.map(child => [child.id, { ...list.find(node => node.id === child.id), x: child.x, y: child.y }])),
    edges: graph.edges.map((edge, i) => {
      const { startPoint, bendPoints = [], endPoint } = edge.sections[0];
      return { ...edges[i], points: [startPoint, ...bendPoints, endPoint], label: edge.labels[0] };
    }),
  };
}

// Focus: following a piece of data lights its wires; picking a box lights the box and every wire in or out of it.
// Everything else goes faint.
const focused = () => traced || picked;
const lit = edge => traced ? edge.names.includes(traced) : edge.from === picked || edge.to === picked;

function touched(id) {
  return !focused() || id === picked && !traced || placed.edges.some(edge => lit(edge) && (edge.from === id || edge.to === id));
}

function elements() {
  const out = [];
  const label = (text, size, colour = INK) => ({ text, fontSize: size, fontFamily: FONT, strokeColor: colour });
  for (const node of placed.nodes.values()) {
    const opacity = touched(node.id) ? 100 : 30;
    if (node.side) {
      const colour = traced === node.name ? TRACE : node.side === 'in' ? '#1971c2' : '#2f9e44';
      out.push({ type: 'rectangle', x: node.x, y: node.y, width: node.width, height: node.height, strokeColor: colour, roundness: { type: 3 }, opacity, label: label(node.name, SMALL, colour) });
      continue;
    }
    const { box } = node;
    const stroke = picked === box.folder ? PICK : box.proposed ? PLAN : box.removed ? GONE : box.outside ? '#adb5bd' : INK;
    box.work.slice(0, 2).forEach((entry, i) => out.push({
      type: 'text', x: node.x + 4, y: node.y - 20 - i * 18, text: workLine(entry) + (i === 1 && box.work.length > 2 ? ` +${box.work.length - 2}` : ''),
      fontSize: 13, fontFamily: FONT, strokeColor: WORK, opacity,
    }));
    const frame = {
      type: 'rectangle', x: node.x, y: node.y, width: node.width, height: node.height, opacity,
      backgroundColor: FILL[box.status], fillStyle: 'solid', strokeColor: stroke, strokeWidth: picked === box.folder || box.proposed || box.removed ? 3 : 1.5,
      strokeStyle: box.outside || box.proposed || box.removed || box.status === 'unwatched' ? 'dashed' : 'solid',
    };
    if (box.kind !== 'module') {
      out.push({ ...frame, label: { ...label(words(box), SMALL, box.proposed ? PLAN : box.removed ? GONE : box.outside ? GREY : INK), textAlign: 'center', verticalAlign: 'middle' } });
      continue;
    }
    out.push(frame);
    out.push({ type: 'text', x: node.x + 12, y: node.y + 10, text: `${title(box)}  (${box.blocks.length} parts)${box.proposed ? '  proposed' : box.removed ? '  to be removed' : ''}`, fontSize: SIZE, fontFamily: FONT, opacity });
    const rows = box.blocks.slice(0, SHOWN).concat(box.blocks.length > SHOWN ? [`+${box.blocks.length - SHOWN} more: double-click`] : []);
    rows.forEach((name, i) => out.push({
      type: 'rectangle', x: node.x + 14, y: node.y + 42 + i * ROW, width: node.width - 28, height: ROW - 8, opacity,
      backgroundColor: '#ffffff', fillStyle: 'solid', strokeColor: INK, label: label(name, 13),
    }));
  }
  const front = [];
  for (const edge of placed.edges) {
    const on = focused() && lit(edge);
    const [first] = edge.points;
    const arrow = {
      type: 'arrow', x: first.x, y: first.y, points: edge.points.map(point => [point.x - first.x, point.y - first.y]),
      strokeColor: on ? TRACE : edge.proposed ? PLAN : INK, strokeWidth: on || edge.proposed ? 3 : 1.5, strokeStyle: edge.port || edge.confirmed ? 'solid' : 'dashed',
      opacity: focused() && !on ? 20 : 100, roundness: { type: 2 }, endArrowhead: 'arrow', startArrowhead: null,
    };
    const name = edge.label && { type: 'text', x: edge.label.x + 4, y: edge.label.y, text: edge.label.text, fontSize: 13, fontFamily: FONT, strokeColor: on ? TRACE : edge.proposed ? PLAN : '#495057', opacity: focused() && !on ? 25 : 100 };
    (on ? front : out).push(arrow, ...(name ? [name] : []));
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

// One public function: what it takes and gives, by type, and any type the checker could not resolve.
const typeName = type => type.replace(/^builtin:/, '').split('::').at(-1);
function pinLine(pin) {
  const line = `${pin.fn}(${pin.takes.map(typeName).join(', ')})${pin.gives.length ? ' → ' + pin.gives.map(typeName).join(', ') : ''}`;
  return pin.unresolved?.length ? `${line}  ⚠ unresolved: ${pin.unresolved.join(', ')}` : line;
}

const MARK = { true: '✓', false: '○' };
const itemLine = item => `${MARK[item.built]} ${item.kind === 'link' ? `${item.from} → ${item.to}: code links them` : item.kind === 'removal' ? `remove ${item.name}: ${item.built ? 'its files are gone' : `${item.files} files left`}` : `new part ${item.name}: ${item.built ? `${item.files} files` : 'no files yet'}`}`;

// The proposal laid over the page: its hypothesis, each item built or not, the checks that decide if it worked.
function plan() {
  const { proposal } = data;
  append(detail, 'small', 'proposal');
  append(detail, 'h2', proposal.name);
  append(detail, 'p', `Status: ${proposal.status}`);
  if (proposal.why) append(detail, 'p', proposal.why);
  append(detail, 'button', 'Hide this proposal').onclick = () => show(null);
  append(detail, 'h3', 'Built so far (measured from the code)');
  if (!proposal.items.length) append(detail, 'p', 'nothing to build');
  for (const item of proposal.items) append(detail, 'p', itemLine(item));
  append(detail, 'h3', 'Did it work? (its checks)');
  if (!proposal.checks.length) append(detail, 'p', 'it names no check, so only "built" can be measured');
  for (const check of proposal.checks) append(detail, 'p', `${check.name}: ${check.result}${check.at ? ' · ' + ago(check.at) : ''}`);
  if (proposal.problems.length) { append(detail, 'h3', 'Where the code went another way'); for (const problem of proposal.problems) append(detail, 'code', problem); }
  append(detail, 'p', 'Teal: what the proposal adds (dashed until the code links it). Red dashed: what it removes.');
}

function proposalsList() {
  if (!data.proposals.length) return;
  append(detail, 'h3', 'Proposals');
  for (const { name, status } of data.proposals) append(append(detail, 'section'), 'button', `${name} · ${status}`).onclick = () => show(name);
}

// The side panel: how to read the page, or the picked box's measured details.
function inspect() {
  detail.replaceChildren();
  const box = data.boxes.find(item => item.folder === picked);
  if (!box && data.proposal) return plan();
  if (!box) {
    append(detail, 'small', 'read left to right');
    append(detail, 'h2', data.folder === '.' ? data.repo : data.folder.split('/').at(-1));
    append(detail, 'p', 'Each box is a folder of the code. Data comes in on the left (blue), flows along the arrows, and leaves on the right (green). Click a box to focus on it: its wires light up and everything else goes faint. Click an input, output or arrow label to follow that data. Click it again or on empty space to clear. Double-click a folder to open it.');
    const key = append(detail, 'div');
    key.className = 'key';
    for (const [status, meaning] of [['passed', 'its checks passed'], ['failed', 'a check failed'], ['unmeasured', 'not measured yet'], ['unwatched', 'nothing checks it (dashed)']]) {
      const line = append(key, 'p');
      append(line, 'span').style.background = FILL[status];
      line.append(meaning);
    }
    append(detail, 'p', 'Solid arrow: confirmed by the code, whose public functions take the data\'s type from where the arrow starts. Dashed: declared in the table, not confirmed by the code.');
    append(detail, 'p', 'Purple above a box: work under way on it, measured from the workspaces. ⚒ someone is changing its files (named by their branch), ⏳ their change is at the gate, ✗ the gate refused it, ↻ main moved before it could land.');
    if (data.everyone.length) { append(detail, 'h3', 'Every box here reads'); buttons(data.everyone); }
    proposalsList();
    return;
  }
  append(detail, 'small', KIND[box.kind]);
  append(detail, 'h2', title(box));
  if (box.does) append(detail, 'p', box.does);
  else if (!box.outside && box.kind !== 'module') append(detail, 'p', 'What it does is not written yet.');
  if (box.open) append(detail, 'button', 'Open this folder').onclick = () => go(box.folder);
  const named = side => unique(placed.edges.filter(edge => edge[side] === box.folder).flatMap(edge => edge.names)).sort();
  append(detail, 'h3', 'Takes in'); buttons(named('to'));
  append(detail, 'h3', 'Gives out'); buttons(named('from'));
  if (box.outside) return;
  append(detail, 'h3', 'Checks');
  if (!box.checks.length) append(detail, 'p', 'nothing checks this');
  for (const check of box.checks) append(detail, 'p', checkLine(check));
  if (box.work.length) append(detail, 'h3', 'Being worked on');
  for (const entry of box.work) {
    const gate = entry.gate ? ` · gate: ${entry.gate.state}${entry.gate.reason ? ` (${entry.gate.reason})` : ''}` : '';
    append(detail, 'p', `${workLine(entry)} · ${entry.files.length} ${entry.files.length === 1 ? 'file' : 'files'} · changed ${ago(entry.at)}${gate}`);
  }
  if (box.kind === 'module') list('Parts inside', box.blocks);
  if (box.rust) { append(detail, 'h3', 'Purity'); append(detail, 'p', `${box.pure} of ${box.rust} Rust ${box.rust === 1 ? 'block' : 'blocks'} proven pure`); }
  if (box.pins.length) {
    append(detail, 'h3', `Public functions (${box.pins.length}, read from the code)`);
    for (const pin of box.pins.slice(0, 40)) append(detail, 'code', pinLine(pin));
    if (box.pins.length > 40) append(detail, 'p', `+${box.pins.length - 40} more`);
  }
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

async function load(fit) {
  const proposal = param('proposal');
  const next = await (await fetch(`/page?folder=${encodeURIComponent(folderParam())}${proposal ? '&proposal=' + encodeURIComponent(proposal) : ''}`)).json();
  if (next.error) { $('trail').textContent = next.error; return; }
  data = next;
  if (picked && !data.boxes.some(box => box.folder === picked)) picked = null;
  await layOut();
  trail();
  paint();
  if (fit) api.scrollToContent(undefined, { fitToContent: true, animate: false });
}

function address(folder, proposal) {
  const query = new URLSearchParams({ ...(folder !== '.' && { folder }), ...(proposal && { proposal }) }).toString();
  return query ? '/?' + query : '/';
}

function go(folder) {
  traced = picked = null;
  history.pushState(null, '', address(folder, param('proposal')));
  load(true);
}

function show(proposal) {
  traced = picked = null;
  history.pushState(null, '', address(folderParam(), proposal));
  load(true);
}

const within = (point, x, y, width, height) => point.x >= x && point.x <= x + width && point.y >= y && point.y <= y + height;
const nodeAt = point => [...placed.nodes.values()].find(node => within(point, node.x, node.y, node.width, node.height));

// A click on an input, output or arrow label follows that data; on a box picks it; on empty space clears both.
function click(event) {
  if (event.target.tagName !== 'CANVAS') return; // Excalidraw's own buttons sit in the same container
  const point = viewportCoordsToSceneCoords(event, api.getAppState());
  const node = nodeAt(point);
  const edge = placed.edges.find(item => item.label && within(point, item.label.x, item.label.y, item.label.width, item.label.height));
  if (node?.side) traced = node.name === traced ? null : node.name;
  else if (edge) traced = edge.names[0] === traced ? null : edge.names[0];
  else if (node) { picked = node.id === picked ? null : node.id; traced = null; }
  else traced = picked = null;
  paint();
}

function open(event) {
  const box = nodeAt(viewportCoordsToSceneCoords(event, api.getAppState()))?.box;
  if (box && !box.self && (box.open || box.outside)) go(box.folder);
}

const canvas = $('canvas');
canvas.addEventListener('click', click);
canvas.addEventListener('dblclick', open);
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
