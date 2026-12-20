import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, realpathSync, readdirSync } from 'node:fs';
import { tmpdir, loadavg } from 'node:os';
import { dirname, join, relative, extname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createNodeReader } from '../readers/node.mjs';

export async function pressure(limit) {
  const started = Date.now();
  while (loadavg()[0] > limit) {
    console.error(`Waiting: load ${loadavg()[0].toFixed(2)} > ${limit}`);
    await new Promise(resolve => setTimeout(resolve, 15000));
  }
  return Date.now() - started;
}
export function workspace(files) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'crete-mirror-')));
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  }
  return root;
}
export function judge(actual, reported) {
  const unresolved = new Set(reported.filter(e => e.kind === 'computed' || e.kind === 'rejected').map(e => e.file));
  const uncertainFolders = new Set([...unresolved].map(file => dirname(file)));
  const observed = new Set(actual.map(e => `${e.file}\t${e.key}`));
  const predicted = new Set(reported.filter(e => e.key).map(e => `${e.file}\t${e.key}`));
  const missing = [...observed].filter(key => !predicted.has(key));
  const silent = missing.filter(key => !uncertainFolders.has(dirname(key.split('\t')[0])));
  const extra = [...predicted].filter(key => !observed.has(key));
  for (const file of unresolved) if (!missing.some(key => dirname(key.split('\t')[0]) === dirname(file))) extra.push(`${file}\tunresolved`);
  return { verdict: silent.length ? 'silent-miss' : extra.length ? 'false-finding' : 'agree', silent, extra, covered: missing.length - silent.length };
}
export function nodeReader(files, root, factory = createNodeReader) {
  const reader = factory({ root, pieces: { source: { node: { builtins: [] } } }, owner: () => 'source' });
  reader.setup(Object.entries(files).map(([file, text]) => ({ file, text })));
  return Object.entries(files).filter(([file]) => /\.[cm]?[jt]s$/.test(file)).flatMap(([file, text]) => {
    let edges;
    try { edges = reader.edges(file, text); } catch (error) { return [{ file, kind: 'rejected', to: error.message, key: `diagnostic:${error.message}` }]; }
    return edges.map(edge => {
    const key = edge.kind === 'import' || edge.kind === 'external' || (edge.kind === 'invalid' && edge.to.startsWith('node:')) ? `dependency:${edge.to}`
      : ['launch', 'external-program'].includes(edge.kind) ? `launch:${edge.to}` : edge.kind === 'invalid' ? `diagnostic:${edge.to}` : undefined;
    return { file, ...edge, key };
    });
  });
}
export function executeNode(sample, factory) {
  const root = workspace(sample.files);
  try {
    const trace = join(root, 'trace.jsonl');
    const hook = fileURLToPath(new URL('./oracle-node.mjs', import.meta.url));
    const result = spawnSync(process.execPath, ['--experimental-strip-types', '--permission', '--allow-inspector', '--allow-child-process', `--allow-fs-read=${root}`, `--allow-fs-read=${hook}`, `--allow-fs-write=${root}`, '--disable-warning=ExperimentalWarning', '--disable-warning=SecurityWarning', '--import', hook, join(root, sample.entry)], {
      cwd: root, env: { PATH: process.env.PATH, HOME: root, TMPDIR: root, MIRROR_ROOT: root, MIRROR_LOG: trace, NODE_V8_COVERAGE: join(root, 'coverage') }, encoding: 'utf8', timeout: 5000,
    });
    let events = [];
    try { events = readFileSync(trace, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)); } catch {}
    let uncovered = [];
    try {
      uncovered = readdirSync(join(root, 'coverage')).flatMap(file => JSON.parse(readFileSync(join(root, 'coverage', file), 'utf8')).result)
        .filter(script => script.url.startsWith(pathToFileURL(root).href + '/') || script.url.startsWith(root + '/'))
        .flatMap(script => script.functions.flatMap(fn => fn.ranges.filter(range => range.count === 0).map(range => ({ file: script.url, ...range }))));
    } catch { return { verdict: 'discarded', reason: 'Missing V8 coverage: ' + result.stderr, events }; }
    if (uncovered.length) return { verdict: 'discarded', reason: 'Unexecuted V8 ranges', uncovered, events };
    const done = new Set(events.filter(e => e.done).map(e => e.file));
    const expected = Object.keys(sample.files).filter(file => /\.[cm]?[jt]s$/.test(file) && !sample.optional?.includes(file));
    if (result.status !== 0 || expected.some(file => !done.has(file))) return { verdict: 'discarded', reason: result.error?.message ?? (result.stderr.trim() || 'incomplete execution'), events };
    const actual = events.flatMap(e => e.dependency ? [{ file: e.file, key: `dependency:${e.dependency}` }] : e.launch ? [{ file: e.file, key: `launch:${e.launch.replace(/^\/usr\/bin\//, '')}` }] : []);
    const reported = nodeReader(sample.files, root, factory);
    return { ...judge(actual, reported), actual, reported, events };
  } finally { rmSync(root, { recursive: true, force: true }); }
}

// Deletion fixed point: 1-minimal under file and line removal, not a global size optimum.
export async function minimize(sample, evaluate, witness) {
  const retains = async candidate => {
    const result = await evaluate(candidate);
    return result.verdict !== 'discarded' && result[witness.kind]?.includes(witness.key);
  };
  let current = structuredClone(sample), changed = true, attempts = 0;
  while (changed) {
    changed = false;
    const files = Object.keys(current.files);
    const groups = [...new Set(files.map(file => dirname(file)))].filter(dir => dir !== '.' && !current.entry.startsWith(dir + '/')).map(dir => files.filter(file => file.startsWith(dir + '/')));
    for (const removed of [...groups, ...files.filter(file => file !== current.entry).map(file => [file])]) {
      if (!removed.some(file => Object.hasOwn(current.files, file))) continue;
      const candidate = structuredClone(current);
      for (const file of removed) delete candidate.files[file];
      for (const file of Object.keys(candidate.files)) {
        const spellings = removed.flatMap(target => {
          let specifier = relative(dirname(file), target);
          if (!specifier.startsWith('.')) specifier = './' + specifier;
          return [specifier, specifier.slice(0, specifier.length - extname(specifier).length)];
        });
        candidate.files[file] = candidate.files[file].split('\n').filter(line => !spellings.some(specifier => [JSON.stringify(specifier), "'" + specifier + "'"].some(quoted => line.includes(quoted)))).join('\n');
      }
      attempts++;
      if (await retains(candidate)) { current = candidate; changed = true; }
    }
    for (const file of Object.keys(current.files)) {
      let lines = current.files[file].split('\n');
      for (let size = Math.max(1, Math.floor(lines.length / 2)); size >= 1; size = Math.floor(size / 2)) {
        for (let start = 0; start < lines.length;) {
          const next = lines.slice(0, start).concat(lines.slice(start + size));
          const candidate = structuredClone(current); candidate.files[file] = next.join('\n');
          if (candidate.files[file] === current.files[file]) { start += size; continue; }
          attempts++;
          if (await retains(candidate)) { current = candidate; lines = next; changed = true; } else start += size;
        }
      }
    }
  }
  return { sample: current, attempts, result: await evaluate(current) };
}
