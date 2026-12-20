#!/usr/bin/env node
// The owner's live view of one repository: `node structure/view/server.mjs [ROOT] [--port N]`, then open the printed
// address. Pages are drawn from the table and the scanned code only. Box colours come from checks this server runs
// itself, and only checks the table marks `safe`; each result is kept with its time and commit in the repository's
// git directory (crete/checks.json), so it survives restarts and is never part of the tracked tree.
import { spawn, execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync, renameSync, statSync, existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { basename, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { scan } from '../scan.mjs';
import { validateTable } from '../schema.mjs';
import { isStale, page } from './state.mjs';

const TIMEOUT_MS = 30 * 60 * 1000;
const TAIL = 8000;
const { values, positionals } = parseArgs({ options: { port: { type: 'string', default: '4180' } }, allowPositionals: true });
const root = resolve(positionals[0] ?? process.cwd());
const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
const store = join(resolve(root, git('rev-parse', '--git-common-dir')), 'crete', 'checks.json');
const results = existsSync(store) ? JSON.parse(readFileSync(store, 'utf8')) : {};
const running = new Set(), queue = [], listeners = new Set();
let table, inventory, head, tableStamp, stale = new Set();

function save() {
  mkdirSync(join(store, '..'), { recursive: true });
  writeFileSync(store + '.tmp', JSON.stringify(results, null, 2));
  renameSync(store + '.tmp', store);
}

function notify() { for (const response of listeners) response.write('data: change\n\n'); }

function changedSince(commit) {
  try { return git('diff', '--name-only', commit, 'HEAD').split('\n').filter(Boolean); } catch { return; }
}

function refresh() {
  const nowHead = git('rev-parse', 'HEAD');
  const nowStamp = statSync(join(root, 'structure.json')).mtimeMs;
  if (nowHead === head && nowStamp === tableStamp) return;
  const next = JSON.parse(readFileSync(join(root, 'structure.json'), 'utf8'));
  const problems = validateTable(next);
  if (problems.length) { console.error(`structure.json is invalid; keeping the last view:\n${problems.join('\n')}`); tableStamp = nowStamp; return; }
  [table, inventory, head, tableStamp] = [next, scan(root, next), nowHead, nowStamp];
  for (const [name, row] of Object.entries(table.pieces)) if (row.command) results[name] ? judge(name) : enqueue(name);
  notify();
  runNext();
}

function enqueue(name) {
  if (table.pieces[name].safe === true && !running.has(name) && !queue.includes(name)) queue.push(name);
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
  const row = table.pieces[name];
  if (row?.safe !== true) return runNext();
  running.add(name);
  notify();
  const at = Date.now(), commit = head;
  const child = spawn('/bin/sh', ['-c', row.command], { cwd: root, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let tail = '', timedOut = false;
  const keep = chunk => { tail = (tail + chunk).slice(-TAIL); };
  child.stdout.on('data', keep);
  child.stderr.on('data', keep);
  const timer = setTimeout(() => { timedOut = true; try { process.kill(-child.pid, 'SIGKILL'); } catch {} }, TIMEOUT_MS);
  child.on('close', code => {
    clearTimeout(timer);
    running.delete(name);
    results[name] = { command: row.command, result: timedOut ? 'timeout' : code === 0 ? 'passed' : 'failed', exitCode: code, at, durationMs: Date.now() - at, head: commit, tail };
    judge(name);
    save();
    notify();
    runNext();
  });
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
      const body = { repo: basename(root), head, ...page(table, inventory, url.searchParams.get('folder') ?? '.', { results, stale, running }) };
      response.writeHead(200, { 'content-type': 'application/json' });
      return response.end(JSON.stringify(body));
    } catch (error) {
      response.writeHead(404, { 'content-type': 'application/json' });
      return response.end(JSON.stringify({ error: error.message }));
    }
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
  console.log(`View of ${root}: http://127.0.0.1:${server.address().port}/`);
});
