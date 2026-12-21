import { posix as path } from 'node:path';
import { parser } from '@lezer/rust';
import { parse } from 'smol-toml';
import { rustPins } from './rust-pins.mjs';

const rustName = name => name.replaceAll('-', '_');
const computed = to => ({ kind: 'computed', to });
const external = to => ({ kind: 'external', to });

function local(dir, value) {
  if (/^[A-Za-z]:|^\/|\\/.test(value)) return;
  const target = path.join(dir, value).replace(/\/$/, '');
  if (target !== '..' && !target.startsWith('../')) return target;
}

function* declarations(toml) {
  for (const section of [toml, ...Object.values(toml.target ?? {})]) {
    for (const [key, table] of Object.entries(section)) {
      if (/^(?:(?:dev|build)[-_])?dependencies$/.test(key)) for (const [name, spec] of Object.entries(table)) yield [name, spec, key === 'dependencies' ? undefined : 'test'];
    }
  }
}

// A manifest cannot tell which registry versions Cargo selected or whether a patch won.
function overrides(toml, dir) {
  const candidates = [];
  function record(table, key, spec, source, name) {
    if (!spec.path) return;
    const uncertain = computed(`[${table}] ${key} path = ${JSON.stringify(spec.path)}`);
    candidates.push({ source, name: spec.package ?? name, target: local(dir, spec.path), uncertain });
  }
  for (const [source, table] of Object.entries(toml.patch ?? {})) {
    for (const [key, spec] of Object.entries(table)) record(`patch.${source}`, key, spec, source, key);
  }
  for (const [key, spec] of Object.entries(toml.replace ?? {})) {
    const hash = key.lastIndexOf('#');
    const source = hash < 0 ? 'crates-io' : key.slice(0, hash);
    record('replace', key, spec, source, key.slice(hash + 1).split(/[:@]/)[0]);
  }
  return candidates;
}

function inManifest(dir, read) {
  try {
    return read();
  } catch (cause) {
    throw new Error(`${path.join(dir, 'Cargo.toml')}: ${cause.message}`, { cause });
  }
}

