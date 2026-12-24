import assert from 'node:assert/strict';
import { test } from 'node:test';
import rust from '../readers/rust.mjs';
import { fixture } from './fixtures.mjs';
import { confirmedWires } from '../flows.mjs';
import { scan } from '../scan.mjs';

function readRust(files) {
  rust.setup(Object.entries(files).map(([file, text]) => ({ file, text })), Object.keys(files));
  return {
    pins: Object.keys(files).flatMap(file => rust.pins(file).map(pin => ({ file, ...pin }))),
    computed: Object.keys(files).flatMap(file => rust.edges(file, files[file]).filter(edge => edge.kind === 'computed')),
  };
}
const manifest = name => `[package]\nname = "${name}"\nversion = "0.0.0"\nedition = "2021"\n`;
const rustFiles = {
  'Cargo.toml': manifest('app') + '[dependencies]\nsignals = { package = "contracts", path = "contracts" }\nforeign = "1"\n',
  'contracts/Cargo.toml': manifest('contracts'),
  'contracts/src/lib.rs': 'pub struct Input; pub struct Output;',
  'src/lib.rs': `use signals::{Input as In, Output};
    pub fn free(input: &Option<Vec<Box<In>>>) -> Result<Output, ()> { todo!() }
    pub struct Local;
    impl Local { pub fn method(&self, input: In) -> Output { todo!() } fn hidden() {} }
    trait LocalTrait { fn local(&self, input: In) -> Output; }
    impl LocalTrait for foreign::Type { fn local(&self, input: In) -> Output { todo!() } }
    impl foreign::Trait for Local { fn foreign(&self, input: In) -> Output { todo!() } }
    impl foreign::Trait for foreign::Type { fn excluded(&self, input: In) -> Output { todo!() } }
    pub mod public;
    mod private;
    pub use private::reexport as visible;
    pub fn unknown(value: Missing) -> Output { todo!() }
  `,
  'src/public.rs': 'pub fn nested(v: super::In) -> super::Output { todo!() }',
  'src/private.rs': 'pub fn reexport(v: crate::In) -> crate::Output { todo!() } pub fn hidden() {}',
};

test('Rust pins follow public modules/reexports, inherent methods and locally defined trait impls', () => {
  const { pins, computed } = readRust(rustFiles);
  assert.deepEqual(pins.map(p => p.fn).sort(), ['Local::foreign', 'Local::method', 'foreign::Type::local', 'free', 'public::nested', 'unknown', 'visible']);
  for (const pin of pins.filter(p => p.fn !== 'unknown')) {
    assert.deepEqual(pin.takes, ['contracts::Input'], pin.fn);
    assert.deepEqual(pin.gives, ['contracts::Output'], pin.fn);
  }
  assert.equal(pins.find(p => p.fn === 'Local::method').owner, 'Local');
  assert.equal(pins.find(p => p.fn === 'foreign::Type::local').owner, 'Type');
  assert.equal(pins.find(p => p.fn === 'visible').file, 'src/private.rs');
  assert.deepEqual(pins.find(p => p.fn === 'unknown').unresolved, ['Missing']);
  assert.deepEqual(computed, []);
});

test('Rust public reexports traverse groups, glob exports and type aliases', () => {
  const { pins, computed } = readRust({
    'Cargo.toml': manifest('app'),
    'src/lib.rs': `mod inner { pub struct Data; pub fn make() -> Data { todo!() } }
      pub use inner::{Data as Public, make};
      pub mod api { pub use crate::inner::*; }
      type Alias = Public;
      impl Public { pub fn new() -> Self { todo!() } }
      pub fn consume(_: Alias) {}`,
  });
  // `make` is public as `make` and as `api::make`: one function, one pin, at its shortest path.
  assert.deepEqual(pins.map(p => p.fn).sort(), ['Public::new', 'consume', 'make']);
  assert.deepEqual(pins.find(p => p.fn === 'consume').takes, ['app::inner::Data']);
  assert.deepEqual(pins.find(p => p.fn === 'Public::new').gives, ['app::inner::Data']);
  assert.deepEqual(computed, []);
});

