import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { fixture } from './fixtures.mjs';
import { gapReport, gapsOf, newGaps } from '../gaps.mjs';
import { strays } from '../tracked.mjs';
import { brief } from '../view/brief.mjs';

const cli = fileURLToPath(new URL('../cli.mjs', import.meta.url));

test('everything that does not fit the map, in the order to clean up', t => {
  const { result, table, dir } = fixture(t, {
    'packages/a/index.mjs': `import '../b/bad.mjs';\nexport const load = name => import(name);\n`,
    'packages/a/test/a.test.mjs': `export const load = name => import(name);\n`,
    'packages/b/bad.mjs': '', 'packages/b/tool.py': 'print(1)\n', 'packages/b/native.c': 'int x;\n', 'packages/d/index.mjs': `import '../b/index.mjs';\n`,
  }, table => {
    Object.assign(table.pieces.a, { dynamic: { runtime: 'plugins', test: 'plugins' }, check: { command: 'npm test' } });
    table.exceptions.push({ file: 'packages/a/index.mjs', phase: 'runtime', kind: 'import', target: 'b', detail: 'packages/b/bad.mjs', reason: 'move it' });
    table.pieces.d = { ...structuredClone(table.pieces.b), paths: ['packages/d/**'], consumes: ['input'], produces: ['output'] };
  });
  writeFileSync(join(dir, 'packages/b/new.txt'), 'x');
  const found = gapsOf(table, result, strays(dir));
  assert.deepEqual(found.map(({ kind, part, where }) => [kind, part, where]), [
    ['broken', 'd', 'packages/d/index.mjs (runtime): import -> b [packages/b/index.mjs]'],
    ['excused', 'a', 'packages/a/index.mjs (runtime): import -> b [packages/b/bad.mjs]'],
    ['stray', 'b', 'packages/b/new.txt'], ['loose', 'b', 'packages/b/tool.py'], ['unread', 'b', 'packages/b/native.c'], ['computed', 'a', 'packages/a/index.mjs: import(name)'],
    ['unnamed', 'b', 'b - d'], ['unwatched', 'b', 'b'], ['unwatched', 'd', 'd'],
  ]);
  const whole = gapReport(found);
  assert.deepEqual(whole.parts, { b: { stray: 1, loose: 1, unread: 1, unnamed: 1, unwatched: 1 }, a: { excused: 1, computed: 1 }, d: { broken: 1, unwatched: 1 } });
  assert.ok(whole.gaps === undefined && whole.kinds.every(({ count, means, close }) => count && means && close));
  assert.deepEqual(gapReport(found, { piece: 'a' }).gaps, found.filter(({ part }) => part === 'a'));
  assert.deepEqual(gapReport(found, { kind: 'unwatched' }).gaps.length, 2);
});

test('a file is loose when nothing that belongs uses it, names it or reads its folder', t => {
  const { result } = fixture(t, {
    'packages/a/index.mjs': `import './used.mjs';\nread('named.json');\nload('wood');\nreaddir('data/levels');\nopen(\`./themes/\${name}.css\`);\n`, 'packages/a/used.mjs': '',
    'packages/a/named.json': '{}', 'packages/a/art/wood.png': 'p', 'packages/a/art/read.png': 'p', 'packages/a/themes/dark.css': '',
    'packages/a/data/levels/one/in.json': '{}', 'packages/a/data/levels/two/one-off.mjs': '',
    'packages/a/README.md': 'See `guide.md` and data/old/.\n', 'packages/a/guide.md': '', 'packages/a/data/old/x9.csv': '1',
    'packages/a/probe-3.mjs': '// probe-3.mjs tries things\n', 'packages/a/plan.md': 'Run `migrate.mjs` once.\n', 'packages/a/migrate.mjs': '', 'packages/a/old.mjs': `import './island.mjs';\n`, 'packages/a/island.mjs': '',
    'packages/a/test/helper-x.mjs': '', 'packages/a/vite.config.mjs': '', '.github/workflows/x.yml': '', 'proposals/p.json': '{}',
    'src/app/room/page.tsx': `import { Game } from '@/parts/Game';\n`, 'src/parts/Game.tsx': '', 'src/parts/GameOld.tsx': '',
  }, table => { table.pieces.root = { ...structuredClone(table.pieces.a), paths: ['**'] }; });
  assert.deepEqual(result.loose(), ['packages/a/art/read.png', 'packages/a/data/levels/two/one-off.mjs', 'packages/a/data/old/x9.csv', 'packages/a/island.mjs', 'packages/a/migrate.mjs', 'packages/a/old.mjs', 'packages/a/plan.md', 'packages/a/probe-3.mjs', 'src/parts/GameOld.tsx']);
});

test('of Rust, what a crate does not declare as a module is loose, with what only that declares', t => {
  const { result } = fixture(t, {
    'packages/a/Cargo.toml': '[package]\nname = "a"\n', 'packages/a/src/lib.rs': 'mod count;\npub const W: &str = include_str!("words.txt");\n', 'packages/a/src/count.rs': 'mod fast;\n', 'packages/a/src/count/fast.rs': '', 'packages/a/src/words.txt': 'a\n',
    'packages/a/src/bin/top.rs': 'fn main() {}\n', 'packages/a/src/count_v2.rs': '', 'packages/a/src/old/mod.rs': 'pub mod split;\n', 'packages/a/src/old/split.rs': '',
  }, table => { table.pieces.a.readers = ['node', 'rust']; });
  assert.deepEqual(result.loose(), ['packages/a/src/count_v2.rs', 'packages/a/src/old/mod.rs', 'packages/a/src/old/split.rs']);
});

