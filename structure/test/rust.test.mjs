import assert from 'node:assert/strict';
import { matchesGlob } from 'node:path';
import { test } from 'node:test';
import rust from '../readers/rust.mjs';
import { fixture as repository } from './fixtures.mjs';

const workspace = {
  'crates/app/Cargo.toml': `[package]
name = 'my-app'
edition = '2021'
[dependencies]
shared.workspace = true
wire-format = { path = '../wire' }
renamed = { package = 'a-package', path = '../a' }
json = { package = 'serde_json', version = '1' }
[build-dependencies.codegen]
path = '../codegen'
[target.'cfg(target_os = "linux")'.dev-dependencies]
unused = { path = '../unused' }`,
  'crates/shared/Cargo.toml': `[package]
name = 'shared'
[lib]
name = 'api'
path = 'api.rs'`,
  'crates/wire/Cargo.toml': `[package]\nname = 'wire-format'`,
  'crates/a/Cargo.toml': `[package]\nname = 'a-package'`,
  'crates/codegen/Cargo.toml': `[package]\nname = 'codegen'`,
  'crates/unused/Cargo.toml': `[package]\nname = 'unused'`,
  'crates/forbidden/Cargo.toml': `[package]\nname = 'forbidden'`,
  'Cargo.toml': `[workspace]
members = ['crates/*']
[workspace.dependencies]
shared = { path = 'crates/shared' }
forbidden = { path = 'crates/forbidden' }`,
};

function fixture(files = {}) {
  const inputs = { ...workspace, ...files };
  const selected = (file, globs) => globs.some(glob => matchesGlob(file, glob));
  rust.setup(Object.entries(inputs).filter(([file]) => selected(file, rust.manifests)).map(([file, text]) => ({ file, text })), Object.keys(inputs));
  return file => {
    assert.ok(selected(file, rust.files), file);
    return rust.edges(file, inputs[file]);
  };
}

const local = (dir, file = 'src/lib.rs') => ({ kind: 'import', to: `crates/${dir}/${file}` });
const json = { kind: 'external', to: 'serde_json' };
const src = 'crates/app/src/lib.rs';
const app = 'crates/app/Cargo.toml';

test('manifest declarations count independently of uses, workspace templates do not', () => {
  const read = fixture({ [src]: `pub use api::X; extern crate renamed as r; fn f() { wire_format::send(r::msg()); json::parse(); }` });
  assert.deepEqual(read('Cargo.toml'), []);
  assert.deepEqual(read(app), [local('shared', 'api.rs'), local('wire'), local('a'), json, { ...local('codegen'), phase: 'test' }, { ...local('unused'), phase: 'test' }]);
  assert.deepEqual(read(src), [local('shared', 'api.rs'), local('a'), local('wire'), json]);
});

test('extracts an unused path dependency from a target build table', () => {
  const before = fixture()(app);
  const after = fixture({ [app]: workspace[app] + `\n[target.x86_64-unknown-linux-gnu.build-dependencies.forbidden]\npath = '../forbidden'` })(app);
  assert.deepEqual(after, [...before, { ...local('forbidden'), phase: 'test' }]);
});

for (const source of [
  'pub use forbidden;', 'use forbidden::Secret;', 'use {forbidden::Secret as X};',
  'extern crate forbidden as other;', 'type X = ::forbidden::Secret;', 'fn f() { forbidden::open(); }',
  'fn f() { assert!(forbidden::open()); }', 'fn f() { check!(::forbidden::X); }',
  'use forbidden::{self, X};', 'use forbidden::{self as f};', 'use forbidden::forbidden;',
]) test(`extracts undeclared workspace reference: ${source}`, () => {
  assert.deepEqual(fixture({ [src]: source })(src), [local('forbidden')]);
});

test('qualified crate names count even when imported through re-exports and aliases', () => {
  const read = fixture({ [src]: `use api::forbidden::{self, Secret}; use api::nested as unused;
    fn test() { forbidden::x(); unused::x(); crate::codegen::x(); }` });
  assert.deepEqual(read(src), [local('shared', 'api.rs'), local('forbidden'), local('unused')]);
});

