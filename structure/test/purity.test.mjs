import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixture } from './fixtures.mjs';

const LIB = '#![cfg_attr(not(test), no_std)]\n#![forbid(unsafe_code)]\npub fn add(a: u32, b: u32) -> u32 { a + b }\n';
const CARGO = "[package]\nname = 'p'\nedition = '2021'\n";

function pure(t, files = {}, change = () => {}) {
  const { result } = fixture(t, { 'packages/p/Cargo.toml': CARGO, 'packages/p/src/lib.rs': LIB, ...files }, table => {
    table.pieces.p = { readers: ['rust'], kind: 'runtime', pure: true, does: 'adds numbers', consumes: ['input'], produces: ['output'], paths: ['packages/p/**'],
      imports: { runtime: [], test: [] }, launches: [], external: { runtime: [], test: [], programs: { runtime: [], test: [] } } };
    change(table);
  });
  return result.problems.filter(problem => problem.startsWith('p (pure)'));
}

test('a no_std library without unsafe code is a pure block', t => {
  assert.deepEqual(pure(t), []);
  assert.deepEqual(pure(t, { 'packages/p/src/lib.rs': LIB.replace('#![cfg_attr(not(test), no_std)]', '#![no_std]') }), []);
});

test('a crate root without no_std or forbid(unsafe_code) is refused; a commented attribute does not count', t => {
  const problems = pure(t, { 'packages/p/src/lib.rs': '// #![no_std]\n#![deny(unsafe_code)]\npub fn f() {}\n' });
  assert.equal(problems.length, 2);
  assert.match(problems[0], /needs #!\[no_std\]/);
  assert.match(problems[1], /needs #!\[forbid\(unsafe_code\)\]/);
});

test('reading the build environment or re-entering std is refused, also through use and macro bodies', t => {
  const problems = pure(t, {
    'packages/p/src/lib.rs': LIB + 'mod more;\n',
    'packages/p/src/more.rs': 'extern crate std;\nuse core::option_env as o;\nmacro_rules! key { () => { env!("KEY") } }\npub fn env(env: u8) -> u8 { env }\n',
  });
  assert.deepEqual(problems.map(problem => problem.replace(/^.*?: (?:[^:]+:\d+: )?/, '')), [
    'extern crate std brings the operating system back into a pure block',
    'option_env! reads the build environment, an input with no pin',
    'env! reads the build environment, an input with no pin',
  ]);
});

test('a build script, a program target or a procedural macro makes a block impure', t => {
  assert.match(pure(t, { 'packages/p/build.rs': 'fn main() {}\n' }).join(), /build script/);
  assert.match(pure(t, { 'packages/p/src/main.rs': 'fn main() {}\n' }).join(), /must be a library/);
  assert.match(pure(t, { 'packages/p/Cargo.toml': CARGO + '[lib]\nproc-macro = true\n' }).join(), /procedural macro/);
});

test('a pure block may depend only on pure blocks and no outside package', t => {
  const problems = pure(t, {}, table => {
    table.pieces.p.imports.runtime = ['a'];
    table.pieces.p.external.runtime = ['serde'];
  });
  assert.deepEqual(problems, ['p (pure): may import only pure blocks, not a', 'p (pure): may not use outside packages or programs at runtime']);
});

test('only runtime blocks can be marked pure', t => {
  const { result } = fixture(t, {}, table => { table.pieces.a.kind = 'check'; table.pieces.a.guards = ['b']; table.pieces.a.command = 'true'; table.pieces.a.pure = true; });
  assert.ok(result.problems.includes('a.pure: only runtime blocks can be pure'));
});
