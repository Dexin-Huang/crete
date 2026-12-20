import { createHash } from 'node:crypto';
import { parseArgs } from 'node:util';
import { mkdirSync, writeFileSync, existsSync, appendFileSync, rmSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { pressure, executeNode, minimize } from './core.mjs';
import { generateNode } from './catalogue-node.mjs';

const { values } = parseArgs({ options: {
  reader: { type: 'string', default: 'node' }, seed: { type: 'string', default: '1' }, cases: { type: 'string', default: '100' },
  output: { type: 'string', default: 'structure/mirror/results' }, 'reader-path': { type: 'string' },
  'max-load': { type: 'string', default: '30' },
} });
const seed = Number(values.seed), cases = Number(values.cases), maxLoad = Number(values['max-load']);
if (!(maxLoad > 0)) throw new Error('Expected --max-load to be a positive number or Infinity');
if (!Number.isSafeInteger(seed) || seed < 0 || !Number.isSafeInteger(cases) || cases < 1 || !['node', 'rust'].includes(values.reader)) throw new Error('Expected --reader node|rust, nonnegative integer --seed and positive --cases');
const adapter = values.reader === 'node' ? { generate: generateNode, evaluate: executeNode } : await import('./rust.mjs');
const replacement = values['reader-path'] ? await import(pathToFileURL(resolve(values['reader-path'])).href) : undefined;
const factory = values.reader === 'node' ? replacement?.createNodeReader : replacement?.default;
let oracleCalls = 0, waitMs = 0;
const started = Date.now();
const evaluate = async sample => {
  waitMs += await pressure(maxLoad);
  const result = await adapter.evaluate(sample, factory, maxLoad);
  oracleCalls++;
  waitMs += (result.checks ?? []).reduce((sum, check) => sum + (check.waitMs ?? 0), 0);
  return result;
};
const counts = { agree: 0, 'silent-miss': 0, 'false-finding': 0, discarded: 0 };
const records = [], saved = new Map();
const output = resolve(values.output);
mkdirSync(join(output, 'fixtures'), { recursive: true });
const target = join(output, `${values.reader}-${seed}-${cases}.json`);
const partial = target + '.partial.jsonl';
if (existsSync(target) || existsSync(partial)) throw new Error(`Refusing to overwrite report: ${target}`);
for (let index = 0; index < cases; index++) {
  const sample = adapter.generate(seed, index), result = await evaluate(sample);
  counts[result.verdict]++;
  const record = { index, shapes: sample.shapes, verdict: result.verdict, silent: result.silent, extra: result.extra, reason: result.reason, globals: [...new Set((result.events ?? []).filter(e => e.global).map(e => `${e.file}:${e.global}`))], childProcessLoaded: (result.actual ?? []).some(e => e.key === 'dependency:node:child_process'), ...(result.verdict === 'discarded' ? { uncovered: result.uncovered, compiler: result.checks?.at(-1) } : {}) };
  if (result.verdict === 'silent-miss' || result.verdict === 'false-finding') {
    record.fixtures = [];
    for (const [kind, keys] of [['silent', result.silent], ['extra', result.extra]]) for (const key of keys) {
      const folder = key.split('\t')[0].split('/').slice(0, -1).join('/') + '/';
      const relevant = values.reader === 'rust' || sample.provenance ? sample.files : Object.fromEntries(Object.entries(sample.files).filter(([file]) => file.startsWith(folder)));
      const signature = JSON.stringify([values.reader, JSON.stringify(relevant).replaceAll(/part\d+/g, 'part'), kind, key.replaceAll(/part\d+/g, 'part')]);
      let name = saved.get(signature);
      if (!name) {
        name = `${values.reader}-${seed}-${index}-${kind}-${record.fixtures.length}.json`;
        const reduced = await minimize(sample, evaluate, { kind, key });
        writeFileSync(join(output, 'fixtures', name), JSON.stringify({ witness: { kind, key }, ...reduced }, null, 2) + '\n');
        saved.set(signature, name);
      }
      record.fixtures.push(name);
    }
  }
  records.push(record);
  appendFileSync(partial, JSON.stringify(record) + '\n');
  if ((index + 1) % 25 === 0) console.error(`${values.reader} seed ${seed}: ${index + 1}/${cases}`);
}
const readerFile = values['reader-path'] ? resolve(values['reader-path']) : new URL(`../readers/${values.reader}.mjs`, import.meta.url);
const readerHash = createHash('sha256').update(readFileSync(readerFile)).digest('hex');
const elapsedMs = Date.now() - started;
const report = { elapsedMs, waitMs, activeMs: elapsedMs - waitMs, oracleCalls, node: process.version, readerHash, reader: values.reader, seed, cases, counts, fixtures: saved.size, silentEdges: records.reduce((n, r) => n + (r.silent?.length ?? 0), 0), falseEdges: records.reduce((n, r) => n + (r.extra?.length ?? 0), 0), records };
writeFileSync(target, JSON.stringify(report, null, 2) + '\n');
rmSync(partial);
console.table([{ reader: values.reader, seed, cases, ...counts, fixtures: saved.size, 'silent-edges': report.silentEdges, 'false-edges': report.falseEdges, seconds: report.elapsedMs / 1000, 'wait-seconds': report.waitMs / 1000 }]);
process.exitCode = counts['silent-miss'] ? 1 : 0;