test('comments and literals are ignored but a same-named local module cannot hide a crate', () => {
  const read = fixture({ 'crates/app/src/forbidden.rs': '', [src]: `// use forbidden;
    /* outer /* nested */ json::x(); */
    const A: &str = r##"use api; include!("fake.rs");"##;
    mod forbidden; use forbidden::X;
    use my_app::test; use std::fmt; use crate::wire_format; fn f() { wire_format::run(); assert_eq!(v, Vec::<String>::new()); }` });
  assert.deepEqual(read(src), [local('app', 'src/forbidden.rs'), local('forbidden'), local('wire')]);
});

for (const child of ['child.rs', 'child/mod.rs']) test(`extracts a module import to tracked ${child}`, () => {
  const file = `src/${child}`;
  const read = fixture({ [src]: 'pub mod child;', [`crates/app/${file}`]: '' });
  assert.deepEqual(read(src), [local('app', file)]);
});

test('nested modules use their module directory, not the directory of a non-root source', () => {
  const file = 'crates/app/src/parent.rs';
  const read = fixture({ [file]: 'mod inner { mod leaf; }', 'crates/app/src/parent/inner/leaf.rs': '' });
  assert.deepEqual(read(file), [local('app', 'src/parent/inner/leaf.rs')]);
});

test('extracts an explicit module path across package boundaries', () => {
  const read = fixture({ [src]: '#[path = "../../forbidden/src/lib.rs"] mod hidden;', 'crates/forbidden/src/lib.rs': '' });
  assert.deepEqual(read(src), [local('forbidden')]);
});

for (const attribute of ['#[cfg_attr(test, path = "alternate.rs")]', '#[path = concat!("alt", ".rs")]']) {
  test(`retains an unresolved module attribute: ${attribute}`, () => {
    const read = fixture({ [src]: `${attribute} mod hidden;`, 'crates/app/src/hidden.rs': '' });
    assert.deepEqual(read(src), [{ kind: 'computed', to: attribute }]);
  });
}

for (const [reason, files] of [
  ['no tracked candidate', {}],
  ['ambiguous tracked candidates', { 'crates/app/src/child.rs': '', 'crates/app/src/child/mod.rs': '' }],
]) test(`does not guess a module file with ${reason}`, () => {
  const read = fixture({ [src]: '#[cfg(test)] mod child;', ...files });
  assert.deepEqual(read(src), [{ kind: 'computed', to: `mod child; (${reason})`, phase: 'test' }]);
});

for (const [source, target] of [
  ['macro_rules! load { () => { #[path = "../../forbidden/src/lib.rs"] mod hidden; }; } load!();', '../../forbidden/src/lib.rs'],
  ['cfg_if! { if #[cfg(test)] { pub mod hidden; } }', 'mod hidden;'],
  ['decorate! { #[path = r#"other.rs"#] }', 'other.rs'],
]) test(`retains a module in a macro token tree: ${source}`, () => {
  const read = fixture({ [src]: source, 'crates/forbidden/src/lib.rs': '' });
  assert.deepEqual(read(src), [{ kind: 'computed', to: target }]);
});

test('a nested generic closer in macro tokens does not turn new into a crate', () => {
  const read = fixture({ [src]: 'pub fn check() { assert!(Vec::<Vec<u8>>::new().is_empty()); }' });
  assert.deepEqual(read(src), []);
});

test('include macros resolve relative to the source, including nested tokens and raw strings', () => {
  const read = fixture({ [src]: String.raw`include!("../generated.rs");
    fn f() { show!(include_str![r#"../../../notes.txt"#]); include_bytes! { /* file */ "../blob\x2ebin", }; }` });
  assert.deepEqual(read(src), [local('app', 'generated.rs'), { kind: 'import', to: 'notes.txt' }, local('app', 'blob.bin')]);
});

