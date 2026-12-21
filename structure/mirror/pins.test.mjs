import assert from 'node:assert/strict';
import { test } from 'node:test';
import rust from '../readers/rust.mjs';
import { compilerPins, comparePins } from './pins.mjs';

const files = {
  'Cargo.toml': '[package]\nname="pins-mirror"\nversion="0.0.0"\nedition="2021"\n[workspace]\n[dependencies]\ncontracts={path="contracts"}',
  'contracts/Cargo.toml': '[package]\nname="contracts"\nversion="0.0.0"\nedition="2021"',
  'contracts/src/lib.rs': 'pub struct Input; pub struct Output; pub trait Foreign { fn foreign(&self, value: Input) -> Output; }',
  'src/lib.rs': `use contracts::{Input as In, Output};
    pub fn free(_: &Option<Vec<Box<In>>>) -> Result<Output, ()> { Ok(Output) }
    pub struct Service;
    impl Service { pub fn method(&self, _: In) -> Output { Output } fn hidden() {} }
    pub trait Local { fn local(&self, value: In) -> Output; }
    impl Local for String { fn local(&self, _: In) -> Output { Output } }
    impl contracts::Foreign for Service { fn foreign(&self, _: In) -> Output { Output } }
    mod private { pub fn reexport(_: contracts::Input) -> contracts::Output { contracts::Output } pub fn hidden() {} }
    pub use private::reexport as visible;
    pub mod nested { pub fn run(_: contracts::Input) -> contracts::Output { contracts::Output } }
  `,
};

test('rustdoc JSON independently checks public pins and detects a planted omission', () => {
  const actual = compilerPins(files);
  assert.equal(actual.skipped, undefined, 'the compiler oracle must run; a mirror that cannot run proves nothing');
  assert.equal(actual.pins.length, 6, 'compiler oracle must observe every fixture signature');
  rust.setup(Object.entries(files).map(([file, text]) => ({ file, text })), Object.keys(files));
  const reported = rust.pins('src/lib.rs');
  assert.deepEqual(comparePins(actual.pins, reported), { missing: [], extra: [] });
  const omitted = comparePins(actual.pins, reported.filter(pin => pin.fn !== 'Service::method'));
  assert.equal(omitted.missing.length, 1);
  assert.match(omitted.missing[0], /Service::method/);
  const wrongType = comparePins(actual.pins, reported.map(pin => pin.fn === 'free' ? { ...pin, takes: [] } : pin));
  assert.equal(wrongType.missing.length, 1);
  assert.equal(wrongType.extra.length, 1);
});
