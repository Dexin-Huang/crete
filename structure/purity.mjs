import { posix as path } from 'node:path';
import { parseRust } from './readers/rust-parse.mjs';
import { parse } from 'smol-toml';
import { matches } from './globs.mjs';

// A pure block touches nothing outside its pins: no files, network, clock, environment, threads or output.
// Rust enforces most of it: a #![no_std] library without unsafe code cannot reach the operating system.
const flat = text => text.replace(/\s+/g, '');
const NO_STD = ['no_std', 'cfg_attr(not(test),no_std)'];

function sourceProblems(file, text, crateRoot) {
  const problems = [];
  const tree = parseRust(text);
  const at = node => `${file}:${text.slice(0, node.from).split('\n').length}`;
  let noStd = false, forbidUnsafe = false;
  tree.iterate({
    enter(node) {
      if (node.name === 'InnerAttribute' && crateRoot && node.node.parent?.name === 'SourceFile') {
        const meta = flat(text.slice(node.from, node.to)).slice(3, -1);
        if (NO_STD.includes(meta)) noStd = true;
        if (/^forbid\((?:.*,)?unsafe_code(?:,.*)?\)$/.test(meta)) forbidUnsafe = true;
      }
      const named = node.name === 'ExternCrateDeclaration' && (node.node.getChild('Identifier') ?? node.node.getChild('BoundIdentifier'));
      if (named && text.slice(named.from, named.to) === 'std') {
        problems.push(`${at(node)}: extern crate std brings the operating system back into a pure block`);
      }
      if (node.name === 'Identifier' && ['env', 'option_env'].includes(text.slice(node.from, node.to))) {
        const next = node.node.nextSibling;
        let use = node.node.parent;
        while (use && use.name !== 'UseDeclaration') use = use.parent;
        if (next?.name === '!' || use) problems.push(`${at(node)}: ${text.slice(node.from, node.to)}! reads the build environment, an input with no pin`);
      }
    },
  });
  if (crateRoot && !noStd) problems.push(`${file}: a pure block's crate root needs #![no_std] (or #![cfg_attr(not(test), no_std)])`);
  if (crateRoot && !forbidUnsafe) problems.push(`${file}: a pure block's crate root needs #![forbid(unsafe_code)]`);
  return problems;
}

export function checkPurity(table, files, text, owner) {
  const problems = [];
  const pure = name => table.pieces[name]?.pure === true;
  for (const [name, row] of Object.entries(table.pieces)) {
    if (!row.pure) continue;
    const say = message => problems.push(`${name} (pure): ${message}`);
    for (const target of row.imports.runtime) {
      const piece = typeof target === 'string' ? target : target.piece;
      if (piece === '*' || !pure(piece)) say(`may import only pure blocks, not ${piece}`);
    }
    if (row.launches.length) say('may not launch programs');
    if (row.external.runtime.length || row.external.programs?.runtime?.length) say('may not use outside packages or programs at runtime');
    if (row.dynamic?.runtime) say('may not load code chosen at runtime');
    const own = files.filter(file => owner(file) === name);
    const runtime = own.filter(file => !matches(file, [...table.testPaths, ...(row.testPaths ?? [])]));
    const manifests = own.filter(file => path.basename(file) === 'Cargo.toml').map(file => ({ file, toml: parse(text(file)) })).filter(({ toml }) => toml.package);
    if (manifests.length !== 1) { say(`must be exactly one Rust library crate, found ${manifests.length} packages`); continue; }
    const [{ file: manifest, toml }] = manifests;
    const dir = path.dirname(manifest);
    const inCrate = file => path.relative(dir, file);
    if (toml.lib?.['proc-macro'] || toml.lib?.proc_macro) say('a procedural macro runs with the whole operating system at build time');
    if (toml.bin?.length || own.some(file => /^src\/(?:main\.rs|bin\/)/.test(inCrate(file)))) say('must be a library: programs belong in edge blocks');
    if (toml.package.build !== undefined && toml.package.build !== false) say('may not have a build script');
    else if (toml.package.build !== false && own.includes(path.join(dir, 'build.rs'))) say('may not have a build script (build.rs)');
    const crateRoot = path.join(dir, toml.lib?.path ?? 'src/lib.rs');
    if (!own.includes(crateRoot)) { say(`crate root ${crateRoot} is not a tracked file of this block`); continue; }
    for (const file of runtime.filter(file => file.endsWith('.rs'))) {
      for (const problem of sourceProblems(file, text(file), file === crateRoot)) say(problem);
    }
  }
  return problems;
}