test('Rust ignores restricted visibility, orphan files, function-local functions and private types', () => {
  const { pins } = readRust({
    'Cargo.toml': manifest('app'),
    'src/lib.rs': `pub(crate) fn hidden() {} pub(super) mod private { pub fn no() {} }
      struct Private; impl Private { pub fn no() {} }
      pub fn yes() { pub fn nested() {} }`,
    'src/orphan.rs': 'pub fn orphan() {}',
  });
  assert.deepEqual(pins.map(p => p.fn), ['yes']);
});

test('Rust generic arguments preserve concrete types and mark unbounded parameters', () => {
  const { pins, computed } = readRust({
    'Cargo.toml': manifest('app'),
    'src/lib.rs': 'pub struct Envelope<T>(T); pub struct Data; pub fn wrap<T>(_: Envelope<&Data>, _: T) -> (u8, Data) { todo!() }',
  });
  assert.deepEqual(pins[0].takes, ['app::Envelope', 'app::Data', 'generic']);
  assert.deepEqual(pins[0].gives, ['app::Data']);
  assert.equal(pins[0].unresolved, undefined);
  assert.deepEqual(computed, []);
});

for (const [why, type, takes, gives, confirmed] of [
  ['the producer defines the type the consumer takes', 'a::Signal', 'a::Signal', 'u8', true],
  ['the producer returns the shared type the consumer takes', 'contracts::Signal', 'contracts::Signal', 'contracts::Signal', true],
  ['the consumer takes a shared type the producer never returns', 'contracts::Signal', 'contracts::Signal', 'u8', false],
  ['the consumer takes another type of the producer', 'a::Signal', 'a::Other', 'a::Signal', false],
  ['the consumer takes another shared type', 'contracts::Signal', 'contracts::Other', 'contracts::Signal', false],
  ['the artifact names no type', undefined, 'a::Signal', 'a::Signal', false],
]) {
  test(`a wire is ${confirmed ? '' : 'not '}confirmed when ${why}`, t => {
    const { table, result } = fixture(t, {
      'packages/a/Cargo.toml': manifest('a') + '[dependencies]\ncontracts = { path = "../contracts" }',
      'packages/a/src/lib.rs': `pub struct Signal; pub struct Other; pub fn make() -> ${gives.replace('a::', '')} { todo!() }`,
      'packages/b/Cargo.toml': manifest('b') + '[dependencies]\na = { path = "../a" }\ncontracts = { path = "../contracts" }',
      'packages/b/src/lib.rs': `pub fn consume(_: ${takes}) {} pub fn give() -> a::Signal { todo!() }`,
      'packages/contracts/Cargo.toml': manifest('contracts'),
      'packages/contracts/src/lib.rs': 'pub struct Signal; pub struct Other;',
    }, table => {
      table.pieces.contracts = { ...structuredClone(table.pieces.a), paths: ['packages/contracts/**'] };
      for (const row of Object.values(table.pieces)) { row.readers = ['node', 'rust']; row.imports.runtime = ['*']; }
    });
    assert.deepEqual(result.problems, []);
    if (type) table.artifacts.middle.type = type;
    const pin = result.pins.find(pin => pin.fn === 'consume');
    assert.equal(pin.file, 'packages/b/src/lib.rs');
    assert.equal(pin.from, 'b');
    const wire = confirmedWires(table, result).find(wire => wire.from === 'a' && wire.to === 'b');
    assert.deepEqual(wire, { from: 'a', to: 'b', artifact: 'middle', confirmed });
    assert.deepEqual(result.typeOwners['a::Signal'], ['a']);
  });
}

test('scan includes empty pins and type ownership for an invalid table', () => {
  const result = scan('/unused', {});
  assert.deepEqual(result.pins, []);
  assert.deepEqual(result.typeOwners, {});
  assert.ok(result.problems.length);
});