for (const expr of ['concat!(env!("OUT_DIR"), "/gen.rs")', 'env!("SOURCE")', 'path!(a(b()))', '"../../../../escape.rs"']) {
  test(`unresolved include argument survives intact: ${expr}`, () => {
    assert.deepEqual(fixture({ [src]: `include!(${expr});` })(src), [{ kind: 'computed', to: expr }]);
  });
}

test('a macro metavariable in a crate path is reported, unlike a reference through $crate', () => {
  const source = 'macro_rules! call { ($target:ident) => { $crate::enter(); $target::nested::call(); } }';
  assert.deepEqual(fixture({ [src]: source })(src), [{ kind: 'computed', to: '$target::nested::call' }]);
});

for (const [expr, edge] of [
  ['$target::open()', { kind: 'computed', to: '$target::open' }],
  ['::$target::open()', { kind: 'computed', to: '::$target::open' }],
  ['return ::forbidden::open($target)', local('forbidden')],
  ['forbidden::open($target)', local('forbidden')],
]) test(`extracts a path in a macro repetition: ${expr}`, () => {
  const source = `macro_rules! call { ($($target:ident),*) => { $( ${expr}; )* } }`;
  assert.deepEqual(fixture({ [src]: source })(src), [edge]);
});

for (const target of ['[lib]', '[[bin]]\nname = "runner"']) test(`preserves package context outside the folder: ${target}`, () => {
  const file = 'shared/entry.rs';
  const read = fixture({ [app]: workspace[app] + `\n${target}\npath = '../../shared/entry.rs'`, [file]: 'fn run() { renamed::run(); }' });
  assert.deepEqual(read(file), [local('a')]);
});

test('a child outside the package reports its missing package context', () => {
  const read = fixture({
    [app]: workspace[app] + `\n[lib]\npath = '../../shared/entry.rs'`,
    'shared/entry.rs': 'mod child;',
    'shared/child.rs': 'pub fn run() { renamed::run(); }',
  });
  assert.deepEqual(read('shared/entry.rs'), [{ kind: 'import', to: 'shared/child.rs' }]);
  assert.deepEqual(read('shared/child.rs'), [{ kind: 'computed', to: 'shared/child.rs (no package context)' }]);
});

test('unplaced source still reports recoverable includes', () => {
  const read = fixture({ 'extra.rs': 'include!("generated.rs");' });
  assert.deepEqual(read('extra.rs'), [
    { kind: 'computed', to: 'extra.rs (no package context)' },
    { kind: 'import', to: 'generated.rs' },
  ]);
});

test('an associated type parameter cannot hide a crate', () => {
  const source = 'trait Example { type Output<json>; fn run() { let _ = json::from_str::<u32>("0"); } }';
  assert.deepEqual(fixture({ [src]: source })(src), [json]);
});

const rootImport = 'mod forbidden { pub struct Secret; } mod inner { use forbidden::Secret; }';
for (const edition of ['edition = "2015"', '', 'edition.workspace = true']) {
  test(`reports unsupported Rust 2015 at the crate root: ${edition || 'omitted edition'}`, () => {
    const read = fixture({
      'Cargo.toml': workspace['Cargo.toml'] + '\n[workspace.package]\nedition = "2015"',
      [app]: `[package]\nname = "my-app"\n${edition}`,
      [src]: rootImport,
    });
    assert.deepEqual(read(src), [{ kind: 'computed', to: `${src} (edition 2015 not supported)` }]);
  });
}

test('modern editions use the external prelude across the module boundary', () => {
  assert.deepEqual(fixture({ [src]: rootImport })(src), [local('forbidden')]);
});

for (const source of [
  'mod json {} mod inner { pub fn run() { json::open(); } }',
  '#[cfg(test)] mod json { pub struct Value; } pub fn take(_: json::Value) {}',
  'mod helpers { pub mod json { pub struct Value; } } use helpers::*; pub fn take(_: json::Value) {}',
  'mod json {} mod tests { use super::*; fn f() { json::open(); } }',
]) test(`a local item or glob cannot hide a dependency: ${source}`, () => {
  assert.deepEqual(fixture({ [src]: source })(src), [json]);
});

