#!/usr/bin/env node
// The map for agents over MCP (stdio): `node structure/view/mcp.mjs [ROOT]`. Every call reads the table, the code and
// the stored check results as they are now; the code is scanned again only when a tracked file or the table changed. It only reads: changing the
// code goes through the gate, and changing the table needs the owner. Without MCP, `--print TOOL [--folder FOLDER] [--piece PIECE] [--file FILE] [--data NAME] [--kind KIND]` runs one
// tool once and prints its JSON.
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { scan } from '../scan.mjs';
import { validateTable } from '../schema.mjs';
import { diff, draft } from '../draft.mjs';
import { outdated } from '../described.mjs';
import { gapReport, gapsOf } from '../gaps.mjs';
import { api, data, map, page } from './state.mjs';
import { serve } from './stdio.mjs';
import { git, historyOf, measured } from './results.mjs';
import { inside } from './inside.mjs';
import { brief } from './brief.mjs';
import { roads } from './roads.mjs';
import { stampOf, strays } from '../tracked.mjs';
import { readTable } from '../table.mjs';
import { work, workByPiece } from './work.mjs';
import { readProposals, measure, proposedPage } from './proposals.mjs';

const { values, positionals } = parseArgs({ options: { print: { type: 'string' }, folder: { type: 'string' }, piece: { type: 'string' }, file: { type: 'string' }, data: { type: 'string' }, proposal: { type: 'string' }, kind: { type: 'string' } }, allowPositionals: true });
const root = resolve(positionals[0] ?? process.cwd());
const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

let last = {};
function read() {
  // A project with no table yet is read by the one its code drafts.
  const drafted = !existsSync(resolve(root, 'structure.json')), stated = drafted ? undefined : readTable(root);
  // Taken before the scan: a file changed while it runs makes the next call scan again.
  const stamp = JSON.stringify(stated) + stampOf(root), table = stated ?? (stamp === last.stamp ? last.table : draft(root));
  const problems = validateTable(table);
  if (problems.length) throw new Error(`structure.json is invalid:\n${problems.join('\n')}`);
  const head = git(root, 'rev-parse', 'HEAD');
  if (stamp !== last.stamp) last = { ...last, stamp, table, inventory: scan(root, table) };
  if (head !== last.head) last = { ...last, head, history: historyOf(root) };
  return { drafted, table, inventory: last.inventory, ...measured(root, table), work: workByPiece(table, work(root)), history: last.history };
}

