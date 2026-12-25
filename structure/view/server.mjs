#!/usr/bin/env node
// The owner's live view of one repository: `node structure/view/server.mjs [ROOT] [--port N] [--run-checks]`, then open
// the printed address. Pages are drawn from the table and the scanned code only. Running a check runs the repository's
// own code, so this server runs none unless started with --run-checks, and then only checks the table marks `safe`.
// Box colours come from those results; each is kept with its time and commit in the repository's git directory
// (crete/checks.json), so it survives restarts and is never part of the tracked tree.
import { execFile, spawn } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync, renameSync, statSync, existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { scan } from '../scan.mjs';
import { checkOf, validateTable } from '../schema.mjs';
import { readTable } from '../table.mjs';
import { api, data, isStale, page, map } from './state.mjs';
import { git as gitIn, storeOf, changedSince as changedIn, historyOf } from './results.mjs';
import { inside } from './inside.mjs';
import { roads } from './roads.mjs';
import { work as workIn, workByPiece } from './work.mjs';
import { addedData, readProposals, measure, proposedPage } from './proposals.mjs';

const TIMEOUT_MS = 30 * 60 * 1000;
const TAIL = 8000;
const { values, positionals } = parseArgs({ options: { port: { type: 'string', default: '4180' }, 'run-checks': { type: 'boolean', default: false } }, allowPositionals: true });
const runsChecks = values['run-checks'];
const root = resolve(positionals[0] ?? process.cwd());
const git = (...args) => gitIn(root, ...args);
const store = storeOf(root);
const results = {};
const running = new Set(), queue = [], listeners = new Set();
let table, inventory, history, head, tableStamp, storeStamp, stale = new Set(), work = {}, workStamp, outdated = [], reading, again;
// Checks run as the gate runs them: nothing of the terminal this server was started from reaches them.
const checkEnv = Object.fromEntries(['PATH', 'HOME', 'TMPDIR', 'LANG', 'RUSTUP_HOME', 'CARGO_HOME'].flatMap(name => process.env[name] === undefined ? [] : [[name, process.env[name]]]));

// A landing stores the results of the checks its gate ran: the later result of a check is the one that counts.
function absorb() {
  const stamp = existsSync(store) ? statSync(store).mtimeMs : undefined;
  if (stamp === undefined || stamp === storeStamp) return [];
  storeStamp = stamp;
  const found = Object.entries(JSON.parse(readFileSync(store, 'utf8'))).filter(([name, result]) => !(results[name]?.at >= result.at));
  for (const [name, result] of found) results[name] = result;
  return found.map(([name]) => name);
}

function save() {
  absorb();
  mkdirSync(join(store, '..'), { recursive: true });
  writeFileSync(store + '.tmp', JSON.stringify(results, null, 2));
  renameSync(store + '.tmp', store);
  storeStamp = statSync(store).mtimeMs;
}

function notify() { for (const response of listeners) response.write('data: change\n\n'); }

const changedSince = commit => changedIn(root, commit);

// Work under way changes without a commit here: look at the workspaces on every tick.
function watchWork() {
  const items = workIn(root), stamp = JSON.stringify(items);
  if (stamp === workStamp) return;
  [work, workStamp] = [workByPiece(table, items), stamp];
  notify();
}

// Which descriptions to reread takes reading old commits, so another process does it and the page never waits.
function readDescriptions() {
  if (reading) { again = true; return; }
  reading = true;
  execFile(process.execPath, [fileURLToPath(new URL('../cli.mjs', import.meta.url)), 'descriptions', '--json', root], { maxBuffer: 1 << 28 }, (error, stdout) => {
    reading = false;
    if (error) console.error(`descriptions: ${error.message}`);
    else { outdated = JSON.parse(stdout); notify(); }
    if (again) { again = false; readDescriptions(); }
  });
}

function refresh() {
  const nowHead = git('rev-parse', 'HEAD');
  let next, problems;
  try { next = readTable(root); problems = validateTable(next); } catch (error) { if (error.constructor !== Error) throw error; problems = [error.message]; }
  const nowStamp = JSON.stringify(next ?? problems);
  const measured = absorb().filter(name => table?.pieces[name] && checkOf(table.pieces[name]));
  if (nowHead === head && nowStamp === tableStamp) {
    for (const name of measured) judge(name);
    if (measured.length) { notify(); runNext(); }
    return table && watchWork();
  }
  if (problems.length) { console.error(`structure.json is invalid; keeping the last view:\n${problems.join('\n')}`); tableStamp = nowStamp; return; }
  [table, inventory, history, head, tableStamp] = [next, scan(root, next), historyOf(root), nowHead, nowStamp];
  for (const [name, row] of Object.entries(table.pieces)) if (checkOf(row)) results[name] ? judge(name) : enqueue(name);
  workStamp = undefined;
  readDescriptions();
  watchWork();
  notify();
  runNext();
}

function enqueue(name) {
  if (runsChecks && checkOf(table.pieces[name]).safe && !running.has(name) && !queue.includes(name)) queue.push(name);
}

