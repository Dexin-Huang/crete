import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixture } from './fixtures.mjs';

for (const [label, files, expected] of [
  ['Rust lib', { 'Cargo.toml': '[package]\nname="a"\nedition="2021"', 'src/lib.rs': '//! notes\n//! does: turns input into output\n//! does: ignored\npub mod nested { //! does: also ignored\n}' }, 'src/lib.rs'],
  ['Rust main', { 'Cargo.toml': '[package]\nname="a"\nedition="2021"', 'src/main.rs': '//! does: turns input into output\nfn main() {}' }, 'src/main.rs'],
  ['Rust explicit root', { 'Cargo.toml': '[package]\nname="a"\nedition="2021"\n[lib]\npath="entry.rs"', 'entry.rs': '//! does: turns input into output' }, 'entry.rs'],
  ['JS index', { 'index.mjs': '/**\n * @does turns input into output\n */\n/** @does ignored */' }, 'index.mjs'],
  ['TS main', { 'package.json': '{"main":"entry.ts"}', 'entry.ts': '/** @does turns input into output */' }, 'entry.ts'],
  ['TS exports', { 'package.json': '{"exports":{".":{"types":"./entry.ts"}},"main":"ignored.ts"}', 'entry.ts': '/** @does turns input into output */', 'ignored.ts': '/** @does ignored */' }, 'entry.ts'],
]) for (const agreement of ['same', 'different', 'absent']) {
  test(`${label}: does marker with ${agreement} table statement`, t => {
    const { result } = fixture(t, Object.fromEntries(Object.entries(files).map(([file, text]) => ['packages/a/' + file, text])), table => {
      table.pieces.a.readers = ['node', 'rust'];
      if (agreement !== 'absent') table.pieces.a.does = agreement === 'same' ? 'turns input into output' : 'something else';
    });
    assert.deepEqual(result.does, [{ file: 'packages/a/' + expected, from: 'a', does: 'turns input into output' }]);
    assert.equal(result.problems.length, agreement === 'different' ? 1 : 0, result.problems.join('\n'));
    if (agreement === 'different') assert.match(result.problems[0], /^a: does marker .* disagrees with table/);
  });
}

test('does is absent in later JSDoc blocks, ordinary comments, strings and non-entry files', t => {
  const { result } = fixture(t, {
    'packages/a/index.mjs': `const fake = '/** @does fake */'; /* @does fake */ /** First doc. */ /** @does late */`,
    'packages/a/other.ts': '/** @does not an entry */',
    'packages/b/index.mjs': '// @does not JSDoc',
  });
  assert.deepEqual(result.does, []);
  assert.deepEqual(result.problems, []);
});