test('unindexed roots and built-ins are not external dependencies', () => {
  const source = 'use local::X; use Job::*; extern crate test; use std::fmt; use alloc::vec; fn f() { ::helper::run(); }';
  assert.deepEqual(fixture({ [src]: source })(src), []);
});

test('a same-named module does not shadow a built-in macro in a different namespace', () => {
  const source = 'mod include_str {} const X: &str = include_str!("data.txt");';
  assert.deepEqual(fixture({ [src]: source })(src), [local('app', 'src/data.txt')]);
});

test('an imported macro name has no statically known include target', () => {
  const source = 'use crate::macros::label as include_str; const X: &str = include_str!("data");';
  assert.deepEqual(fixture({ [src]: source })(src), [{ kind: 'computed', to: 'include_str!("data")' }]);
});

test('a generic type parameter cannot hide a workspace crate', () => {
  const source = 'fn f<forbidden: Default>() { let _ = forbidden::default(); }';
  assert.deepEqual(fixture({ [src]: source })(src), [local('forbidden')]);
});

for (const [table, key] of [['patch.crates-io', 'serde_json'], ['replace', 'serde_json:1.0.0']]) {
  test(`a transitive-only ${table} path belongs to the virtual workspace manifest`, () => {
    const read = fixture({
      'Cargo.toml': workspace['Cargo.toml'] + `\n[${table}]\n"${key}" = { path = "crates/forbidden" }`,
      'crates/forbidden/Cargo.toml': '[package]\nname = "serde_json"\nversion = "1.0.0"',
      [app]: '[package]\nname = "app"\nedition = "2021"\n[dependencies]\nother = "1"',
    });
    assert.deepEqual(read('Cargo.toml'), [
      local('forbidden'),
      { kind: 'computed', to: `[${table}] ${key} path = "crates/forbidden"` },
    ]);
  });

  test(`retains uncertainty about a local ${table} override at the declaration and the use`, () => {
    const read = fixture({
      'Cargo.toml': workspace['Cargo.toml'] + `\n[${table}]\n"${key}" = { path = "crates/forbidden" }`,
      'crates/forbidden/Cargo.toml': '[package]\nname = "serde_json"\nversion = "1.0.0"',
      [src]: 'fn f() { json::parse(); }',
    });
    const override = { kind: 'computed', to: `[${table}] ${key} path = "crates/forbidden"` };
    assert.deepEqual(read(src), [override]);
    assert.ok(read(app).some(edge => edge.kind === override.kind && edge.to === override.to));
  });
}

test('a non-root manifest also reports its local override path', () => {
  const read = fixture({ [app]: workspace[app] + '\n[patch.crates-io]\nforbidden = { path = "../forbidden" }' });
  assert.deepEqual(read(app).slice(-2), [local('forbidden'), { kind: 'computed', to: '[patch.crates-io] forbidden path = "../forbidden"' }]);
});

test('a Git patch cannot replace an unrelated registry dependency of the same name', () => {
  const read = fixture({
    'Cargo.toml': workspace['Cargo.toml'] + '\n[patch."https://example.com/git"]\nserde_json = { path = "crates/forbidden" }',
    'crates/forbidden/Cargo.toml': '[package]\nname = "serde_json"',
    [src]: 'fn f() { json::parse(); }',
  });
  assert.deepEqual(read(src), [json]);
  assert.ok(read(app).some(edge => edge.kind === 'external' && edge.to === json.to));
  assert.deepEqual(read('Cargo.toml'), [
    local('forbidden'),
    { kind: 'computed', to: '[patch.https://example.com/git] serde_json path = "crates/forbidden"' },
  ]);
});