test('TypeScript checker pins resolve aliases, reexports, generic arguments and public methods', t => {
  const { result } = fixture(t, {
    'packages/a/package.json': '{"name":"signals","exports":{".":{"types":"./index.ts"}}}',
    'packages/a/index.ts': 'export interface Input { text: string }; export class Output {}',
    'packages/b/index.ts': `import type { Input as In, Output } from 'signals';
      export function free(input: ReadonlyArray<In>): Promise<Output> { throw 0; }
      export class Local {
        method(this: Local, input: In): Output { throw 0; }
        static make(input: In): Output { throw 0; }
        private hidden(input: In): Output { throw 0; }
        protected hiddenToo(input: In): Output { throw 0; }
        #private(input: In): Output { throw 0; }
      }
      interface LocalTrait { method(input: In): Output }
      export class Implementation implements LocalTrait { method(input: In): Output { throw 0; } }
      class Private { method(input: In): Output { throw 0; } }
      function hidden(input: In): Output { throw 0; }
      export { renamed as visible } from './inner.js';
      export const arrow = (input: In): Output => { throw 0; };
      export function unknown(value: Missing): void {}
    `,
    'packages/b/inner.ts': `import type { Input, Output } from 'signals'; export function renamed(input: Input): Output { throw 0; }`,
  }, table => {
    table.pieces.a.node = { names: ['signals'] };
    table.pieces.b.imports.runtime = ['a'];
  });
  const pins = result.pins.filter(pin => pin.file === 'packages/b/index.ts');
  assert.deepEqual(pins.map(p => p.fn).sort(), ['Implementation::method', 'Local::make', 'Local::method', 'arrow', 'free', 'unknown', 'visible']);
  for (const pin of pins.filter(p => p.fn !== 'unknown')) {
    assert.deepEqual(pin.takes, pin.fn === 'free' ? ['builtin:ReadonlyArray', 'a::Input'] : ['a::Input'], pin.fn);
    assert.deepEqual(pin.gives, pin.fn === 'free' ? ['builtin:Promise', 'a::Output'] : ['a::Output'], pin.fn);
    assert.equal(pin.from, 'b');
  }
  assert.equal(pins.find(p => p.fn === 'Local::method').owner, 'Local');
  assert.deepEqual(result.typeOwners['a::Input'], ['a']);
  assert.deepEqual(pins.find(p => p.fn === 'unknown').unresolved, ['Missing']);
  assert.deepEqual(result.edges.filter(e => e.kind === 'computed'), []);
  assert.equal(confirmedWires({ artifacts: { x: { type: 'a::Input' } }, pieces: { a: { paths: ['packages/a/**'], produces: ['x'], consumes: [] }, b: { paths: ['packages/b/**'], produces: [], consumes: ['x'] } } }, result)[0].confirmed, true);
});

test('TypeScript inferred returns, overloads, unions and bounded generics retain named types', t => {
  const { result } = fixture(t, {
    'packages/a/index.ts': `export class Data {};
      export function inferred() { return new Data(); }
      export function bounded<T extends Data>(value: T): T { return value; }
      export function overloaded(value: Data): Data;
      export function overloaded(value: string): string;
      export function overloaded(value: Data | string) { return value; }
      export function tuple(value: [Data, string]): Data | null { return null; }`,
  });
  assert.deepEqual(result.problems, []);
  assert.deepEqual(result.pins.find(p => p.fn === 'inferred').gives, ['a::Data']);
  assert.deepEqual(result.pins.find(p => p.fn === 'bounded').takes, ['a::Data']);
  assert.deepEqual(result.pins.find(p => p.fn === 'bounded').gives, ['a::Data']);
  assert.equal(result.pins.filter(p => p.fn === 'overloaded').length, 2);
  assert.deepEqual(result.pins.find(p => p.fn === 'tuple').takes, ['a::Data']);
});

