import { appendFileSync } from 'node:fs';
import { registerHooks, createRequire, syncBuiltinESMExports, stripTypeScriptTypes } from 'node:module';
import Module from 'node:module';
import { compileFunction } from 'node:vm';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { relative, dirname } from 'node:path';
import cp from 'node:child_process';

const hostProcess = process;
const root = hostProcess.env.MIRROR_ROOT;
const log = hostProcess.env.MIRROR_LOG;
const prefix = pathToFileURL(root + '/').href;
const record = event => appendFileSync(log, JSON.stringify(event) + '\n');
const source = url => url?.startsWith(prefix) ? relative(root, fileURLToPath(url)) : undefined;
function caller() {
  const lines = new Error().stack.split('\n').slice(2);
  const frame = lines.find(line => !line.includes('oracle-node.mjs'));
  const match = frame?.match(/(?:file:\/\/)?(\/[^()]+):\d+:\d+/);
  return match?.[1].startsWith(root + '/') ? relative(root, match[1]) : undefined;
}
function access(name) { const file = caller(); if (file) record({ file, global: name }); }
for (const name of ['process', 'global']) {
  let value = globalThis[name];
  Object.defineProperty(globalThis, name, { configurable: true, get() { access(name); return value; }, set(next) { value = next; } });
}
const getBuiltin = hostProcess.getBuiltinModule;
hostProcess.getBuiltinModule = function(name) {
  const file = caller();
  const result = getBuiltin(name);
  if (file && result) record({ file, dependency: 'node:' + name.replace(/^node:/, '') });
  return result;
};
for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) {
  const original = cp[name];
  cp[name] = function(...args) {
    const file = caller();
    if (file && (args[0] !== '/usr/bin/true' || (Array.isArray(args[1]) && args[1].length) || args.some(arg => arg && typeof arg === 'object' && !Array.isArray(arg) && arg.shell && arg.shell !== false))) throw new Error('Mirror corpus launch outside the generated command vocabulary');
    if (file) record({ file, launch: String(args[0]), operation: name });
    return original.apply(this, args);
  };
}
syncBuiltinESMExports();
const compile = Module.prototype._compile;
Module.prototype._compile = function(text, filename) {
  if (!filename.startsWith(root + '/')) return compile.call(this, text, filename);
  const file = relative(root, filename);
  if (/\.[cm]?ts$/.test(filename)) text = stripTypeScriptTypes(text, { mode: 'strip', sourceUrl: pathToFileURL(filename).href });
  const load = createRequire(filename);
  const scope = Object.create(null);
  for (const [name, value] of [['require', load], ['module', this]]) {
    let current = value;
    Object.defineProperty(scope, name, {
      get() { record({ file, global: name }); return current; },
      set(next) { current = next; },
    });
  }
  const fn = compileFunction(text, ['exports', '__filename', '__dirname'], { filename, contextExtensions: [scope] });
  fn.call(this.exports, this.exports, filename, dirname(filename));
};
registerHooks({
  resolve(specifier, context, nextResolve) {
    const result = nextResolve(specifier, context);
    const file = source(context.parentURL);
    if (file) record({ file, dependency: source(result.url) ?? result.url });
    return result;
  },

});
globalThis.__mirrorDone = file => record({ file, done: true });
