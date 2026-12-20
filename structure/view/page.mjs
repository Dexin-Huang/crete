// Browser side of the owner's view: lays out one page from the server's JSON with ELK and paints it, locked, in
// Excalidraw. It decides nothing about state; every status comes from the server.
import React from 'react';
import { createRoot } from 'react-dom/client';
import { Excalidraw, convertToExcalidrawElements, viewportCoordsToSceneCoords } from 'https://esm.sh/@excalidraw/excalidraw@0.18.0?external=react,react-dom';
import ELK from 'https://esm.sh/elkjs@0.9.3/lib/elk.bundled.js';

const FILL = { passed: '#b2f2bb', failed: '#ffc9c9', unmeasured: '#e9ecef', unwatched: 'transparent', outside: 'transparent' };
const PAD = 12;
const elk = new ELK();
let api, data, placed, shape;

const folderParam = () => new URLSearchParams(location.search).get('folder') ?? '.';
function ago(at) {
  const s = (Date.now() - at) / 1000;
  return s < 90 ? 'just now' : s < 5400 ? `${Math.round(s / 60)} min ago` : s < 129600 ? `${Math.round(s / 3600)} h ago` : `${Math.round(s / 86400)} days ago`;
}

function statusLine(box) {
  if (box.outside) return 'outside this folder';
  if (box.status === 'unwatched') return 'nothing checks this';
  const measured = box.checks.filter(check => check.result);
  const oldest = Math.min(...measured.map(check => check.at));
  const prefix = box.checks.some(check => check.running) ? 'checking now · ' : '';
  const old = measured.some(check => check.stale) ? ' · code changed since' : '';
  if (box.status === 'failed') return prefix + measured.filter(check => check.result !== 'passed').map(check => `${check.name} ${check.result}`).join(', ') + ' · ' + ago(oldest) + old;
  const waiting = box.checks.filter(check => !check.result && check.safe).length, never = box.checks.filter(check => !check.result && !check.safe).length;
  return prefix + [
    measured.length && `${measured.length} ${measured.length === 1 ? 'check' : 'checks'} passed · ${ago(oldest)}${old}`,
    waiting && `${waiting} waiting`,
    never && `${never} not run here: may cost or need setup`,
  ].filter(Boolean).join(' · ');
}


// A block is drawn as a chip block: a header (name, what it does, purity, measured state), then one row per pin,
// inputs on the left edge and outputs on the right. Every wire runs from an output pin to an input pin.
const PIN = 22, MONO = 0.6, CHIP = '#chip';
const height = size => Math.round(size * 1.35);
const width = (text, size) => text.length * size * MONO;
const unique = list => [...new Set(list)];
const codeLabel = label => label === 'import' || label === 'launch';

function title(box) {
  const where = box.folder === '.' ? data.repo : box.folder;
  return box.self ? box.pieces.join(', ') + " (this folder's own files)" : box.own ? box.pieces.join(', ') + ' (' + where + "'s own files)"
    : box.outside ? where : box.folder.split('/').at(-1);
}

function purity(box) {
  if (box.outside || !box.rust) return undefined;
  if (box.stations > 1 && !box.own) return [box.pure + ' of ' + box.rust + ' Rust blocks pure', box.pure === box.rust ? '#2f9e44' : '#495057'];
  return box.pure ? ['◆ pure: proven to touch nothing but its pins', '#2f9e44'] : ['◇ not marked pure: may touch files, clock or network', '#e67700'];
}

function header(box) {
  const open = box.open && !box.own ? box.stations + ' stations inside · double-click to open' : '';
  const sense = purity(box);
  return [
    [title(box), 18, box.outside ? '#868e96' : '#212529'],
    ...(box.does ? [[box.does, 13, '#212529']] : []),
    ...(sense ? [[sense[0], 12, sense[1]]] : []),
    [statusLine(box), 12, box.status === 'failed' ? '#c92a2a' : '#495057'],
    ...(open ? [[open, 12, '#495057']] : []),
    ...(box.unseen ? [['⚠ some code here the checker cannot read', 12, '#e67700']] : []),
    ...(box.excused ? [['⚠ excused: delivers nothing yet', 12, '#e67700']] : []),
  ];
}

