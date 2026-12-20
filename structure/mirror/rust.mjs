import corpus from './corpus.json' with { type: 'json' };
import { writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import rust from '../readers/rust.mjs';
import { workspace, pressure, judge } from './core.mjs';
import { random } from './catalogue-node.mjs';

const seeds = corpus.filter(record => record.reader === 'rust' && Object.keys(record.files ?? {}).some(file => file.endsWith('.rs')));
const shapes = [
  ['qualified', 'pub fn run() -> u8 { dep::value() }'],
  ['use', 'use dep::Value; pub fn run() { let _ = Value; }'],
  ['alias', 'use dep::Value as V; pub fn run() { let _ = V; }'],
  ['extern-alias', 'extern crate dep as d; pub fn run() -> u8 { d::value() }'],
  ['glob', 'use dep::*; pub fn run() -> u8 { value() }'],
  ['group', 'use dep::{self as d, nested::{Value as V}}; pub fn run() { d::value(); let _ = V; }'],
  ['absolute', 'pub type Item = ::dep::Value;'],
  ['raw-identifier', 'pub type Item = r#dep::Value;'],
  ['macro-body', 'macro_rules! make { () => { dep::value() } } pub fn run() -> u8 { make!() }'],
  ['macro-parameter', 'macro_rules! make { ($d:ident) => { $d::value() } } pub fn run() -> u8 { make!(dep) }'],
  ['external-macro', 'pub fn run() -> u8 { dep::number!() }'],
  ['nested-module', 'mod nested { pub fn run() -> u8 { dep::value() } } pub fn run() -> u8 { nested::run() }'],
  ['type-only', 'pub const VALUE: Option<dep::Value> = None;'],
  ['trait', 'pub trait Trait { type Item; } impl Trait for dep::Value { type Item = (); }'],
  ['turbofish', 'pub fn run() { let _ = Vec::<Vec<dep::Value>>::new(); }'],
  ['phantom', 'pub type Item = std::marker::PhantomData<dep::Value>;'],
  ['local-module', 'mod dep { pub fn value() -> u8 { 2 } } pub fn run() -> u8 { dep::value() }'],
  ['local-type', '#[allow(non_camel_case_types)] pub fn run<dep>() { let _ = std::mem::size_of::<dep>(); }'],
  ['comment-string', '// dep::value();\npub const TEXT: &str = "dep::value()";'],
  ['disabled-cfg', '#[cfg(any())] use dep::Value;'],
  ['include', 'include!("detail.rs");', { 'app/src/detail.rs': 'pub fn run() -> u8 { dep::value() }' }],
  ['mod-path', '#[path = "detail.rs"] mod detail; pub fn run() -> u8 { detail::run() }', { 'app/src/detail.rs': 'pub fn run() -> u8 { dep::value() }' }],
  ['public-reexport', 'pub use dep::nested::Value;'],
  ['macro-tokens', 'macro_rules! check { ($e:expr) => { $e } } pub fn run() -> u8 { check!(dep::value()) }'],
];
export function generate(seed, index) {
  const rng = random(seed ^ Math.imul(index + 1, 0x9e3779b1));
  let shape = shapes[index % shapes.length];
  if (seeds.length && index % 4 === 0) {
    const record = seeds[(Math.floor(index / 4) + seed * 17) % seeds.length];
    const source = Object.values(record.files)[Object.keys(record.files).findIndex(file => file.endsWith('.rs'))];
    shape = [record.name, source.replaceAll(/\b(?:forbidden|api|wire_format|renamed|json|serde_json|shared)\b/g, 'dep')];
  }
  const edition = ['2015', '2021', '2024'][Math.floor(rng() * 3)];
  const alias = rng() < 0.5 ? 'dep' : 'renamed';
  const inherited = rng() < 0.5;
  const line = inherited ? `${alias}.workspace = true` : `${alias} = { package = "mirror-dep", path = "../dep" }`;
  const files = {
    'Cargo.toml': `[workspace]\nmembers = ["app", "dep"]\nresolver = "2"\n${inherited ? `[workspace.dependencies]\n${alias} = { package = "mirror-dep", path = "dep" }\n` : ''}`,
    'app/Cargo.toml': `[package]\nname = "app"\nversion = "0.0.0"\nedition = "${edition}"\n[dependencies]\n${line}\n`,
    'dep/Cargo.toml': '[package]\nname = "mirror-dep"\nversion = "0.0.0"\nedition = "2021"\n',
    'dep/src/lib.rs': 'pub struct Value; pub struct Secret; pub struct X;\npub fn value() -> u8 { 1 }\npub fn msg() -> u8 { 1 }\npub fn send(_: u8) {}\npub fn open() -> bool { true }\npub fn parse() {}\npub fn x() {}\npub fn run() {}\npub mod nested { pub use crate::Value; }\n#[macro_export] macro_rules! number { () => { 1u8 } }\n',
    'app/src/lib.rs': (edition === '2015' ? `extern crate ${alias};\n` : '') + shape[1].replaceAll(/\bdep\b/g, alias) + '\n',
  };
  for (const [file, text] of Object.entries(shape[2] ?? {})) files[file] = text.replaceAll(/\bdep\b/g, alias) + '\n';
  if (index >= shapes.length && !shape[2]) {
    const second = shapes[Math.floor(rng() * (shapes.length - 4))];
    files['app/src/lib.rs'] += `mod composed {\n${second[1].replaceAll(/\bdep\b/g, alias)}\n}\n`;
  }
  return { seed, index, shapes: [shape[0], edition, alias, inherited ? 'workspace' : 'path'], entry: 'app/src/lib.rs', files, dependencies: [{ manifest: 'app/Cargo.toml', line, target: 'dep' }] };
}

export async function evaluate(sample, reader = rust, maxLoad = Infinity) {
  const root = workspace(sample.files), checks = [];
  async function check() {
    const waitMs = await pressure(maxLoad);
    const result = spawnSync('cargo', ['check', '--offline', '--quiet', '--message-format=json', '-p', 'app', '--jobs', '1'], {
      cwd: root, encoding: 'utf8', timeout: 20000,
      env: { PATH: process.env.PATH, HOME: root, TMPDIR: root, CARGO_HOME: join(root, '.cargo'), CARGO_TARGET_DIR: join(root, 'target'), CARGO_NET_OFFLINE: 'true', RUSTUP_HOME: process.env.RUSTUP_HOME ?? join(process.env.HOME, '.rustup'), RUSTUP_AUTO_INSTALL: '0', RUSTUP_NO_UPDATE_CHECK: '1' },
    });
    const errors = result.stdout.split('\n').flatMap(line => {
      try { const message = JSON.parse(line); return message.reason === 'compiler-message' && message.message.level === 'error' ? [message.message] : []; } catch { return []; }
    });
    checks.push({ waitMs, status: result.status, errors, stderr: result.stderr, error: result.error?.message });
    return { ok: result.status === 0, errors, status: result.status };
  }
  try {
    if (!(await check()).ok) return { verdict: 'discarded', reason: 'Baseline cargo check failed', checks };
    const actual = [];
    for (const dependency of sample.dependencies) {
      const original = sample.files[dependency.manifest];
      if (!original?.split('\n').includes(dependency.line)) return { verdict: 'discarded', reason: 'Dependency-removal witness absent', checks };
      writeFileSync(join(root, dependency.manifest), original.split('\n').filter(line => line !== dependency.line).join('\n'));
      const removed = await check();
      writeFileSync(join(root, dependency.manifest), original);
      if (!removed.ok) {
        if (!removed.errors.length || !(await check()).ok) return { verdict: 'discarded', reason: 'Removal failed without a reproducible compiler diagnostic', checks };
        actual.push({ file: 'app/source/edges', key: `dependency:${dependency.target}` }, { file: 'app/manifest/edges', key: `declared-use:${dependency.target}` });
      }
    }
    const paths = Object.keys(sample.files);
    reader.setup(paths.filter(file => file.endsWith('Cargo.toml')).map(file => ({ file, text: sample.files[file] })), paths);
    const reported = [];
    for (const file of paths.filter(file => file.startsWith('app/') && (file.endsWith('.rs') || file.endsWith('Cargo.toml')))) {
      const manifest = file.endsWith('Cargo.toml');
      for (const edge of reader.edges(file, sample.files[file])) {
        const target = edge.kind === 'import' ? edge.to.split('/')[0] : edge.kind === 'external' ? edge.to : undefined;
        if (target === 'app') continue;
        reported.push({ ...edge, ...(edge.kind === 'invalid' ? { kind: 'rejected' } : {}), source: file, file: manifest ? 'app/manifest/edges' : 'app/source/edges', key: target ? `${manifest ? 'declared-use' : 'dependency'}:${target}` : edge.kind === 'invalid' ? `diagnostic:${edge.to}` : undefined });
      }
    }
    return { ...judge(actual, reported), actual, reported, checks };
  } finally { rmSync(root, { recursive: true, force: true }); }
}
