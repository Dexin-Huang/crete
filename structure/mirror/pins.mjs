import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { workspace } from './core.mjs';

export function compilerPins(files) {
  const root = workspace(files);
  try {
    const compiled = spawnSync('cargo', ['rustdoc', '--offline', '--quiet', '--lib', '--jobs', '1', '--', '-Z', 'unstable-options', '--output-format', 'json'], {
      cwd: root, encoding: 'utf8', timeout: 20000,
      env: { PATH: process.env.PATH, HOME: root, TMPDIR: process.env.TMPDIR,
        CARGO_HOME: join(root, '.cargo'), CARGO_TARGET_DIR: join(root, 'target'), CARGO_NET_OFFLINE: 'true',
        RUSTUP_HOME: process.env.RUSTUP_HOME ?? join(process.env.HOME, '.rustup'), RUSTUP_AUTO_INSTALL: '0', RUSTUP_NO_UPDATE_CHECK: '1' },
    });
    if (compiled.error?.code === 'ENOENT' || /only accepted on the nightly compiler|toolchain .* is not installed/.test(compiled.stderr)) {
      return { skipped: compiled.error?.message ?? compiled.stderr.trim() };
    }
    if (compiled.status !== 0) throw new Error(`rustdoc failed (${compiled.status}): ${compiled.error?.message ?? compiled.stderr}`);
    const doc = JSON.parse(readFileSync(join(root, 'target/doc/pins_mirror.json'), 'utf8'));
    const pins = [];
    function types(value, receiver) {
      if (!value) return [];
      if (value.generic === 'Self') return types(receiver);
      if (value.resolved_path) {
        const ref = value.resolved_path;
        const path = doc.paths[ref.id]?.path;
        if (!path) throw new Error(`rustdoc path absent: ${ref.id}`);
        const wrapper = ['std', 'alloc', 'core'].includes(path[0]) && ['Box', 'Vec', 'Option', 'Result'].includes(path.at(-1));
        return [...(wrapper ? [] : [path.join('::')]), ...types(ref.args, receiver)];
      }
      return typeof value === 'object' ? Object.values(value).flatMap(v => types(v, receiver)) : [];
    }
    function emit(item, fn, receiver) {
      const sig = item.inner.function.sig;
      pins.push({ fn, takes: [...new Set(sig.inputs.filter(([name]) => name !== 'self').flatMap(([, type]) => types(type, receiver)))].sort(),
        gives: [...new Set(types(sig.output, receiver))].sort(),
        ...(receiver ? { owner: receiver.resolved_path.path.split('::').at(-1) } : {}) });
    }
    const publicTypes = new Set();
    function visit(id, prefix = [], alias, seen = new Set()) {
      if (seen.has(id)) return;
      seen = new Set([...seen, id]);
      const item = doc.index[id];
      if (!item) throw new Error(`rustdoc item absent: ${id}`);
      const name = alias ?? item.name;
      if (item.inner.module) {
        const next = item.inner.module.is_crate ? prefix : [...prefix, name];
        for (const child of item.inner.module.items) if (doc.index[child]?.visibility === 'public') visit(child, next, undefined, seen);
      } else if (item.inner.use) {
        const use = item.inner.use;
        visit(use.id, prefix, use.name, seen);
      } else if (item.inner.function) emit(item, [...prefix, name].join('::'));
      else publicTypes.add(id);
    }
    visit(doc.root);
    for (const item of Object.values(doc.index)) {
      const impl = item.inner.impl;
      if (!impl || !item.span || item.crate_id !== 0 || impl.is_synthetic || impl.blanket_impl) continue;
      const receiver = impl.for.resolved_path;
      if (!receiver) throw new Error('Mirror fixture needs a named receiver');
      const localTrait = impl.trait && doc.paths[impl.trait.id]?.crate_id === 0;
      if (!localTrait && !publicTypes.has(receiver.id)) continue;
      for (const id of impl.items) {
        const method = doc.index[id];
        if (method?.inner.function && (impl.trait || method.visibility === 'public')) emit(method, `${receiver.path}::${method.name}`, impl.for);
      }
    }
    return { pins, formatVersion: doc.format_version };
  } finally { rmSync(root, { recursive: true, force: true }); }
}

export function comparePins(actual, reported) {
  const keys = pins => new Set(pins.map(({ fn, takes, gives, owner }) => JSON.stringify({ fn, takes: [...takes].sort(), gives: [...gives].sort(), ...(owner ? { owner } : {}) })));
  const expected = keys(actual), found = keys(reported);
  return { missing: [...expected].filter(key => !found.has(key)), extra: [...found].filter(key => !expected.has(key)) };
}
