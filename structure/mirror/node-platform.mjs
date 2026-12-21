import { join, resolve } from 'node:path';
import { readFileSync, realpathSync } from 'node:fs';
import ts from 'typescript';

if (!process.argv[2]) throw new Error('usage: node structure/mirror/node-platform.mjs PATH_TO_TYPES_NODE');
const root = realpathSync(resolve(process.argv[2]));
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
if (manifest.name !== '@types/node') throw new Error('Expected an @types/node package');
const program = ts.createProgram([join(root, 'index.d.ts')], { types: [], target: ts.ScriptTarget.Latest, skipLibCheck: true });
const entry = program.getSourceFile(join(root, 'index.d.ts'));
if (!entry) throw new Error('Missing @types/node/index.d.ts');
const checker = program.getTypeChecker();
const unalias = symbol => symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
const owned = symbol => symbol.declarations?.some(d => d.getSourceFile().fileName.startsWith(root + '/'));
const canonical = symbol => checker.getFullyQualifiedName(symbol).replace(/^(?:"[^"]+"\.|global\.)/, '');
function add(symbol, key, output, seen = new Set()) {
  symbol = unalias(symbol);
  if (!owned(symbol) || seen.has(symbol)) return;
  if (symbol.flags & ts.SymbolFlags.Type) output[key] = canonical(symbol);
  if (symbol.flags & ts.SymbolFlags.Namespace) {
    for (const member of checker.getExportsOfModule(symbol)) add(member, key + '.' + member.name, output, new Set([...seen, symbol]));
  }
}
const globals = {}, modules = {};
for (const symbol of checker.getSymbolsInScope(entry, ts.SymbolFlags.Type | ts.SymbolFlags.Namespace)) {
  if (!symbol.name.startsWith('"')) add(symbol, symbol.name, globals);
}
for (const module of checker.getAmbientModules()) {
  const name = module.name.slice(1, -1).replace(/^node:/, ''), entries = modules[name] ?? {};
  for (const symbol of checker.getExportsOfModule(module)) add(symbol, symbol.name, entries);
  if (Object.keys(entries).length) modules[name] = entries;
}
const ordered = obj => Object.fromEntries(Object.entries(obj).sort(([a], [b]) => a.localeCompare(b)));
const result = { source: manifest.name, version: manifest.version, globals: ordered(globals),
  modules: Object.fromEntries(Object.entries(modules).sort().map(([name, types]) => [name, ordered(types)])) };
process.stdout.write(JSON.stringify(result, null, 2) + '\n');
