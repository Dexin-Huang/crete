import { readFileSync, writeFileSync, readdirSync, existsSync } from 'node:fs';
import { join, dirname, basename } from 'node:path';
import ts from 'typescript';

const capturePrefix = process.argv[2];
const captures = [...(existsSync(capturePrefix) ? [capturePrefix] : []), ...readdirSync(dirname(capturePrefix)).filter(file => file.startsWith(basename(capturePrefix) + '.') && file.endsWith('.jsonl')).map(file => join(dirname(capturePrefix), file))];
const records = captures.flatMap(file => readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)));
const fixtureCalls = records.length;
const provenance = [];
for (const file of readdirSync(new URL('../test/', import.meta.url)).filter(file => file.endsWith('.test.mjs'))) {
  const text = readFileSync(new URL('../test/' + file, import.meta.url), 'utf8');
  const tree = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  function visit(node) {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      if (/\b(?:import|export|require|process|global|module|spawn|fork|exec|use|extern|include|mod)\b/.test(node.text)) provenance.push({ source: `structure/test/${file}:${tree.getLineAndCharacterOfPosition(node.pos).line + 1}`, text: node.text });
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
}
for (const directory of process.argv.slice(3)) {
  for (const name of readdirSync(directory).filter(file => /\.md$/.test(file))) {
    const text = readFileSync(join(directory, name), 'utf8');
    for (const block of text.matchAll(/```(?:js|javascript|ts|typescript|mjs|cjs)?\n([\s\S]*?)```/g)) provenance.push({ source: `${basename(directory)}/${name}`, text: block[1] });
  }
}
for (const directory of process.argv.slice(3)) {
  for (const name of readdirSync(directory).filter(file => file.endsWith('.json'))) {
    let data;
    try { data = JSON.parse(readFileSync(join(directory, name), 'utf8')); } catch { continue; }
    if (Array.isArray(data)) for (const record of data) if (record.files && !Array.isArray(record.files)) records.push({ name: record.name ?? name, files: record.files });
  }
}
const corpus = records.map(record => ({ ...record, reader: Object.keys(record.files ?? {}).some(file => /\.[cm]?[jt]sx?$/.test(file)) ? 'node' : 'rust', provenance: 'reader test fixture' }));
for (const record of provenance) corpus.push({ name: record.source, reader: record.source.includes('/rust.test.') ? 'rust' : 'node', provenance: record.source, files: { [record.source.includes('/rust.test.') ? 'app/src/lib.rs' : 'packages/a/index.mts']: record.text } });
const unique = new Map();
for (const record of corpus) {
  const key = JSON.stringify(record.files);
  if (!unique.has(key)) unique.set(key, record);
}
writeFileSync(new URL('./corpus.json', import.meta.url), JSON.stringify([...unique.values()].sort((a, b) => JSON.stringify(a.files).localeCompare(JSON.stringify(b.files))), null, 2) + '\n');
console.log(JSON.stringify({ fixtureCalls, archiveCases: records.length - fixtureCalls, sourceFragments: provenance.length, corpus: unique.size }));
