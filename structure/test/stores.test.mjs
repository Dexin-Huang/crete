import assert from 'node:assert/strict';
import { test } from 'node:test';
import { storesOf } from '../stores.mjs';
import { keptBy, page } from '../view/state.mjs';
import { fixture } from './fixtures.mjs';

const found = (files, options) => storesOf(Object.keys(files), { text: file => files[file], ...options }).map(({ where, puts, takes }) => [where, puts, takes]);

test('a place is a store when code puts data there and code takes it out, whoever writes the bytes', () => {
  assert.deepEqual(found({
    'files/io.ts': `export const load = <T>(path: string, none: T): T => JSON.parse(readFileSync(path, 'utf8'));\nexport function save(path: string, value: unknown): void {\n  writeFileSync(path + '.tmp', JSON.stringify(value));\n  renameSync(path + '.tmp', path);\n}\n`,
    'cards/index.ts': `import { load, save } from '../files/io.ts';\nconst CARDS = process.env.CARDS ?? 'cards.json';\nexport const all = () => load<Record<string, number>>(CARDS, {});\nexport const add = (name: string) => save(CARDS, { ...all(), [name]: 1 });\n`,
    'log/paths.ts': `export const paths = (home: string) => ({ calls: join(home, 'calls.jsonl'), page: join(home, 'page.json') });\n`,
    'log/log.ts': `export class Log {\n  constructor(path: string) {\n    this.#path = path;\n  }\n  add(line: string) {\n    appendFileSync(this.#path, line);\n  }\n  all() {\n    return readFileSync(this.#path, 'utf8');\n  }\n}\n`,
    'log/main.ts': `import { Log } from './log.ts';\nimport { paths } from './paths.ts';\nconst at = paths('.');\nexport const log = new Log(at.calls);\nwriteFileSync(at.page, '{}');\n`,
    'desk/box.mjs': `const INBOX = 'inbox';\nwriteFileSync(join(dir, INBOX, name), '');\nreaddirSync(join(dir, INBOX));\n`,
    'web/theme.ts': `const KEY = 'theme-name';\nshelf()?.setItem(KEY, 'dark');\nshelf()?.getItem(KEY);\n`,
  }), [
    ['calls.jsonl', ['log/log.ts'], ['log/log.ts']], ['cards.json', ['cards/index.ts'], ['cards/index.ts']],
    ['inbox', ['desk/box.mjs'], ['desk/box.mjs']], ['theme-name', ['web/theme.ts'], ['web/theme.ts']],
  ]);
});

test('a report, a scratch file, what a file says and a folder of source are no stores', () => {
  assert.deepEqual(found({
    'a/report.ts': `writeFileSync(join(out, 'summary.json'), text);\nconst rules = JSON.parse(readFileSync(join(out, 'rules.json'), 'utf8'));\nwriteFileSync(rules.out, '');\n`,
    'a/try.mjs': `const dir = mkdtempSync(join(tmpdir(), 'x-'));\nwriteFileSync(join(dir, 'try.json'), '');\nreadFileSync(join(dir, 'try.json'));\n`,
    'a/each.mjs': `writeFileSync(join(dir, 'main.log'), '');\nreadFileSync(join(dir, \`\${name}.log\`));\nconst DOCS = 'docs';\nwriteFileSync(join(DOCS, x), '');\nreadFileSync(join(DOCS, y));\n`,
    'docs/guide.md': '# Guide\n',
  }), []);
});

test('two parts share a store across languages when its name tells or their code touches, not by a common name', () => {
  const files = {
    'count/src/lib.rs': `pub fn publish(dir: &Path) {\n    fs::write(dir.join("last-count.json"), "1");\n    fs::write(dir.join("state.json"), "1");\n}\n#[cfg(test)]\nmod tests {\n    fn t() { fs::write("lost-count.json", ""); }\n}\n`,
    'show/last.py': `def last(root):\n    a = (root / "state.json").read_text()\n    b = (root / "lost-count.json").read_text()\n    return (root / "last-count.json").read_text()\n`,
  }, part = file => file.split('/')[0];
  assert.deepEqual(found(files, { part }), [['last-count.json', ['count/src/lib.rs'], ['show/last.py']]]);
  assert.deepEqual(found(files, { part, linked: () => true }).map(([where]) => where), ['last-count.json', 'state.json']);
});

test('the map names a shared store at every part that fills it, and draws the part as one that keeps data', t => {
  const { table, result } = fixture(t, {
    'packages/a/index.mjs': `import '../b/index.mjs';\nwriteFileSync(join(dir, 'marks.json'), readFileSync(join(dir, 'marks.json')));\n`,
    'packages/b/index.mjs': `writeFileSync(join(dir, 'marks.json'), '');\nreadFileSync(join(dir, 'marks.json'));\n`,
  }, table => { table.pieces.a.imports.runtime = ['b']; });
  const kept = keptBy(table, result);
  assert.deepEqual([kept.a, kept.b].map(([{ name, filledBy, readBy }]) => [name, filledBy, readBy]), [['marks.json', ['b'], []], ['marks.json', ['a'], []]]);
  const box = page(table, result, 'packages').boxes.find(item => item.folder === 'packages/a');
  assert.deepEqual([box.kind, box.stores[0].name], ['storage', 'marks.json']);
});