const folder = { type: 'object', properties: {
  folder: { type: 'string', description: 'Repository folder, "." for the top.' },
  proposal: { type: 'string', description: 'Optional: a proposal name (proposals/<name>.json) to lay over the page.' },
  expand: { type: 'array', items: { type: 'string' }, description: 'Optional: folders to unfold in place; the folders one step below each are boxes too, naming it as their parent.' },
} };
const none = { type: 'object', properties: {} };
const tools = {
  crete_brief: {
    description: 'Start here: the whole project on one short page, also for a project with no structure.json yet. Every part with its folder, what it does, the data it takes and gives, the database tables and other stores (files, browser storage) it keeps and who else fills or reads them, whose code it uses and which branch is changing it now; the checks; how much does not fit the map; and the left-over files. The other tools answer one question about one part; crete_map is everything at once, and long.',
    inputSchema: none, run: () => { const { drafted, table, inventory, work } = read(); return brief(root, table, inventory, gapsOf(table, inventory, strays(root)), { drafted, work }); },
  },
  crete_map: {
    description: 'The whole map: every station with its folder, kind, what it does, the data it consumes and produces, the stations it uses and starts, the libraries and programs it uses, its size (source files, lines, test lines, commits that changed it), how many promises it makes (crete_api lists them), its checks with their last results (passed, failed, not measured, stale), and the checker\'s findings.',
    inputSchema: none, run: () => { const s = read(); return map(s.table, s.inventory, s); },
  },
  crete_page: {
    description: 'One folder as the owner sees it: the boxes one level below it, the outside boxes they connect to, the arrows between them with the data they carry, and each box\'s status.',
    inputSchema: folder, run: ({ folder: at = '.', proposal: name, expand = [] }) => {
      const s = { ...read(), expand };
      if (!name) return page(s.table, s.inventory, at, s);
      const found = readProposals(root).find(item => item.name === name);
      if (!found?.proposal) throw new Error(`no readable proposal ${name} in proposals/`);
      return proposedPage(root, s.table, s.inventory, found.proposal, at, s);
    },
  },
  crete_roads: {
    description: 'How the stations connect, checks apart: every pair that touch, with the data the table says passes between them (and whether the code confirms it) and how the code of each uses the other (files that import or launch it, counted, or named with `piece`; and its database tables they touch). `shape` sums the whole up: how many stations and roads, the share of the code in the largest station, roads with no data named on them, and loops of stations that all depend on each other. Pass `piece` for one station\'s roads. Read it to see what a change will reach, before placing a new station, and to judge whether a change made the project more or less modular.',
    inputSchema: { type: 'object', properties: { piece: { type: 'string', description: 'Optional: one station, as in crete_map.' } } },
    run: ({ piece }) => { const s = read(); return roads(s.table, s.inventory, { piece, history: s.history }); },
  },
  crete_api: {
    description: 'One station\'s API, read from its code: what it does, what it promises (each rule it must keep, with the test that proves it), the data it consumes and produces, and every function other stations can call, each with its signature, what its author says it does, and the named types it takes and gives, the columns of every database table it creates, and `stores`: every other place it keeps data (files, folders, browser storage), with the files that put and take there and the other stations that do. `inner` lists the functions only its own files use. Read this before calling a station, changing it or opening its files.',
    inputSchema: { type: 'object', properties: { piece: { type: 'string', description: 'The station\'s name, as in crete_map.' } }, required: ['piece'] },
    run: ({ piece }) => { const s = read(); return api(s.table, s.inventory, piece); },
  },
  crete_inside: {
    description: 'What one station looks like inside, read from its code and git, nothing declared: every source file, largest first, with its lines, how many commits changed it, the station\'s own files it uses and is used by, the other stations it uses and those that use it, its libraries and programs, the database tables its SQL creates, alters, writes or reads (with `part` when the table is another station\'s: a dependency the map does not show), and its largest functions with their lines and tables. Pass `file` for every function of one file. Use it to find where to work without opening files, and to see where a large station divides.',
    inputSchema: { type: 'object', properties: { piece: { type: 'string', description: 'The station\'s name, as in crete_map.' }, file: { type: 'string', description: 'Optional: one of its files, as listed here.' } }, required: ['piece'] },
    run: ({ piece, file }) => { const s = read(); return inside(s.table, s.inventory, piece, { history: s.history, file }); },
  },
  crete_data: {
    description: 'The shape of one piece of data: every field of the type an artifact carries, and of every type inside it, as the code has them now against the copy the owner approved in the table (approved, differs, not approved yet), and which stations it goes from and to. Takes an artifact or a type name. Use it to know what crosses a wire, and to check a claim that a change kept or made a shape.',
    inputSchema: { type: 'object', properties: { name: { type: 'string', description: 'An artifact from crete_map, or a type such as protocol::RunResult from crete_api.' } }, required: ['name'] },
    run: ({ name }) => { const s = read(); return data(s.table, s.inventory, name); },
  },
  crete_proposals: {
    description: 'Every plan in proposals/<name>.json, measured against the code: its status (not started, building, contradicted, built, failed, worked, invalid), its hypothesis (`why`), each item (a new piece, a removal, a new link between pieces, a planned data shape or database table) built or not, the checks that must pass with their last results, and `problems`: where built code went another way. A proposal is { "why", "checks": [check pieces or pieces with their own check], "table": a JSON merge patch (RFC 7386) of structure.json }; agents may write one and land it through the gate like any change. Only the owner turns it into the table.',
    inputSchema: none, run: () => {
      const s = read(), state = { ...s, before: s.inventory };
      return readProposals(root).map(({ name, proposal, error }) => ({ name, ...(error ? { status: 'invalid', problems: [error] } : measure(root, s.table, proposal, state)) }));
    },
  },
  crete_work: {
    description: 'Work under way, as measured: every workspace (one per branch someone is working on) with the files it changed against main, the stations those files belong to, when it last changed, and what the gate last did with it (waiting, landed, rejected with the reason). Look here before starting so two workers do not change the same station.',
    inputSchema: none, run: () => {
      const { table } = read(), items = work(root), byPiece = workByPiece(table, items);
      return items.map(item => ({ ...item, stations: Object.keys(byPiece).filter(name => byPiece[name].some(entry => entry.name === item.name)) }));
    },
  },
  crete_check: {
    description: 'The checker\'s findings: every place the code breaks the table (a link it does not allow, a dead station, a file with no owner, a data shape or database table that differs from the approved one). Empty means the code matches the table.',
    inputSchema: none, run: () => read().inventory.problems,
  },
  crete_gaps: {
    description: 'What does not fit: every file in the project held against the map, and what breaks it, is excused from it, belongs to nothing (left-over files), cannot be read or followed, or has no check. By default the number of each kind, in the order to clean them up, with what it means and how to close it, and the numbers of every station; pass `piece` or `kind` for the list itself. An empty crete_check speaks only for what was read; this says what was not. The gate refuses a change that adds any.',
    inputSchema: { type: 'object', properties: { piece: { type: 'string', description: 'Optional: one station, as in crete_map.' }, kind: { type: 'string', description: 'Optional: one kind, as listed here.' } } },
    run: ({ piece, kind }) => {
      const { table, inventory } = read();
      if (piece !== undefined && !table.pieces[piece]) throw new Error(`no piece named ${piece}`);
      return gapReport(gapsOf(table, inventory, strays(root)), { piece, kind });
    },
  },
  crete_descriptions: {
    description: 'The descriptions to reread: each part whose connections changed, or a quarter of whose functions came or went, since its one-line description was last held to the code, with what changed. No tool can judge a sentence: read the part, then correct the line, or, when it still holds, say `Described: <part>` in your commit message. The first call on a project reads its code at each commit that wrote a description and can take minutes; later ones do not.',
    inputSchema: none, run: () => { const { table, inventory } = read(); return outdated(root, table, inventory); },
  },
  crete_diff: {
    description: 'Where the code and the table disagree: links the table refuses, permissions no code uses any more, and packages with no station of their own.',
    inputSchema: none, run: () => diff(root, read().table),
  },
};

if (values.print) {
  const tool = tools[values.print];
  if (!tool) { console.error(`unknown tool ${values.print}; tools: ${Object.keys(tools).join(', ')}`); process.exit(2); }
  const said = tool.run({ folder: values.folder, piece: values.piece, file: values.file, name: values.data, proposal: values.proposal, kind: values.kind });
  console.log(typeof said === 'string' ? said : JSON.stringify(said, null, 2));
} else await serve(tools, { name: 'crete', version });