function cargoIndex(manifests, paths) {
  const crates = new Map();
  const entries = new Map();
  const sources = new Set(paths.filter(file => file.endsWith('.rs')));
  const roots = [];
  const patches = new Map();
  for (const input of manifests) inManifest(path.dirname(input.file), () => {
    const { file } = input;
    const dir = path.dirname(file);
    const toml = parse(input.text);
    if (toml.patch || toml.replace) patches.set(dir, overrides(toml, dir));
    if (toml.workspace) roots.push({ ...toml.workspace, dir, libraries: new Map() });
    if (!toml.package) return;
    const name = toml.package.name;
    const lib = toml.lib?.name ?? rustName(name);
    const source = toml.lib?.path ?? 'src/lib.rs';
    const to = local(dir, source);
    const crate = { dir, name, lib, entry: to ? { kind: 'import', to } : computed(source), deps: new Map(), manifestEdges: [], toml };
    crates.set(dir, crate);
    const targets = [
      ...(toml.lib?.path !== undefined ? [[toml.lib.path, undefined]] : []),
      ...['bin', 'test', 'example', 'bench'].flatMap(kind => (toml[kind] ?? []).filter(target => target.path !== undefined).map(target => [target.path, kind === 'bin' ? undefined : 'test'])),
      ...(typeof toml.package.build === 'string' ? [[toml.package.build, 'test']] : []),
    ];
    for (const [value, phase] of targets) {
      const target = typeof value === 'string' && local(dir, value);
      crate.manifestEdges.push({ ...(target ? { kind: 'import', to: target } : computed(String(value))), ...(phase ? { phase } : {}) });
    }
    for (const target of [to, ...targets.map(([value]) => typeof value === 'string' && local(dir, value))]) {
      if (!target) continue;
      if (!entries.has(target)) entries.set(target, new Set());
      entries.get(target).add(crate);
    }
  });

  const matches = (root, patterns, dir) => inManifest(root.dir, () => patterns?.some(pattern => path.matchesGlob(dir, path.join(root.dir, pattern).replace(/\/$/, ''))));
  const members = new Set();
  function join(crate, root) {
    crate.root = root;
    const { libraries } = root;
    libraries.set(crate.lib, libraries.has(crate.lib) ? computed(crate.lib) : crate.entry);
    members.add(crate);
  }
  const depth = root => root.dir === '.' ? 0 : root.dir.split('/').length;
  roots.sort((a, b) => depth(b) - depth(a));
  for (const crate of crates.values()) {
    const { dir, toml } = crate;
    const explicit = toml.package.workspace;
    const root = roots.find(r => explicit ? r.dir === inManifest(dir, () => local(dir, explicit)) :
      r.dir === dir || (matches(r, r.members, dir) && !matches(r, r.exclude, dir)));
    if (root) join(crate, root);
  }

  function resolve(crate) {
    const { dir, root, deps } = crate;
    const candidates = patches.get(root?.dir ?? dir);
    const edition = crate.toml.package.edition;
    crate.legacy = ((edition?.workspace ? root?.package?.edition : edition) ?? '2015') === '2015';
    for (const [key, declared, phase] of declarations(crate.toml)) {
      const shared = root?.dependencies;
      const spec = declared.workspace ? (shared && Object.hasOwn(shared, key) ? shared[key] : undefined) : declared;
      const base = declared.workspace ? root?.dir : dir;
      const target = spec?.path && crates.get(local(base, spec.path));
      // Cargo also admits in-tree path dependencies, transitively, as workspace members.
      if (target && root && !target.root && (root.dir === '.' || target.dir.startsWith(root.dir + '/')) &&
          !matches(root, root.exclude, target.dir)) join(target, root);
      const binding = target && key === target.name ? target.lib : rustName(key);
      if (!deps.has(binding)) deps.set(binding, []);
      const edges = deps.get(binding);
      const start = edges.length;
      if (!spec) edges.push(computed(`${key}.workspace = true`));
      else if (spec.path) edges.push(target?.entry ?? computed(spec.path));
      else {
        const pkg = spec.package ?? key;
        const source = spec.git ?? spec.registry ?? 'crates-io';
        const before = edges.length;
        if (candidates) {
          for (const candidate of candidates) {
            if (candidate.name !== pkg || candidate.source !== source) continue;
            candidate.matched = true;
            edges.push(candidate.uncertain);
          }
        }
        if (edges.length === before) edges.push(external(pkg));
      }
      crate.manifestEdges.push(...edges.slice(start).map(edge => ({ ...edge, ...(phase ? { phase } : {}) })));
    }
    delete crate.toml;
  }
  for (const crate of members) inManifest(crate.dir, () => resolve(crate));
  for (const crate of crates.values()) if (!crate.root) inManifest(crate.dir, () => resolve(crate));
  // A transitive-only patch still introduces local code through its own manifest.
  const overrideEdges = new Map();
  for (const [dir, candidates] of patches) {
    const edges = [];
    for (const { target, matched, uncertain } of candidates) {
      const entry = crates.get(target)?.entry;
      if (entry) edges.push(entry);
      else if (target) edges.push({ kind: 'import', to: path.join(target, 'Cargo.toml') });
      if (!matched || !entry) edges.push(uncertain);
    }
    overrideEdges.set(dir, edges);
  }
  return { crates, entries, sources, overrideEdges };
}

function literal(token) {
  if (token.startsWith('r')) return token.slice(token.indexOf('"') + 1, token.lastIndexOf('"'));
  const escapes = { n: '\n', t: '\t', r: '\r', 0: '\0' };
  return token.slice(1, -1).replace(/\\(?:x([\da-f]{2})|u\{([\da-f_]+)\}|\r?\n\s*|(.))/gi, (_, hex, unicode, char) => {
    if (hex || unicode) return String.fromCodePoint(parseInt((hex ?? unicode).replaceAll('_', ''), 16));
    return escapes[char] ?? char ?? '';
  });
}