// Pins are derived, never declared: a box's inputs are what reaches it on this page, its outputs what leaves it.
function pins(box) {
  const into = data.arrows.filter(arrow => arrow.to === box.folder).flatMap(arrow => arrow.labels.filter(label => !codeLabel(label)));
  const out = data.arrows.filter(arrow => arrow.from === box.folder).flatMap(arrow => arrow.labels.filter(label => !codeLabel(label)));
  return { ins: unique([...box.ins, ...into]).sort(), outs: unique([...box.outs, ...out]).sort() };
}

// Status lines change as checks run, so each counts as at least 48 characters wide: the page is laid out again only
// when a block's rows or its width (in steps of 40) change.
function measure(box) {
  const rows = header(box), { ins, outs } = pins(box);
  const top = PAD + rows.reduce((sum, [, size]) => sum + height(size), 0) + 6;
  const inner = Math.max(0, ...rows.map(([text, size], i) => width(i === 0 ? text : text.padEnd(48), size)));
  const across = Math.max(0, ...ins.map(name => width(name, 12))) + Math.max(0, ...outs.map(name => width(name, 12))) + 48;
  const w = Math.ceil(Math.max(200, inner + PAD * 2, across) / 40) * 40;
  return { w, h: top + Math.max(ins.length, outs.length) * PIN + PAD / 2, top, ins, outs };
}