test('Rust local trait blanket impls, explicit self, where bounds and associated types', () => {
  const { pins, computed } = readRust({
    'Cargo.toml': manifest('app'),
    'src/lib.rs': `pub struct Data; trait Local { type Output; fn run(self: Box<Self>) -> Self::Output; }
      impl<T> Local for &T { type Output = Data; fn run(self: Box<Self>) -> Self::Output { todo!() } }
      pub fn bounded<T>(value: T) -> impl Iterator<Item = Data> where T: AsRef<Data> { todo!() }`,
  });
  assert.equal(pins.find(p => p.fn === 'T::run').owner, 'T');
  assert.deepEqual(pins.find(p => p.fn === 'T::run').takes, []);
  assert.deepEqual(pins.find(p => p.fn === 'T::run').gives, ['app::Data']);
  assert.ok(pins.find(p => p.fn === 'bounded').takes.includes('app::Data'));
  assert.ok(pins.find(p => p.fn === 'bounded').gives.includes('app::Data'));
  assert.deepEqual(computed, []);
});


test('Rust attribute macro imports do not replace the crate in a signature path', () => {
  const { pins, computed } = readRust({
    'Cargo.toml': manifest('app') + '[dependencies]\nsignals = {path="signals"}\nderive = "1"',
    'signals/Cargo.toml': manifest('signals'),
    'signals/src/lib.rs': 'pub struct Output;',
    'src/lib.rs': 'use derive::signals; #[signals] pub fn run() -> signals::Output { todo!() }',
  });
  assert.deepEqual(pins[0].gives, ['signals::Output']);
  assert.deepEqual(computed, []);
});

for (const language of ['Rust', 'TypeScript']) {
  test(`${language} unresolved pin types neither confirm wires nor become dependency findings`, t => {
    const files = language === 'Rust' ? {
      'packages/b/Cargo.toml': manifest('b'),
      'packages/b/src/lib.rs': 'pub fn unknown(_: Missing, _: Missing) -> Other { todo!() }',
    } : {
      'packages/b/index.ts': 'export function unknown(a: Missing, b: Missing): Other { throw 0; }',
    };
    const { table, result } = fixture(t, files, table => { table.pieces.b.readers = ['node', 'rust']; });
    const pin = result.pins.find(p => p.fn === 'unknown');
    assert.deepEqual(pin.unresolved, ['Missing', 'Other']);
    assert.deepEqual(pin.takes, []);
    assert.deepEqual(pin.gives, []);
    assert.deepEqual(result.edges, []);
    assert.deepEqual(result.problems, []);
    assert.equal(confirmedWires(table, result)[0].confirmed, false);
  });
}

test('unresolved pins leave dependency failures intact', t => {
  const { result } = fixture(t, {
    'packages/b/index.ts': 'import "./missing.js"; import(target); export function unknown(a: Missing): void {}',
  });
  assert.deepEqual(result.pins[0].unresolved, ['Missing']);
  assert.deepEqual(result.edges.map(e => e.kind).sort(), ['computed', 'untracked']);
  assert.equal(result.problems.length, 2);
});