test('a matching Git patch is a local candidate for an optional dependency', () => {
  const read = fixture({
    'Cargo.toml': workspace['Cargo.toml'] + '\n[patch."https://example.com/git"]\nother = { package = "serde_json", path = "crates/forbidden" }',
    'crates/forbidden/Cargo.toml': '[package]\nname = "serde_json"',
    [app]: workspace[app].replace(`version = '1'`, `git = 'https://example.com/git', optional = true`),
    [src]: 'fn f() { json::parse(); }',
  });
  assert.deepEqual(read('Cargo.toml'), [local('forbidden')]);
  assert.deepEqual(read(src), [{ kind: 'computed', to: '[patch.https://example.com/git] other path = "crates/forbidden"' }]);
});

for (const macro of ['include', 'include_str', 'include_bytes']) test(`macro_use exports a shadow of ${macro}!`, () => {
  const call = `${macro}!("label")`;
  const source = `#[macro_use] mod helpers { macro_rules! ${macro} { ($s:literal) => { $s }; } } const X: &str = ${call};`;
  assert.deepEqual(fixture({ [src]: source })(src), [{ kind: 'computed', to: call }]);
});

test('macro_use takes effect immediately after the declaration', () => {
  const source = '#[macro_use(include)] extern crate json;include!("data");';
  assert.deepEqual(fixture({ [src]: source })(src), [{ kind: 'computed', to: 'include!("data")' }, json]);
});

test('macro_use on an out-of-line module leaves later include identities unresolved', () => {
  const read = fixture({
    [src]: 'include_str!("before"); #[macro_use] mod helpers; include_str!("after");',
    'crates/app/src/helpers.rs': 'macro_rules! include_str { ($s:literal) => { $s }; }',
  });
  assert.deepEqual(read(src), [
    local('app', 'src/helpers.rs'), local('app', 'src/before'), { kind: 'computed', to: 'include_str!("after")' },
  ]);
});

for (const macro of ['include', 'include_str', 'include_bytes']) test(`shadowed ${macro}! is not a file import`, () => {
  const call = `${macro}!("not-a-file")`;
  const source = `macro_rules! ${macro} { ($s:literal) => { $s }; } const LABEL: &str = ${call};`;
  assert.deepEqual(fixture({ [src]: source })(src), [{ kind: 'computed', to: call }]);
});

for (const source of ['helpers::include_str!("label");', 'log!(helpers::include_str!("label"));']) {
  test(`qualified include identity is unresolved: ${source}`, () => {
    assert.deepEqual(fixture({ [src]: source })(src), [{ kind: 'computed', to: 'helpers::include_str!("label")' }]);
  });
}

test('relative and absolute crate references count alongside local names', () => {
  const source = 'fn f() { mod unused {} unused::test(); ::wire_format::run(); } mod wire_format {}';
  assert.deepEqual(fixture({ [src]: source })(src), [local('unused'), local('wire')]);
});

test('path dependencies inside a workspace inherit too, unless excluded', () => {
  const files = {
    'Cargo.toml': `[workspace]\nmembers = ['crates/app']\nexclude = ['crates/unused']\n[workspace.dependencies]\nshared = { path = 'crates/shared' }`,
    'crates/a/Cargo.toml': workspace['crates/a/Cargo.toml'] + '\n[dependencies]\nshared.workspace = true',
    'crates/unused/Cargo.toml': workspace['crates/unused/Cargo.toml'] + '\n[dependencies]\nshared.workspace = true',
  };
  const read = fixture(files);
  assert.deepEqual(read('crates/a/Cargo.toml'), [local('shared', 'api.rs')]);
  assert.deepEqual(read('crates/unused/Cargo.toml'), [{ kind: 'computed', to: 'shared.workspace = true' }]);
});

test('a nested workspace has its own inherited paths and setup forgets previous scans', () => {
  const file = 'crates/app/vendor/src/lib.rs';
  const read = fixture({
    'crates/app/vendor/Cargo.toml': `[package]\nname = 'vendor'\nedition = '2021'\n[workspace]\n[workspace.dependencies]\nshared = { path = '../../wire', package = 'wire-format' }\n[dependencies]\nshared.workspace = true`,
    [file]: 'use shared::X;',
  });
  assert.deepEqual(read(file), [local('wire')]);
  assert.deepEqual(fixture({ [file]: 'use shared::X;' })(file), []);
});