async function layOut() {
  const sizes = new Map(data.boxes.map(box => [box.folder, measure(box)]));
  const code = new Set(data.arrows.filter(arrow => arrow.labels.some(codeLabel)).flatMap(({ from, to }) => [from + '\n' + to, to + '\n' + from]));
  const port = (box, side, name) => box + '|' + side + '|' + name;
  const wires = [];
  for (const { from, to, labels } of data.arrows) {
    const named = labels.filter(label => !codeLabel(label));
    for (const name of named) wires.push({ source: port(from, 'out', name), target: port(to, 'in', name), name, backed: code.has(from + '\n' + to) });
    if (!named.length && !data.arrows.some(other => other.from === to && other.to === from && other.labels.some(label => !codeLabel(label)))) {
      wires.push({ source: port(from, 'uses', ''), target: port(to, 'used', ''), code: true });
    }
  }
  // The page's folder is the chip: its outer pins are the project inputs and deliverables crossing its edge.
  const outer = { ins: unique(data.boxes.flatMap(box => box.ins)).sort(), outs: unique(data.boxes.flatMap(box => box.outs)).sort() };
  for (const box of data.boxes) {
    for (const name of box.ins) wires.push({ source: port(CHIP, 'in', name), target: port(box.folder, 'in', name), name, outer: true });
    for (const name of box.outs) wires.push({ source: port(box.folder, 'out', name), target: port(CHIP, 'out', name), name, outer: true });
  }
  const chipPin = (side, name) => ({
    id: port(CHIP, side, name), width: 0, height: 0, layoutOptions: { 'elk.port.side': side === 'in' ? 'WEST' : 'EAST' },
    labels: [{ text: name, width: width(name, 12), height: 16 }],
  });
  const options = {
    'elk.algorithm': 'layered', 'elk.direction': 'RIGHT', 'elk.edgeRouting': 'ORTHOGONAL', 'elk.hierarchyHandling': 'INCLUDE_CHILDREN',
    'elk.layered.spacing.nodeNodeBetweenLayers': '90', 'elk.spacing.nodeNode': '40', 'elk.spacing.edgeEdge': '8',
    'elk.layered.spacing.edgeNodeBetweenLayers': '20', 'elk.layered.nodePlacement.strategy': 'NETWORK_SIMPLEX',
  };
  const block = box => {
        const at = sizes.get(box.folder), row = i => at.top + i * PIN + PIN / 2;
        return {
          id: box.folder, width: at.w, height: at.h, layoutOptions: { 'elk.portConstraints': 'FIXED_POS' },
          ports: [
            ...at.ins.map((name, i) => ({ id: port(box.folder, 'in', name), x: 0, y: row(i), width: 0, height: 0 })),
            ...at.outs.map((name, i) => ({ id: port(box.folder, 'out', name), x: at.w, y: row(i), width: 0, height: 0 })),
            { id: port(box.folder, 'uses', ''), x: at.w / 2 + 12, y: at.h, width: 0, height: 0 },
            { id: port(box.folder, 'used', ''), x: at.w / 2 - 12, y: 0, width: 0, height: 0 },
          ],
        };
  };
  const graph = await elk.layout({
    id: 'page', layoutOptions: options,
    children: [
      {
        id: CHIP, layoutOptions: { ...options, 'elk.portConstraints': 'FIXED_SIDE', 'elk.portLabels.placement': 'OUTSIDE', 'elk.padding': '[top=44,left=40,bottom=30,right=40]', 'elk.spacing.portPort': '26' },
        ports: [...outer.ins.map(name => chipPin('in', name)), ...outer.outs.map(name => chipPin('out', name))],
        children: data.boxes.filter(box => !box.outside).map(block),
      },
      ...data.boxes.filter(box => box.outside).map(block),
    ],
    edges: wires.map((wire, i) => ({ id: 'w' + i, sources: [wire.source], targets: [wire.target] })),
  });
  // ELK gives the blocks, pins and wires inside the chip relative to the chip, and its pin labels relative to the pin.
  const chip = graph.children.find(node => node.id === CHIP);
  const shift = point => ({ x: point.x + chip.x, y: point.y + chip.y });
  const outside = new Set(data.boxes.filter(box => box.outside).map(box => box.folder));
  const ownerOf = id => id.split('|')[0];
  placed = {
    boxes: new Map(data.boxes.map(box => {
      const node = (box.outside ? graph.children : chip.children).find(child => child.id === box.folder);
      return [box.folder, { ...sizes.get(box.folder), ...(box.outside ? { x: node.x, y: node.y } : shift(node)) }];
    })),
    chip,
    pins: chip.ports.map(pin => ({ ...shift(pin), name: pin.labels[0].text, label: shift({ x: pin.x + pin.labels[0].x, y: pin.y + pin.labels[0].y }), inward: pin.id.includes('|in|') })),
    wires: graph.edges.map((edge, i) => {
      const { startPoint, bendPoints = [], endPoint } = edge.sections[0];
      const inner = !outside.has(ownerOf(wires[i].source)) && !outside.has(ownerOf(wires[i].target));
      return { ...wires[i], points: [startPoint, ...bendPoints, endPoint].map(point => inner ? shift(point) : point) };
    }),
  };
}