test('the first page says each part, its links and the left-over files, many in one folder as one', t => {
  const { result, table, dir } = fixture(t, { 'README.md': '# Shop\n\nSells\nfruit.\n', 'package.json': '{"scripts":{"dev":"node a"}}', 'packages/a/index.mjs': `import '../b/index.mjs';\n`, 'packages/a/x-old.mjs': '', ...Object.fromEntries([1, 2, 3, 4, 5, 6].map(n => [`packages/b/shots/s-${n}.png`, 'p'])) }, table => {
    Object.assign(table.pieces.a, { does: 'starts it' }); table.pieces.a.imports.runtime = ['b'];
  });
  const at = Date.UTC(2026, 0, 2, 3, 4), work = { a: [{ name: 'fix/a', files: [], at }, { name: 'fix/b', files: [], at, gate: { state: 'checking', waiting: true } }, { name: 'fix/c', files: [], at, gate: { state: 'rejected', waiting: false } }] };
  const page = brief(dir, table, { ...result, databases: { b: { sales: {}, returns: {} } } }, gapsOf(table, result), { work });
  assert.match(page, /^Sells fruit\.\n/);
  assert.ok(page.includes([
    '- packages/a (a): starts it | takes input | gives middle | uses packages/b | NOW changed by fix/a (in progress, last change 2026-01-02T03:04Z), fix/b (at the gate, last change 2026-01-02T03:04Z), fix/c (refused by the gate, last change 2026-01-02T03:04Z)',
    '- packages/b (b) | takes middle | gives output | keeps tables sales, returns',
  ].join('\n')), page);
  assert.match(page, /Commands:\n- dev \(node a\)/);
  assert.match(page, /Left over, look before deleting:\n- packages\/a\/x-old\.mjs\n- packages\/b\/shots\/ \(6 files\)$/);
});

test('a change adds a gap when its kind grew, not when one moved', () => {
  const at = (kind, ...names) => names.map(where => ({ kind, where }));
  assert.deepEqual(newGaps(at('unread', 'a.py'), at('unread', 'b.py')), []);
  assert.deepEqual(newGaps(at('unread', 'a.py'), at('unread', 'a.py', 'b.py')), at('unread', 'b.py'));
  assert.deepEqual(newGaps(at('unread', 'a.py', 'b.py'), [...at('unread', 'a.py'), ...at('loose', 'x')]), at('loose', 'x'));
  assert.deepEqual(newGaps([], at('broken', 'x')), []);
  assert.deepEqual(newGaps([], at('unused', 'x')), [], 'removing the last use of a permission must not need the owner');
});

test('a permission no code uses is a gap, and check counts it and the files git does not know', t => {
  const { result, table, dir } = fixture(t, { 'packages/a/index.mjs': `import '../b/index.mjs';\n` }, table => {
    Object.assign(table.pieces.a, { imports: { runtime: ['b'], test: ['b'] }, launches: ['b'], tables: ['b.orders'] });
    table.pieces.b.imports.runtime = ['*'];
  });
  assert.deepEqual(gapsOf(table, result).filter(({ kind }) => kind === 'unused').map(({ part, where }) => [part, where]), [
    ['a', 'table allows starting b, the checker sees no code doing it'],
    ['a', 'table allows touching b.orders, the checker sees no SQL doing it'],
    ['a', 'table allows using b (test), the checker sees no code doing it'],
  ]);
  writeFileSync(join(dir, 'structure.json'), JSON.stringify(table));
  writeFileSync(join(dir, '.gitignore'), 'structure.json\n.gitignore\n');
  writeFileSync(join(dir, 'packages/b/new.txt'), 'x');
  assert.match(spawnSync(process.execPath, [cli, 'check', dir], { encoding: 'utf8' }).stdout, /Does not fit: 3 unused, 1 stray/);
});

test('structure gaps holds a project with no table to the one its code drafts, and writes nothing', t => {
  const { dir } = fixture(t, { 'package.json': '{"name":"shop"}', 'packages/a/package.json': '{"name":"a"}', 'packages/a/index.mjs': `import '../b/index.mjs';\n`, 'packages/b/package.json': '{"name":"b"}', 'packages/b/run.sh': 'true\n' });
  const run = (...args) => spawnSync(process.execPath, [cli, 'gaps', dir, ...args], { encoding: 'utf8' });
  const text = run();
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /drafted from the code \(there is no structure\.json\)/);
  assert.match(text.stdout, /\d loose: .*\n  To close: .*\n  - b: packages\/b\/run\.sh/);
  assert.doesNotMatch(text.stdout, /broken/);
  assert.match(text.stdout, /1 unnamed: .*\n.*\n  - b: a - b/);
  assert.equal(JSON.parse(run('--json').stdout).drafted, true);
  assert.equal(spawnSync('git', ['-C', dir, 'commit', '-qm', 'first']).status, 0);
  const page = spawnSync(process.execPath, [fileURLToPath(new URL('../view/mcp.mjs', import.meta.url)), dir, '--print', 'crete_brief'], { encoding: 'utf8' });
  assert.match(page.stdout, /drafted from its packages: there is no structure\.json[\s\S]*- packages\/a\/: index\.mjs/, page.stderr);
  assert.deepEqual(strays(dir), []);
});