test('Rust generic parameters and projections resolve bounds or the generic marker', () => {
  const { pins, computed } = readRust({
    'Cargo.toml': manifest('app') + '[dependencies]\ncontracts = {path="contracts"}\nforeign = "1"',
    'contracts/Cargo.toml': manifest('contracts'),
    'contracts/src/lib.rs': 'pub trait Matcher { type Match; } pub trait Source { type Error; }',
    'src/lib.rs': `use contracts::{Matcher, Source};
      pub fn bounded<S: Source, M, T>(_: S::Error, _: M, _: T) -> M::Match where M: Matcher { todo!() }
      pub fn combined<M: Matcher>(_: M) where M: Source {}
      pub fn qualified<M: Matcher>(_: <M as Matcher>::Match) {}
      pub fn unknown_bound<M: Missing>(_: M) {}
      pub fn unbounded<T>(_: T, _: T::Item) -> T { todo!() }
      pub struct Worker<S, T>(S, T);
      impl<S: Source, T> Worker<S, T> {
        type Output = foreign::Type;
        pub fn run<M: Matcher>(&self, _: S::Error, _: M::Match, _: T) -> Self { todo!() }
        pub fn associated(&self) -> Self::Output { todo!() }
      }
      trait Local { fn run<M: Matcher>(&self, _: M::Match) -> Self::Output; }
      impl Local for foreign::Type { fn run<M: Matcher>(&self, _: M::Match) -> Self::Output { todo!() } }`,
  });
  const byName = name => pins.find(pin => pin.fn === name);
  assert.deepEqual(byName('bounded').takes, ['contracts::Source', 'contracts::Matcher', 'generic']);
  assert.deepEqual(byName('bounded').gives, ['contracts::Matcher']);
  assert.deepEqual(byName('combined').takes, ['contracts::Matcher', 'contracts::Source']);
  assert.deepEqual(byName('qualified').takes, ['contracts::Matcher']);
  assert.deepEqual(byName('unknown_bound').unresolved, ['Missing']);
  assert.deepEqual(byName('unbounded').takes, ['generic']);
  assert.deepEqual(byName('unbounded').gives, ['generic']);
  assert.deepEqual(byName('Worker::run').takes, ['contracts::Source', 'contracts::Matcher', 'generic']);
  assert.deepEqual(byName('Worker::run').gives, ['app::Worker']);
  assert.deepEqual(byName('Worker::associated').gives, ['app::Worker']);
  assert.deepEqual(byName('foreign::Type::run').takes, ['contracts::Matcher']);
  assert.deepEqual(byName('foreign::Type::run').gives, ['foreign::Type']);
  assert.deepEqual(pins.filter(pin => pin.unresolved).map(pin => pin.fn), ['unknown_bound']);
  assert.deepEqual(computed, []);
});

test('TypeScript unbounded function and class parameters use the generic marker', t => {
  const { result } = fixture(t, {
    'packages/a/index.ts': `export interface Bound { value: string }
      export function identity<T>(value: T): T { return value; }
      export class Box<S extends Bound, T> {
        bounded(value: S): S { return value; }
        unbounded(value: T): T { return value; }
      }`,
  });
  for (const name of ['identity', 'Box::unbounded']) {
    const pin = result.pins.find(p => p.fn === name);
    assert.deepEqual(pin.takes, ['generic']);
    assert.deepEqual(pin.gives, ['generic']);
    assert.equal(pin.unresolved, undefined);
  }
  const bounded = result.pins.find(p => p.fn === 'Box::bounded');
  assert.deepEqual(bounded.takes, ['a::Bound']);
  assert.deepEqual(bounded.gives, ['a::Bound']);
});

test('TypeScript platform declarations resolve to builtin markers without owning wires', t => {
  const { table, result } = fixture(t, {
    'packages/b/index.ts': `import type { Readable as Stream } from 'node:stream';
      import type * as StreamTypes from 'node:stream';
      import type { NotAType } from 'node:stream';
      export function platform(signal: AbortSignal, env: NodeJS.ProcessEnv, map: Map<string, string>, stream: Stream): Promise<AbortSignal> { throw 0; }
      export function namespaced(stream: StreamTypes.Readable): void {}
      export function unknownNode(value: NotAType): void {}
      export function inferred() { return new Map<string, AbortSignal>(); }
      export function unknown(value: NotAPlatformType): void {}`,
  }, table => { table.pieces.b.external.runtime = ['node:stream']; });
  const pin = result.pins.find(p => p.fn === 'platform');
  assert.deepEqual(pin.takes, ['builtin:AbortSignal', 'builtin:NodeJS.ProcessEnv', 'builtin:Map', 'builtin:Stream.Readable']);
  assert.deepEqual(pin.gives, ['builtin:Promise', 'builtin:AbortSignal']);
  assert.equal(pin.unresolved, undefined);
  assert.deepEqual(result.pins.find(p => p.fn === 'namespaced').takes, ['builtin:Stream.Readable']);
  assert.deepEqual(result.pins.find(p => p.fn === 'unknownNode').unresolved, ['NotAType']);
  assert.deepEqual(result.pins.find(p => p.fn === 'inferred').gives, ['builtin:Map', 'builtin:AbortSignal']);
  assert.deepEqual(result.pins.find(p => p.fn === 'unknown').unresolved, ['NotAPlatformType']);
  assert.deepEqual(result.typeOwners, {});
  assert.deepEqual(result.problems, []);
  assert.equal(confirmedWires(table, result)[0].confirmed, false);
});