function elements() {
  const out = [];
  const text = (x, y, value, size, colour) => out.push({ type: 'text', x, y, text: value, fontSize: size, fontFamily: 3, strokeColor: colour });
  for (const box of data.boxes) {
    const at = placed.boxes.get(box.folder);
    out.push({
      type: 'rectangle', x: at.x, y: at.y, width: at.w, height: at.h, roughness: 0,
      backgroundColor: FILL[box.status], fillStyle: box.checks.some(check => check.stale) ? 'hachure' : 'solid',
      strokeColor: box.outside ? '#adb5bd' : '#343a40', strokeWidth: box.open && !box.own ? 3 : 1,
      strokeStyle: box.outside ? 'dashed' : box.status === 'unwatched' ? 'dotted' : 'solid',
    });
    let y = at.y + PAD;
    for (const [value, size, colour] of header(box)) { text(at.x + PAD, y, value, size, colour); y += height(size); }
    at.ins.forEach((name, i) => text(at.x + 8, at.y + at.top + i * PIN + 3, name, 12, '#1971c2'));
    at.outs.forEach((name, i) => text(at.x + at.w - 8 - width(name, 12), at.y + at.top + i * PIN + 3, name, 12, '#2f9e44'));
  }
  const { chip } = placed;
  out.unshift({ type: 'rectangle', x: chip.x, y: chip.y, width: chip.width, height: chip.height, roughness: 0, strokeWidth: 4, strokeColor: '#212529', backgroundColor: '#f8f9fa', fillStyle: 'solid' });
  text(chip.x + 14, chip.y + 10, data.folder === '.' ? data.repo : data.folder, 18, '#212529');
  for (const pin of placed.pins) {
    const colour = pin.inward ? '#1971c2' : '#2f9e44';
    out.push({ type: 'rectangle', x: pin.x - 5, y: pin.y - 5, width: 10, height: 10, roughness: 0, strokeColor: colour, backgroundColor: colour, fillStyle: 'solid' });
    text(pin.label.x, pin.label.y, pin.name, 12, colour);
  }
  for (const wire of placed.wires) {
    const [first] = wire.points;
    out.push({
      type: 'arrow', x: first.x, y: first.y, points: wire.points.map(point => [point.x - first.x, point.y - first.y]), roughness: 0,
      strokeColor: wire.code ? '#ced4da' : '#495057', strokeStyle: wire.code || wire.outer || wire.backed ? 'solid' : 'dashed',
      strokeWidth: wire.code ? 1 : 1.5, endArrowhead: 'triangle', startArrowhead: null, roundness: null,
    });
  }
  // Fixed seeds keep the strokes still when only colours change.
  return convertToExcalidrawElements(out).map((element, i) => ({ ...element, seed: i + 1 }));
}

function bar() {
  const trail = document.getElementById('trail');
  trail.replaceChildren(...[...data.trail, data.folder].flatMap((folder, i, all) => {
    const name = folder === '.' ? data.repo : folder.split('/').at(-1);
    const node = i === all.length - 1 ? Object.assign(document.createElement('b'), { textContent: name })
      : Object.assign(document.createElement('a'), { textContent: name, onclick: () => go(folder) });
    return i ? [document.createTextNode(' › '), node] : [node];
  }));
  const swatch = (fill, text, style = '') => `<span style="background:${fill};${style}"></span>${text}`;
  document.getElementById('legend').innerHTML = [
    swatch(FILL.passed, 'checks passed'), swatch(FILL.failed, 'a check failed'), swatch(FILL.unmeasured, 'not measured yet'),
    swatch('#fff', 'nothing checks it', 'border-style:dotted'), swatch(`repeating-linear-gradient(45deg,${FILL.passed} 0 2px,#fff 2px 4px)`, 'hatched: code changed since'),
    '&nbsp;&nbsp;wires: solid = code links them · dashed = table only · grey = code use',
    data.everyone.length ? `&nbsp;&nbsp;every station here reads: ${data.everyone.join(', ')}` : '',
  ].join('');
}

async function load(fit) {
  const response = await fetch(`/page?folder=${encodeURIComponent(folderParam())}`);
  const next = await response.json();
  if (next.error) { document.getElementById('trail').textContent = next.error; return; }
  data = next;
  const nextShape = JSON.stringify([data.folder, data.boxes.map(box => [box.folder, measure(box)]), data.arrows]);
  if (nextShape !== shape) { shape = nextShape; await layOut(); }
  bar();
  api.updateScene({ elements: elements() });
  if (fit) api.scrollToContent(undefined, { fitToContent: true, animate: false });
}

function go(folder) {
  history.pushState(null, '', folder === '.' ? '/' : `/?folder=${encodeURIComponent(folder)}`);
  load(true);
}

function open(event) {
  const scene = viewportCoordsToSceneCoords(event, api.getAppState());
  const box = data.boxes.find(box => {
    const at = placed.boxes.get(box.folder);
    return scene.x >= at.x && scene.x <= at.x + at.w && scene.y >= at.y && scene.y <= at.y + at.h;
  });
  if (box && !box.self && (box.open || box.outside)) go(box.folder);
}

const canvas = document.getElementById('canvas');
canvas.addEventListener('dblclick', open);
addEventListener('popstate', () => load(true));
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