const includes = new Set(['include', 'include_bytes', 'include_str']);
const beforePath = new Set(['return', 'break', 'yield', 'if', 'else', 'while', 'match', 'in', 'for', 'as', 'use', 'impl', 'let', 'where']);
const isComment = node => node?.name === 'LineComment' || node?.name === 'BlockComment';
function skip(node, direction = 'nextSibling') {
  while (isComment(node)) node = node[direction];
  return node;
}

function rustEdges(owners, file, text, entry) {
  const dir = path.dirname(file);
  const base = entry || path.basename(file) === 'mod.rs' ? dir : file.slice(0, -3);
  const edges = new Map();
  const add = edge => edges.set(`${edge.kind}:${edge.to}`, edge);
  const source = node => text.slice(node.from, node.to);
  const name = node => source(node).replace(/^r#/, '');
  const refs = new Set();
  const calls = [];
  const uncertainMacros = new Map();
  const moduleDirs = [];
  let attributedMod;

  for (const crate of owners) {
    if (!crate) add(computed(`${file} (no package context)`));
    else if (entry && crate.legacy) add(computed(`${file} (edition 2015 not supported)`));
  }

  function reference(id, absolute = false) {
    for (const crate of owners) {
      if (crate?.legacy && !absolute) {
        if (!entry) add(computed(`${file} (edition 2015 not supported)`));
        continue;
      }
      const deps = crate?.deps.get(id);
      if (deps) {
        for (const edge of deps) refs.add(edge);
      } else if (id !== crate?.lib) {
        const member = crate?.root?.libraries.get(id);
        if (member) refs.add(member);
      }
    }
  }

  function modulePath(node) {
    const id = node.getChild('BoundIdentifier');
    if (!id) return;
    const inlineDir = moduleDirs.at(-1);
    const inline = node.getChild('DeclarationList');
    const attrs = node.parent.name === 'AttributeItem' ? node.parent.getChildren('Attribute') : [];
    if (!inline) macroUse(node);
    let explicit;
    for (const attr of attrs) {
      const meta = attr.getChild('MetaItem');
      const key = meta?.firstChild && name(meta.firstChild);
      if (key !== 'path' && !(key === 'cfg_attr' && /\bpath\b/.test(source(meta)))) continue;
      const value = key === 'path' && (meta.getChild('String') ?? meta.getChild('RawString'));
      const to = value && local(inlineDir ?? dir, literal(source(value)));
      if (!to) {
        add(computed(source(attr)));
        explicit = null;
      } else if (explicit !== null) explicit = to;
    }
    if (inlineDir === null || explicit === null) return null;
    if (explicit) {
      if (!inline) add({ kind: 'import', to: explicit });
      return explicit;
    }
    const child = path.join(inlineDir ?? base, name(id));
    if (inline) return child;
    const flat = `${child}.rs`;
    const nested = `${child}/mod.rs`;
    const hasFlat = index.sources.has(flat);
    if (hasFlat === index.sources.has(nested)) {
      add(computed(`${source(node)} (${hasFlat ? 'ambiguous tracked candidates' : 'no tracked candidate'})`));
    } else add({ kind: 'import', to: hasFlat ? flat : nested });
  }

  // In a::{b::{self, C}}, only a starts a path. A separate b::C counts on its own.
  function use(node, prefix, absolute = false) {
    if (node.name === 'UseDeclaration' || node.name === 'UseList') {
      for (let child = node.firstChild; child; child = child.nextSibling) use(child, prefix, absolute);
      return;
    }
    const alias = node.name === 'UseAsClause' && node.lastChild;
    if (alias) node = node.firstChild;
    let head = node;
    if (node.name === 'ScopedUseList' || node.name === 'ScopedIdentifier' || node.name === 'UseWildcard') {
      head = node.firstChild;
      if (head?.name === '::') {
        absolute = true;
        head = skip(head.nextSibling);
      }
      if (!head) return;
      if (head.name === 'UseList') return use(head, prefix, absolute);
    } else if (node.name !== 'self' && node.name !== 'Identifier' && node.name !== 'BoundIdentifier') return;

    if (!prefix) reference(name(head), absolute);
    if (node.name === 'ScopedUseList') {
      const last = node.getChildren('ScopeIdentifier').at(-1);
      use(node.lastChild, name(last ?? head));
    } else {
      const binding = alias || node.lastChild || node;
      const id = binding.name === 'self' ? prefix : binding.name === 'BoundIdentifier' && name(binding);
      if (includes.has(id)) uncertainMacros.set(id, 0);
    }
  }

  function macroUse(node) {
    if (node.parent.name !== 'AttributeItem') return;
    for (const attr of node.parent.getChildren('Attribute')) {
      const meta = attr.getChild('MetaItem');
      if (!meta?.firstChild || name(meta.firstChild) !== 'macro_use') continue;
      const selected = meta.getChild('ParenthesizedTokens')?.getChildren('Identifier').map(name);
      for (const macro of selected ?? includes) {
        if (!uncertainMacros.has(macro)) uncertainMacros.set(macro, node.to);
      }
    }
  }

  function include({ id, start, tokens }) {
    const macro = name(id.lastChild ?? id);
    if (uncertainMacros.get(macro) <= start || start !== id.from || id.name === 'ScopedIdentifier') {
      return add(computed(text.slice(start, tokens.to)));
    }
    const arg = skip(tokens.firstChild.nextSibling);
    const after = skip(arg?.nextSibling);
    if ((arg?.name === 'String' || arg?.name === 'RawString') &&
        (after?.name === ',' ? skip(after.nextSibling) : after)?.from === tokens.lastChild.from) {
      const to = local(dir, literal(source(arg)));
      if (to) return add({ kind: 'import', to });
    }
    add(computed(source(tokens).slice(1, -1).trim()));
  }

  function tokenAttribute(node) {
    const key = skip(node.firstChild.nextSibling);
    if (!key || source(key) !== 'path') return;
    let hash = node.from - 1;
    while (hash >= 0 && /\s/.test(text[hash])) hash--;
    if (text[hash] !== '#') return;
    const equal = skip(key.nextSibling);
    const value = equal?.name === '=' && skip(equal.nextSibling);
    if (value?.name !== 'String' && value?.name !== 'RawString') return;
    add(computed(literal(source(value))));
    // The path, not a second "mod name;" finding, identifies this declaration.
    let next = skip(node.nextSibling);
    while (next && (next.name === 'BracketedTokens' || source(next) === 'pub' || next.name === 'ParenthesizedTokens')) {
      next = skip(next.nextSibling);
    }
    attributedMod = next?.from;
  }

  // Macro arguments and attributes contain token trees, not parsed paths.
  function tokenPath(separator) {
    if (!separator.parent.name.endsWith('Tokens') && separator.parent.name !== 'TokenRepetition') return;
    const prev = skip(separator.prevSibling, 'prevSibling');
    const absolute = prev?.name === 'Identifier' ? beforePath.has(source(prev)) : prev?.name !== 'Metavariable';
    // The separator after a type argument list belongs to that type (Vec::<T>::new).
    const id = absolute ? skip(separator.nextSibling) : prev;
    if (absolute && prev && (source(prev) === '>' || source(prev) === '>>' || prev.name.endsWith('Tokens'))
        && skip(id?.nextSibling)?.name !== '::') return;
    if (!absolute && skip(id.prevSibling, 'prevSibling')?.name === '::') return;
    if (id?.name === 'Identifier') return reference(name(id), absolute);
    if (id?.name !== 'Metavariable' || source(id) === '$crate') return;
    let end = id;
    for (let sep = skip(end.nextSibling); sep?.name === '::'; sep = skip(end.nextSibling)) {
      const next = skip(sep.nextSibling);
      if (next?.name !== 'Identifier' && next?.name !== 'Metavariable') break;
      end = next;
    }
    add(computed(text.slice(absolute ? separator.from : id.from, end.to)));
  }

  const tree = parser.parse(text);
  let invalid = false;
  tree.iterate({ enter: ref => { if (ref.type.isError) invalid = true; } });
  if (invalid) add({ kind: 'invalid', to: 'unparseable Rust' });
  tree.iterate({
    enter(ref) {
      switch (ref.name) {
        case 'ModItem':
          moduleDirs.push(modulePath(ref.node));
          break;
        case 'BracketedTokens':
          tokenAttribute(ref.node);
          break;
        case 'Identifier': {
          if (ref.from === attributedMod || source(ref) !== 'mod') break;
          const id = skip(ref.node.nextSibling);
          if (id?.name !== 'Identifier' && id?.name !== 'Metavariable') break;
          const end = skip(id.nextSibling);
          if (end?.name === ';') add(computed(text.slice(ref.from, end.to)));
          break;
        }
        case 'UseDeclaration':
          use(ref.node);
          return false;
        case 'ExternCrateDeclaration': {
          const node = ref.node;
          macroUse(node);
          const id = skip(node.getChild('crate').nextSibling);
          reference(name(id), true);
          return false;
        }
        case 'MacroDefinition': {
          const id = ref.node.getChild('Identifier');
          if (id && includes.has(name(id)) && !uncertainMacros.has(name(id))) uncertainMacros.set(name(id), ref.from);
          break;
        }
        case 'ScopedIdentifier': case 'ScopedTypeIdentifier': {
          const head = ref.node.firstChild;
          if (head.name === 'ScopeIdentifier') reference(name(head));
          if (head.name === '::') reference(name(skip(head.nextSibling)), true);
          break;
        }
        case '::':
          tokenPath(ref.node);
          break;
        case '!': {
          const bang = ref.node;
          const id = skip(bang.prevSibling, 'prevSibling');
          const tokens = skip(bang.nextSibling);
          if (!id || !tokens?.name.endsWith('Tokens') || !includes.has(name(id.lastChild ?? id))) break;
          let first = id;
          while (skip(first.prevSibling, 'prevSibling')?.name === '::') {
            const separator = skip(first.prevSibling, 'prevSibling');
            const part = skip(separator.prevSibling, 'prevSibling');
            first = part?.name === 'Identifier' ? part : separator;
          }
          calls.push({ id, start: first.from, tokens });
          break;
        }
      }
    },
    leave(ref) {
      if (ref.name === 'ModItem') moduleDirs.pop();
    },
  });
  for (const call of calls) include(call);
  for (const edge of refs) add(edge);
  return [...edges.values()];
}

let index, signatures;
const files = ['**/*.rs', '**/Cargo.toml'];
export default {
  name: 'rust',
  files,
  manifests: files,
  setup(manifests, paths) {
    index = cargoIndex(manifests.filter(({ file }) => file.endsWith('Cargo.toml')), paths);
    signatures = rustPins(index, manifests);
  },
  does(file) { return signatures.does.get(file); },
  pins(file) { return signatures.pins.get(file) ?? []; },
  typeDefinitions() { return signatures.definitions; },
  edges(file, text) {
    const { crates, entries } = index;
    const dir = path.dirname(file);
    if (path.basename(file) === 'Cargo.toml') {
      const edges = [...(crates.get(dir)?.manifestEdges ?? [])];
      if (index.overrideEdges.has(dir)) edges.push(...index.overrideEdges.get(dir));
      return edges;
    }
    if (entries.has(file)) return rustEdges(entries.get(file), file, text, true);
    let owner = dir;
    while (!crates.has(owner) && owner !== '.') owner = path.dirname(owner);
    const relative = path.relative(owner, file);
    const entry = /^(?:src\/main|build|(?:src\/bin|tests|examples|benches)\/[^/]+(?:\/main)?)\.rs$/.test(relative) ||
      (!crates.has(owner) && /^(?:main|lib)\.rs$/.test(path.basename(file)));
    return rustEdges([crates.get(owner)], file, text, entry);
  },
};