test('target alternatives preserve all origins of the same Rust name', () => {
  const read = fixture({
    [app]: workspace[app] + `\n[target.'cfg(windows)'.dependencies]\nrenamed = { package = 'other', version = '1' }`,
    [src]: `pub use r#renamed::Widget;`,
  });
  assert.deepEqual(read(src), [local('a'), { kind: 'external', to: 'other' }]);
});

test('a malformed manifest fails setup with its path', () => {
  assert.throws(() => fixture({ [app]: '[dependencies' }), /crates\/app\/Cargo\.toml/);
});

test('missing workspace templates and untracked path targets never become registry packages', () => {
  const read = fixture({ [app]: workspace[app] + `\nabsent.workspace = true\nunknown = { path = '../missing' }` });
  assert.deepEqual(read(app).slice(-2), [{ kind: 'computed', to: 'absent.workspace = true', phase: 'test' }, { kind: 'computed', to: '../missing', phase: 'test' }]);
});

for (const source of [
  'fn f(x: i32) { assert!(x > ::forbidden::MAX); }',
  'fn f(x: u32) { assert!(x >> ::forbidden::SHIFT == 0); }',
  'macro_rules! m { () => { if x { y } ::forbidden::run(); }; }',
]) test(`absolute macro path after an operator or group: ${source}`, () => {
  assert.deepEqual(fixture({ [src]: source })(src), [local('forbidden')]);
});

test('nested turbofish associated calls are not crate references', () => {
  assert.deepEqual(fixture({ [src]: 'fn f() { assert_eq!(v, Vec::<Vec<u8>>::new()); }' })(src), []);
});

const inTest = edge => ({ ...edge, phase: 'test' });

test('a use inside a cfg(test) module is a test edge, the same use outside keeps the file phase', () => {
  const source = 'use forbidden::X;\n#[cfg(test)]\nmod tests {\n  use forbidden::X;\n}';
  assert.deepEqual(fixture({ [src]: source })(src), [local('forbidden'), inTest(local('forbidden'))]);
  assert.deepEqual(fixture({ [src]: '#[cfg(test)] mod tests { use forbidden::X; }' })(src), [inTest(local('forbidden'))]);
});

for (const source of [
  '#[cfg(test)] mod tests { mod inner { mod deeper { fn f() { forbidden::open(); } } } }',
  '#[test] fn checks() { forbidden::open(); }',
  'mod helpers { #[test] fn checks() { assert!(forbidden::open()); } }',
  '#[cfg(test)] fn helper() { forbidden::open(); }',
  '#[cfg(test)] use forbidden::X;',
  '#[cfg(test)] impl Local { fn f() { forbidden::open(); } }',
  '#[cfg(test)] const C: forbidden::X = forbidden::X;',
  '#[cfg(test)] static S: forbidden::X = forbidden::X;',
  '#[cfg(test)] struct S(forbidden::X);',
  '#[cfg(test)] enum E { A(forbidden::X) }',
  '#![cfg(test)] use forbidden::X;',
]) test(`test-only code is test code: ${source}`, () => {
  assert.deepEqual(fixture({ [src]: source })(src), [inTest(local('forbidden'))]);
});

for (const [attribute, phase] of [
  ['#[cfg(not(test))]', undefined],
  ['#[cfg(feature = "x")]', undefined],
  ['#[cfg(any(test, feature = "x"))]', undefined],
  ['#[cfg_attr(test, allow(unused))]', undefined],
  ['#[cfg(all(test, feature = "x"))]', 'test'],
]) test(`only a cfg that holds solely under test makes test code: ${attribute}`, () => {
  const edge = local('forbidden');
  assert.deepEqual(fixture({ [src]: `${attribute} mod m { use forbidden::X; }` })(src), [phase ? inTest(edge) : edge]);
});