test('TypeScript project types that shadow platform names keep their declared owners', t => {
  const { result } = fixture(t, {
    'packages/a/index.ts': `export interface AbortSignal {} export interface Map<K, V> {}
      export namespace NodeJS { export interface ProcessEnv {} }
      export function local(signal: AbortSignal, map: Map<string, string>, env: NodeJS.ProcessEnv): AbortSignal { return signal; }`,
  });
  const pin = result.pins.find(p => p.fn === 'local');
  assert.deepEqual(pin.takes, ['a::AbortSignal', 'a::Map', 'a::ProcessEnv']);
  assert.deepEqual(pin.gives, ['a::AbortSignal']);
  assert.equal(pin.unresolved, undefined);
});

for (const language of ['Rust', 'TypeScript']) {
  test(`${language} resolved generic bounds confirm wires but unbounded markers do not`, t => {
    const files = language === 'Rust' ? {
      'packages/a/Cargo.toml': manifest('a'),
      'packages/a/src/lib.rs': 'pub trait Matcher { type Match; }',
      'packages/b/Cargo.toml': manifest('b') + '[dependencies]\na = {path="../a"}',
      'packages/b/src/lib.rs': 'use a::Matcher; pub fn bounded<M: Matcher>(_: M::Match) {} pub fn unbounded<T>(_: T) {}',
    } : {
      'packages/a/index.ts': 'export interface Matcher { value: string }',
      'packages/b/index.ts': 'import type { Matcher } from "../a/index.ts"; export function bounded<M extends Matcher>(value: M): void {} export function unbounded<T>(value: T): void {}',
    };
    const { table, result } = fixture(t, files, table => {
      for (const row of Object.values(table.pieces)) row.readers = ['node', 'rust'];
      table.pieces.b.imports.runtime = ['a'];
    });
    assert.deepEqual(result.problems, []);
    table.artifacts.middle.type = 'a::Matcher';
    for (const [fn, expected, confirmed] of [['bounded', 'a::Matcher', true], ['unbounded', 'generic', false]]) {
      const pin = result.pins.find(pin => pin.fn === fn);
      assert.deepEqual(pin.takes, [expected]);
      assert.equal(pin.unresolved, undefined);
      assert.equal(confirmedWires(table, { ...result, pins: [pin] })[0].confirmed, confirmed);
    }
  });
}

test('Rust alias parameters stay scoped and primitive receivers resolve Self to std', () => {
  const { pins } = readRust({
    'Cargo.toml': manifest('app'),
    'src/lib.rs': `pub struct Failure; pub struct Value;
      type Fallible<T> = Result<T, Failure>;
      pub fn text() -> Fallible<String> { todo!() }
      pub fn bounded<T: Eq>(_: T) -> Fallible<Value> { todo!() }
      trait Strip { fn strip(&self) -> &Self; }
      impl Strip for str { fn strip(&self) -> &Self { self } }
      impl Strip for [u16] { fn strip(&self) -> &Self { self } }`,
  });
  const pin = fn => pins.find(p => p.fn === fn);
  assert.deepEqual(pin('text').gives, ['std::String', 'app::Failure']);
  assert.deepEqual(pin('bounded').takes, ['std::Eq']);
  assert.deepEqual(pin('bounded').gives, ['app::Value', 'app::Failure']);
  assert.deepEqual(pin('str::strip').gives, ['std::str']);
  assert.deepEqual(pin('[u16]::strip').gives, ['std::slice']);
  assert.deepEqual(pins.filter(p => p.unresolved), []);
});

