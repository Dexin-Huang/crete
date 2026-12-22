#!/usr/bin/env node
// The map for agents over MCP (stdio): `node structure/view/mcp.mjs [ROOT]`. Every call reads the table, the code and
// the stored check results afresh, so an agent always sees the repository as it is now. It only reads: changing the
// code goes through the gate, and changing the table needs the owner. Without MCP, `--print TOOL [--folder FOLDER] [--piece PIECE]` runs one
// tool once and prints its JSON.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { scan } from '../scan.mjs';
import { validateTable } from '../schema.mjs';
import { diff } from '../draft.mjs';
import { api, map, page } from './state.mjs';
import { measured } from './results.mjs';
import { work, workByPiece } from './work.mjs';
import { readProposals, measure, proposedPage } from './proposals.mjs';

const { values, positionals } = parseArgs({ options: { print: { type: 'string' }, folder: { type: 'string' }, piece: { type: 'string' }, proposal: { type: 'string' } }, allowPositionals: true });
const root = resolve(positionals[0] ?? process.cwd());
const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

function read() {
  const table = JSON.parse(readFileSync(resolve(root, 'structure.json'), 'utf8'));
  const problems = validateTable(table);
  if (problems.length) throw new Error(`structure.json is invalid:\n${problems.join('\n')}`);
  return { table, inventory: scan(root, table), ...measured(root, table), work: workByPiece(table, work(root)) };
}

const folder = { type: 'object', properties: {
  folder: { type: 'string', description: 'Repository folder, "." for the top.' },
  proposal: { type: 'string', description: 'Optional: a proposal name (proposals/<name>.json) to lay over the page.' },
  expand: { type: 'array', items: { type: 'string' }, description: 'Optional: folders to unfold in place; the folders one step below each are boxes too, naming it as their parent.' },
} };
const none = { type: 'object', properties: {} };
const tools = {
  crete_map: {
    description: 'The whole map: every station with its folder, kind, what it does, the data it consumes and produces, the stations it uses and starts, the libraries and programs it uses, its checks with their last results (passed, failed, not measured, stale), and the checker\'s findings.',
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
  crete_api: {
    description: 'One station\'s API, read from its code: what it does, the data it consumes and produces, and every function other stations can call, each with its signature, what its author says it does, and the named types it takes and gives. `inner` lists the functions only its own files use. Read this before calling a station or opening its files.',
    inputSchema: { type: 'object', properties: { piece: { type: 'string', description: 'The station\'s name, as in crete_map.' } }, required: ['piece'] },
    run: ({ piece }) => { const s = read(); return api(s.table, s.inventory, piece); },
  },
  crete_proposals: {
    description: 'Every plan in proposals/<name>.json, measured against the code: its status (not started, building, contradicted, built, failed, worked, invalid), its hypothesis (`why`), each item (a new piece, a removal, a new link between pieces) built or not, the checks that must pass with their last results, and `problems`: where built code went another way. A proposal is { "why", "checks": [check pieces or pieces with their own check], "table": a JSON merge patch (RFC 7386) of structure.json }; agents may write one and land it through the gate like any change. Only the owner turns it into the table.',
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
    description: 'The checker\'s findings: every place the code breaks the table (a link it does not allow, a dead station, a file with no owner). Empty means the code matches the table.',
    inputSchema: none, run: () => read().inventory.problems,
  },
  crete_diff: {
    description: 'Where the code and the table disagree: links the table refuses, permissions no code uses any more, and packages with no station of their own.',
    inputSchema: none, run: () => diff(root, read().table),
  },
};

function answer(method, params) {
  if (method === 'initialize') return { protocolVersion: params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'crete', version } };
  if (method === 'ping') return {};
  if (method === 'tools/list') return { tools: Object.entries(tools).map(([name, { description, inputSchema }]) => ({ name, description, inputSchema })) };
  if (method === 'tools/call') {
    const tool = tools[params?.name];
    if (!tool) throw Object.assign(new Error(`unknown tool ${params?.name}`), { code: -32602 });
    try {
      return { content: [{ type: 'text', text: JSON.stringify(tool.run(params.arguments ?? {}), null, 2) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: error.message }], isError: true };
    }
  }
  throw Object.assign(new Error(`unknown method ${method}`), { code: -32601 });
}

if (values.print) {
  const tool = tools[values.print];
  if (!tool) { console.error(`unknown tool ${values.print}; tools: ${Object.keys(tools).join(', ')}`); process.exit(2); }
  console.log(JSON.stringify(tool.run({ folder: values.folder, piece: values.piece, proposal: values.proposal }), null, 2));
} else createInterface({ input: process.stdin }).on('line', line => {
  if (!line.trim()) return;
  let message;
  try { message = JSON.parse(line); } catch { return process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }) + '\n'); }
  if (message.id === undefined) return;
  let reply;
  try { reply = { result: answer(message.method, message.params) }; } catch (error) { reply = { error: { code: error.code ?? -32603, message: error.message } }; }
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, ...reply }) + '\n');
});
