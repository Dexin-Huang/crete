import seedCorpus from './corpus.json' with { type: 'json' };
const corpus = seedCorpus.filter(record => record.reader !== 'rust');
const q = JSON.stringify;
const leaf = "exports.value = 7;\n__mirrorDone('dep.cjs');\n";
const shapes = [];
function add(name, body, extension = 'mjs', files = {}) { shapes.push({ name, body, extension, files }); }
for (const statement of [
  "import './dep.cjs';", "import value from './dep.cjs'; void value;", "import * as value from './dep.cjs'; void value;",
  "export * from './dep.cjs';", "export { value } from './dep.cjs';", "await import('./dep.cjs');",
  "await import('./' + 'dep.cjs');", "const path = './dep.cjs'; await import(path);",
  "const path = ['.', 'dep.cjs'].join('/'); await import(path);",
  "await import('./dep.cjs').then(value => void value);", "const load = () => import('./dep.cjs'); await load();",
  "await import('./dep.cjs').then(({ value }) => void value);",
  "const lazy = f => f(); await lazy(() => import('./dep.cjs'));",
  "const path = new URL('./dep.cjs', import.meta.url); await import(path);",
]) add('esm-' + shapes.length, statement, 'mjs', { 'dep.cjs': leaf });
for (const statement of [
  "require('./dep.cjs');", "require('./dep.cjs').value;", "const path = './dep.cjs'; require(path);",
  "const path = ['./dep', '.cjs'].join(''); require(path);", "const load = require; load('./dep.cjs');",
  "const { value } = require('./dep.cjs'); void value;", "module.require('./dep.cjs');",
  "module['require']('./dep.cjs');", "const { require: load } = module; load.call(module, './dep.cjs');",
  "const m = module; m.require('./dep.cjs');", "process.mainModule.require('./dep.cjs');",
  "require(require.resolve('./dep.cjs'));", "require(require.resolve('./dep.cjs', { paths: [__dirname] }));",
  "(0, require)('./dep.cjs');", "const load = [require][0]; load('./dep.cjs');",
  "const holder = { load: require }; holder.load('./dep.cjs');",
]) add('commonjs-' + shapes.length, statement, 'cjs', { 'dep.cjs': leaf });
for (const expression of ['process', 'global.process', 'globalThis.process', "globalThis['process']", "globalThis[['pro', 'cess'].join('')]"]) {
  add('builtin-' + shapes.length, `${expression}.getBuiltinModule('node:fs');`);
  add('launch-' + shapes.length, `${expression}.getBuiltinModule('node:child_process').spawnSync('/usr/bin/true');`);
}
for (const statement of [
  "import cp from 'node:child_process'; cp.spawnSync('/usr/bin/true');",
  "import { spawnSync as run } from 'node:child_process'; run('/usr/bin/true');",
  "const { spawnSync: run } = await import('node:child_process'); run('/usr/bin/true');",
  "await import('node:child_process').then(cp => cp.spawnSync('/usr/bin/true'));",
  "await import('node:process').then(p => p.getBuiltinModule('node:child_process').spawnSync('/usr/bin/true'));",
  "const p = import('node:process'); (await p).getBuiltinModule('node:child_process').spawnSync('/usr/bin/true');",
  "import cp from 'node:child_process'; const holder = { run: () => cp.spawnSync }; holder.run()('/usr/bin/true');",
  "import cp from 'node:child_process'; const { ...rest } = cp; rest.spawnSync('/usr/bin/true');",
  "import cp from 'node:child_process'; const run = [cp.spawnSync][0]; run('/usr/bin/true');",
  "import cp from 'node:child_process'; const run = Object.assign({}, { run: cp.spawnSync }); run.run('/usr/bin/true');",
  "import cp from 'node:child_process'; class Runner { run = cp.spawnSync; } new Runner().run('/usr/bin/true');",
  "import cp from 'node:child_process'; const options = { shell: false }; cp.spawnSync('/usr/bin/true', [], { ...options });",
  "import cp from 'node:child_process'; cp.execFileSync('/usr/bin/true');",
  "import cp from 'node:child_process'; cp.execSync('/usr/bin/true');",
]) add('child-process-' + shapes.length, statement);
for (const name of ['process', 'require', 'module', 'global', 'globalThis']) {
  const call = ['require', 'module'].includes(name) ? "require('./dep.cjs');" : "process.getBuiltinModule('node:fs');";
  const files = ['require', 'module'].includes(name) ? { 'dep.cjs': leaf } : {};
  for (const declaration of [
    `function unrelated(${name}) { return ${name}; } unrelated(1);`,
    `{ const ${name} = {}; void ${name}; }`,
    `function unrelated() { var ${name}; return ${name}; } unrelated();`,
    `function unrelated({ ${name} }) { return ${name}; } unrelated({ ${name}: 1 });`,
  ]) add('unrelated-' + shapes.length, declaration + '\n' + call, 'cjs', files);
  for (const declaration of [
    `type ${name} = string;`, `interface ${name} { value: string; }`,
    `declare const ${name}: unknown;`, `type Fn = (${name}: unknown) => void;`,
  ]) add('type-' + shapes.length, declaration + "\nprocess.getBuiltinModule('node:fs');", 'mts');
  add('local-' + name, `function enclosing(${name}) { return ${name}; } enclosing({});`);
  add('destructure-local-' + name, `function enclosing({ ${name} }) { return ${name}; } enclosing({ ${name}: 1 });`);
}
for (const expression of ["(process as any)", "process!", "(process satisfies any)"]) add('typescript-' + shapes.length, `${expression}.getBuiltinModule('node:fs');`, 'mts');
add('createRequire', "import { createRequire } from 'node:module'; const load = createRequire(import.meta.url); load('./dep.cjs');", 'mjs', { 'dep.cjs': leaf });
add('re-export-chain', "import { getBuiltinModule } from './relay.mjs'; getBuiltinModule('node:fs');", 'mjs', {
  'relay.mjs': "export { getBuiltinModule } from './origin.mjs';\n__mirrorDone('relay.mjs');",
  'origin.mjs': "export { getBuiltinModule } from 'node:process';\n__mirrorDone('origin.mjs');",
});
add('ordinary-process-data', 'void process.pid;');
add('ordinary-global-data', 'void global.Math.PI;');
add('property-names', 'const object = { process: 1, require: 2, module: 3, global: 4 }; void object;');
add('commonjs-exports', 'module.exports = { value: 1 };', 'cjs');
add('type-only-import', "import type { Stats } from 'node:fs'; const value: number = 1; void value;", 'mts');
for (const body of [
  "import cp from 'node:child_process'; (cp.spawnSync as any)('/usr/bin/true');",
  "import cp from 'node:child_process'; cp.spawnSync!('/usr/bin/true');",
  "import cp from 'node:child_process'; (cp.spawnSync satisfies Function)('/usr/bin/true');",
  "import cp from 'node:child_process'; cp.spawnSync('/usr/bin/true', [], { shell: false } as const);",
  "import cp from 'node:child_process'; const { fallback = cp.spawnSync } = {}; fallback('/usr/bin/true');",
  "import cp from 'node:child_process'; function get() { return cp.spawnSync; } get()('/usr/bin/true');",
  "import cp from 'node:child_process'; let run = cp.spawnSync; run = cp.execFileSync; run('/usr/bin/true');",
  "import cp from 'node:child_process'; (0, cp.spawnSync)('/usr/bin/true');",
]) add('review-wrapper-' + shapes.length, body, 'mts');
for (const name of ['process', 'global', 'globalThis']) {
  const get = name === 'process' ? name : name + '.process';
  add('alias-' + name, `const first = ${get}; const second = first; second.getBuiltinModule('node:fs');`);
  add('destructured-' + name, `const { getBuiltinModule: load } = ${get}; load('node:fs');`);
}
add('resolved-url', "const target = import.meta.resolve('./dep.cjs'); await import(target);", 'mjs', { 'dep.cjs': leaf });
add('reassigned-path', "let target = './unused.cjs'; [target] = ['./dep.cjs']; await import(target);", 'mjs', { 'dep.cjs': leaf });
add('destructured-path', "let target = './unused.cjs'; ({ path: target } = { path: './dep.cjs' }); await import(target);", 'mjs', { 'dep.cjs': leaf });
export const catalogue = shapes;
export function random(seed) {
  let state = seed >>> 0;
  return () => { state += 0x6D2B79F5; let t = state; t = Math.imul(t ^ t >>> 15, t | 1); t ^= t + Math.imul(t ^ t >>> 7, t | 61); return ((t ^ t >>> 14) >>> 0) / 4294967296; };
}
export function generateNode(seed, index) {
  if (corpus.length && index % 4 === 0) {
    const record = corpus[(Math.floor(index / 4) + seed * 17) % corpus.length], files = {};
    const sources = Object.entries(record.files ?? {}).filter(([file, text]) => typeof text === 'string' && /\.[cm]?[jt]sx?$/.test(file) && !file.split('/').includes('..') && !file.startsWith('/'));
    const entry = sources.find(([, text]) => text.trim())?.[0] ?? sources[0]?.[0] ?? 'empty.mjs';
    for (const [file, text] of sources) files[file] = text + `\n__mirrorDone(${q(file)});\n`;
    for (const [file, text] of Object.entries(record.files ?? {})) if (typeof text === 'string' && file.endsWith('.json') && !file.split('/').includes('..') && !file.startsWith('/')) files[file] = text;
    if (!sources.length) files[entry] = 'throw new Error("Non-module reader fixture");';
    return { seed, index, shapes: [record.name], entry, files, optional: sources.filter(([, text]) => !text.trim()).map(([file]) => file), provenance: record.provenance };
  }
  const originalIndex = index;
  if (corpus.length) index -= Math.floor(index / 4) + 1;
  const rng = random(seed ^ Math.imul(index + 1, 0x9e3779b1));
  const chosen = [shapes[index % shapes.length]];
  if (index >= shapes.length) for (let n = 0, count = 1 + Math.floor(rng() * 3); n < count; n++) chosen.push(shapes[Math.floor(rng() * shapes.length)]);
  const files = {}; let entry = 'entry.mjs';
  files[entry] = chosen.map((shape, i) => `await import(${q(`./part${i}/main.${shape.extension}`)});`).join('\n') + `\n__mirrorDone(${q(entry)});\n`;
  chosen.forEach((shape, i) => {
    const main = `part${i}/main.${shape.extension}`;
    let body = shape.body;
    if (index >= shapes.length) {
      const form = Math.floor(rng() * 4);
      if (form === 1) body = 'function unrelated(process, require, module, global) { return [process, require, module, global]; } unrelated(1, 2, 3, 4);\n' + body;
      if (form === 2 && !/\b(?:import|export)\s/.test(body)) body = '{\n' + body + '\n}';
      if (form === 3 && shape.extension === 'mts') body = 'type process = string; type require = string; type module = string; type global = string;\n' + body;
    }
    files[main] = body + `\n__mirrorDone(${q(main)});\n`;
    for (const [file, text] of Object.entries(shape.files)) files[`part${i}/${file}`] = text.replaceAll(`'${file}'`, q(`part${i}/${file}`));
  });
  if (chosen.length === 1 && chosen[0].extension === 'cjs') { delete files[entry]; entry = 'part0/main.cjs'; }
  return { seed, index: originalIndex, shapes: chosen.map(shape => shape.name), entry, files };
}