function judge(name) {
  const changed = changedSince(results[name].head);
  if (changed && !isStale(table, name, results[name], changed)) return stale.delete(name);
  stale.add(name);
  enqueue(name);
}

function runNext() {
  if (running.size || !queue.length) return;
  const name = queue.shift();
  const check = table.pieces[name] && checkOf(table.pieces[name]);
  if (check?.safe !== true) return runNext();
  running.add(name);
  notify();
  const at = Date.now(), commit = head;
  const child = spawn('/bin/sh', ['-c', check.command], { cwd: root, env: checkEnv, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let tail = '', timedOut = false;
  const keep = chunk => { tail = (tail + chunk).slice(-TAIL); };
  child.stdout.on('data', keep);
  child.stderr.on('data', keep);
  const timer = setTimeout(() => { timedOut = true; try { process.kill(-child.pid, 'SIGKILL'); } catch {} }, TIMEOUT_MS);
  child.on('close', code => {
    clearTimeout(timer);
    running.delete(name);
    results[name] = { command: check.command, result: timedOut ? 'timeout' : code === 0 ? 'passed' : 'failed', exitCode: code, at, durationMs: Date.now() - at, head: commit, tail };
    judge(name);
    save();
    notify();
    runNext();
  });
}

// Proposals are measured again only when the code, the table, a proposal or a check result changed.
let measuredKey, measuredProposals;
function proposals() {
  const read = readProposals(root), key = JSON.stringify([head, tableStamp, read, results, [...stale]]);
  if (key !== measuredKey) {
    const state = { results, stale, before: inventory };
    measuredProposals = read.map(({ name, proposal, error }) => ({ name, ...(error ? { status: 'invalid', items: [], checks: [], problems: [error] } : measure(root, table, proposal, state)) }));
    measuredKey = key;
  }
  return measuredProposals;
}

const files = { '/': ['page.html', 'text/html'], '/page.mjs': ['page.mjs', 'text/javascript'] };
const server = createServer((request, response) => {
  const url = new URL(request.url, 'http://localhost');
  if (files[url.pathname]) {
    const [file, type] = files[url.pathname];
    response.writeHead(200, { 'content-type': `${type}; charset=utf-8` });
    return response.end(readFileSync(new URL(file, import.meta.url)));
  }
  if (url.pathname === '/page') {
    try {
      const folder = url.searchParams.get('folder') ?? '.', state = { results, stale, running, work, expand: (url.searchParams.get('expand') ?? '').split(',').filter(Boolean) };
      const name = url.searchParams.get('proposal'), proposal = name && readProposals(root).find(item => item.name === name);
      if (name && !proposal?.proposal) throw new Error(`no readable proposal ${name}`);
      const shown = proposal ? { proposal: { name, ...proposals().find(item => item.name === name), adds: addedData(table, proposal.proposal) }, ...proposedPage(root, table, inventory, proposal.proposal, folder, state) } : page(table, inventory, folder, state);
      const body = { repo: basename(root), head, runsChecks, outdated, proposals: proposals().map(({ name, status }) => ({ name, status })), ...shown };
      response.writeHead(200, { 'content-type': 'application/json' });
      return response.end(JSON.stringify(body));
    } catch (error) {
      response.writeHead(404, { 'content-type': 'application/json' });
      return response.end(JSON.stringify({ error: error.message }));
    }
  }
  const sheet = { '/roads': ask => roads(table, inventory, { piece: ask('piece') ?? undefined, history }), '/api': ask => api(table, inventory, ask('piece')), '/data': ask => data(table, inventory, ask('name')), '/inside': ask => inside(table, inventory, ask('piece'), { history, file: ask('file') ?? undefined }) }[url.pathname];
  if (sheet) {
    try {
      const body = JSON.stringify(sheet(name => url.searchParams.get(name)));
      response.writeHead(200, { 'content-type': 'application/json' });
      return response.end(body);
    } catch (error) {
      response.writeHead(404, { 'content-type': 'application/json' });
      return response.end(JSON.stringify({ error: error.message }));
    }
  }
  if (url.pathname === '/map') {
    response.writeHead(200, { 'content-type': 'application/json' });
    return response.end(JSON.stringify({ repo: basename(root), head, ...map(table, inventory, { results, stale, running, work, history }) }));
  }
  if (url.pathname === '/proposals') {
    response.writeHead(200, { 'content-type': 'application/json' });
    return response.end(JSON.stringify(proposals()));
  }
  if (url.pathname === '/events') {
    response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    listeners.add(response);
    return request.on('close', () => listeners.delete(response));
  }
  response.writeHead(404).end();
}).listen(Number(values.port), '127.0.0.1', () => {
  refresh();
  setInterval(refresh, 2000);
  console.log(`View of ${root}: http://127.0.0.1:${server.address().port}/${runsChecks ? ' (running its safe checks)' : ' (running no checks: --run-checks to measure)'}`);
});