test('TypeScript Node platform names resolve in bounds, inline imports and node-only modules', t => {
  const { result } = fixture(t, {
    'packages/a/index.ts': `import type { DatabaseSync } from 'node:sqlite';
      export function bounded<T extends NodeJS.ProcessEnv>(value: T): T { return value; }
      export function inline(value: import('node:fs').Stats): import('node:fs').Stats { return value; }
      export function database(value: DatabaseSync): void {}`,
  }, table => { table.pieces.a.external.runtime = ['node:sqlite', 'node:fs']; });
  const pin = fn => result.pins.find(p => p.fn === fn);
  assert.deepEqual(pin('bounded').takes, ['builtin:NodeJS.ProcessEnv']);
  assert.deepEqual(pin('bounded').gives, ['builtin:NodeJS.ProcessEnv']);
  assert.deepEqual(pin('inline').takes, ['builtin:Stats']);
  assert.deepEqual(pin('inline').gives, ['builtin:Stats']);
  assert.deepEqual(pin('database').takes, ['builtin:DatabaseSync']);
  assert.deepEqual(result.pins.filter(p => p.unresolved), []);
  assert.deepEqual(result.problems, []);
});

test('a JavaScript function is a pin with its call and the comment above it; one no door exports is inner', t => {
  const files = {
    'packages/a/package.json': '{"name":"a","exports":{".":"./index.mjs","./extra":"./extra.mjs"}}',
    'packages/a/index.mjs': 'export { open } from "./core.mjs";\n',
    'packages/a/extra.mjs': 'export const extra = value => value;\n',
    'packages/a/core.mjs': `// The file's own header.

// Opens the ledger. A second sentence.
export function open(dir, { wait = 1 } = {}) {}
/**
 * Closes it
 * for good
 * @param {AbortSignal} signal
 * @returns {Promise<string>}
 */
export function close(signal) {}
// Builds a pair.
function pair() { return { left(x) {} }; }
export const { left } = pair();
`,
  };
  const read = (more = {}) => fixture(t, { ...files, ...more }, table => { table.pieces.b.imports.runtime = [{ piece: 'a', paths: ['packages/a/core.mjs'] }]; })
    .result.pins.filter(pin => pin.from === 'a').map(({ file, from, takes, gives, ...pin }) => pin).sort((x, y) => x.fn < y.fn ? -1 : 1);
  assert.deepEqual(read(), [
    { fn: 'close', signature: '(signal) → Promise<string>', says: 'Closes it for good', inner: true },
    { fn: 'extra', signature: '(value)' },
    { fn: 'left', signature: '(x)', inner: true },
    { fn: 'open', signature: '(dir, { wait = 1 } = {})', says: 'Opens the ledger.' },
  ]);
  // A file another piece imports is a door too.
  assert.equal(read({ 'packages/b/index.ts': 'import { close } from "../a/core.mjs"; close();' }).some(pin => pin.inner), false);
});

test('a Rust pin states its call and the doc lines above it', () => {
  const { pins } = readRust({ 'Cargo.toml': manifest('app'), 'src/lib.rs': `/// Lands an order.
/// Second line.
#[must_use]
pub fn land(
    order: &str,
    dry: bool,
) -> bool { true }
pub fn plain() {}` });
  assert.deepEqual(pins.map(({ fn, signature, says }) => ({ fn, signature, says })), [
    { fn: 'land', signature: '(order: &str, dry: bool) → bool', says: 'Lands an order.' },
    { fn: 'plain', signature: '()', says: undefined },
  ]);
});