const git = { kind: 'external-program', to: 'git' };
for (const source of [
  'use std::process::Command; fn f() { Command::new("git").status(); }',
  'use std::process::{Stdio, Command}; fn f() { Command::new("git").stdout(Stdio::null()); }',
  'fn f() { std::process::Command::new("git"); }',
  'use std::process::Command as Cmd; fn f() { Cmd::new("git"); }',
  'use std::process; fn f() { process::Command::new("git"); }',
  'use tokio::process::Command; async fn f() { Command::new("git").status().await; }',
  'use std::process::Command; fn f() { assert!(Command::new("git").status().unwrap().success()); }',
]) test(`a std or tokio Command reads its program: ${source}`, () => {
  assert.deepEqual(fixture({ [src]: source })(src), [git]);
});

for (const operand of ['name', 'format!("{name}")', 'program()', 'env!("TOOL")', '"./tool"']) {
  test(`a launch whose program is not a readable literal is computed: ${operand}`, () => {
    const source = `use std::process::Command; fn f(name: &str) { Command::new(${operand}); }`;
    assert.deepEqual(fixture({ [src]: source })(src), [{ kind: 'computed', to: `Command::new(${operand})` }]);
  });
}

for (const source of [
  'struct Command; impl Command { fn new(_: &str) -> Self { Command } } fn f() { Command::new("git"); }',
  'use clap::Command; fn f() { Command::new("git"); }',
]) test(`another type named Command is no launch: ${source}`, () => {
  assert.deepEqual(fixture({ [src]: source })(src), []);
});

for (const [executable, edge] of [
  ['/usr/bin/git', git],
  ['/bin/sh', { kind: 'external-program', to: 'sh' }],
  ['/opt/tool/bin/x', { kind: 'launch', to: '/opt/tool/bin/x' }],
]) test(`an absolute program keeps the identity the Node reader gives it: ${executable}`, () => {
  const source = `fn f() { std::process::Command::new("${executable}"); }`;
  assert.deepEqual(fixture({ [src]: source })(src), [edge]);
});

function launching(t, source, programs) {
  return repository(t, { 'packages/a/Cargo.toml': `[package]\nname = 'a'\nedition = '2021'`, 'packages/a/src/lib.rs': source }, table => {
    table.pieces.a.readers.push('rust');
    if (programs) table.pieces.a.external.programs = programs;
  }).result.problems;
}

test('a program a Rust file starts needs its runtime program permission', t => {
  const source = 'use std::process::Command;\npub fn run() { Command::new("git").status().unwrap(); }\n';
  assert.deepEqual(launching(t, source), ['packages/a/src/lib.rs (runtime): external-program -> git']);
  assert.deepEqual(launching(t, source, { runtime: ['git'], test: [] }), []);
});

test('a program started in cfg(test) code needs the test permission, not the runtime one', t => {
  const source = '#[cfg(test)]\nmod tests {\n  use std::process::Command;\n  #[test]\n  fn runs() { Command::new("git").status().unwrap(); }\n}\n';
  assert.deepEqual(launching(t, source, { runtime: ['git'], test: [] }), ['packages/a/src/lib.rs (test): external-program -> git']);
  assert.deepEqual(launching(t, source, { runtime: [], test: ['git'] }), []);
});

test('if-let chains and open-ended range patterns are read, and what follows them too; other broken Rust still fails', () => {
  const read = fixture({ [src]: `fn f() {
    if let Some(leg) = &c.leg && let Trip::Drop(store) = &mut leg.trip && let S { x, .. } = y { git() }
    match p { (15.., 7..=12) => 5, Some(3..) | [4.., 5] => 6, 9.. if x => 7, 20.. => 8, _ => 1 };
    std::process::Command::new("git");
  }` });
  assert.deepEqual(read(src), [{ kind: 'external-program', to: 'git' }]);
  const broken = fixture({ [src]: 'fn f() { let = ; }' });
  assert.deepEqual(broken(src), [{ kind: 'invalid', to: 'unparseable Rust' }]);
});
