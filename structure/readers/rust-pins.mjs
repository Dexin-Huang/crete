import { posix as path } from 'node:path';
import { parseRust, rustLiterals } from './rust-parse.mjs';
import { firstSentence, oneLine } from './says.mjs';

const children = node => {
  const result = [];
  for (let child = node?.firstChild; child; child = child.nextSibling) result.push(child);
  return result;
};
const primitives = new Set('bool char str u8 u16 u32 u64 u128 usize i8 i16 i32 i64 i128 isize f32 f64'.split(' '));
const prelude = new Set('Box Vec Option Result String ToString Clone Copy Default Eq PartialEq Ord PartialOrd Iterator IntoIterator Into From AsRef AsMut Send Sync Sized Unpin Drop Fn FnMut FnOnce ExactSizeIterator DoubleEndedIterator Extend Future IntoFuture'.split(' '));

export function rustPins(index, inputs) {
  const texts = new Map(inputs.filter(({ file }) => file.endsWith('.rs')).map(({ file, text }) => [file, text]));
  const roots = new Map(), modules = [], impls = [], pins = new Map(), definitions = new Map(), does = new Map();
  const source = (mod, node) => node ? texts.get(mod.file).slice(node.from, node.to).replaceAll('r#', '') : '';
  const publicItem = (mod, node) => source(mod, node.getChild('Vis')) === 'pub';
  const itemName = (mod, node) => source(mod, node.getChild('BoundIdentifier') ?? node.getChild('TypeIdentifier'));
  function readModule(crate, file, names = [], parent, body, ancestry = new Set()) {
    if (!texts.has(file) || (!body && ancestry.has(file))) return;
    const mod = { kind: 'module', crate, file, names, parent, items: new Map(), uses: [], attributeMacros: new Set() };
    modules.push(mod);
    const tree = mod.tree = body ?? parseRust(texts.get(file)).topNode;
    const base = body ? path.join(parent.base, names.at(-1)) : !parent || path.basename(file) === 'mod.rs' ? path.dirname(file) : file.slice(0, -3);
    mod.base = base;
    for (const wrapped of children(tree)) {
      for (const attr of wrapped.getChildren('Attribute')) {
        const head = attr.getChild('MetaItem')?.firstChild;
        if (head) mod.attributeMacros.add(source(mod, head));
      }
      const node = wrapped.name === 'AttributeItem' ? children(wrapped).find(n => n.name !== 'Attribute') : wrapped;
      if (!node) continue;
      const name = itemName(mod, node);
      const pub = publicItem(mod, node);
      if (node.name === 'ModItem') {
        const inline = node.getChild('DeclarationList');
        const attr = wrapped.name === 'AttributeItem' ? source(mod, wrapped).match(/#\[path\s*=\s*"([^"]+)"\]/)?.[1] : undefined;
        const candidates = attr ? [path.join(path.dirname(file), attr)] : [path.join(base, name + '.rs'), path.join(base, name, 'mod.rs')];
        const available = candidates.filter(f => texts.has(f));
        const child = inline ? readModule(crate, file, [...names, name], mod, inline, ancestry)
          : available.length === 1 ? readModule(crate, available[0], [...names, name], mod, undefined, new Set([...ancestry, file])) : undefined;
        if (child) mod.items.set(name, { ...child, pub });
      } else if (node.name === 'UseDeclaration') {
        function use(n, prefix = []) {
          if (n.name === 'UseDeclaration' || n.name === 'UseList') { for (const c of children(n)) use(c, prefix); return; }
          if (n.name === 'ScopedUseList') {
            const list = n.getChild('UseList');
            const head = source(mod, n).slice(0, list.from - n.from).replace(/::$/, '').split('::').filter(Boolean);
            use(list, [...prefix, ...head]); return;
          }
          if (!['Identifier', 'BoundIdentifier', 'self', 'ScopedIdentifier', 'UseAsClause', 'UseWildcard'].includes(n.name)) return;
          const [original, alias] = source(mod, n).split(/\s+as\s+/);
          let parts = [...prefix, ...original.split('::').filter(Boolean)];
          if (parts.at(-1) === 'self') parts = parts.slice(0, -1);
          mod.uses.push({ parts, name: alias ?? parts.at(-1), pub });
        }
        use(node);
      } else if (node.name === 'ExternCrateDeclaration') {
        const match = source(mod, node).match(/extern\s+crate\s+(\w+)(?:\s+as\s+(\w+))?/);
        if (match) mod.uses.push({ parts: [match[1]], name: match[2] ?? match[1], pub, external: true });
      } else if (node.name === 'ImplItem') impls.push({ mod, node });
      else if (['FunctionItem', 'StructItem', 'EnumItem', 'UnionItem', 'TraitItem', 'TypeItem'].includes(node.name)) {
        mod.items.set(name, { kind: node.name === 'FunctionItem' ? 'fn' : 'type', mod, node, name, pub });
      }
    }
    return mod;
  }
  for (const crate of index.crates.values()) {
    const entries = [...index.entries].filter(([, crates]) => crates.has(crate)).map(([file]) => file);
    const main = path.join(crate.dir, 'src/main.rs');
    if (texts.has(main) && !entries.includes(main)) entries.push(main);
    for (const file of entries) {
      const mod = readModule(crate, file);
      if (mod) { if (!roots.has(crate)) roots.set(crate, mod); mod.root = true; }
    }
  }
  function dependency(mod, name) {
    const edges = mod.crate.deps.get(name) ?? (mod.crate.root?.libraries.has(name) ? [mod.crate.root.libraries.get(name)] : []);
    if (edges.length !== 1 || edges[0].kind === 'computed') return;
    const edge = edges[0];
    if (edge.kind === 'external') return { kind: 'external', prefix: edge.to.replaceAll('-', '_') };
    const crates = index.entries.get(edge.to);
    if (crates?.size !== 1) return;
    return roots.get([...crates][0]);
  }
  function resolve(mod, parts, seen = new Set()) {
    if (!mod || !parts.length) return mod;
    if (mod.kind === 'external') return { ...mod, prefix: [mod.prefix, ...parts].join('::') };
    if (mod.kind !== 'module') return;
    const key = `${mod.file}:${mod.names.join('::')}:${parts.join('::')}`;
    if (seen.has(key)) return;
    seen = new Set([...seen, key]);
    const [head, ...tail] = parts;
    if (head === 'crate' || head === mod.crate.lib) return resolve(roots.get(mod.crate), tail, seen);
    if (head === 'self') return resolve(mod, tail, seen);
    if (head === 'super') return resolve(mod.parent, tail, seen);
    // An attribute macro occupies a different namespace from a dependency path.
    const cratePath = tail.length && mod.attributeMacros.has(head) && dependency(mod, head);
    if (cratePath) return resolve(cratePath, tail, seen);
    let target = mod.items.get(head);
    if (!target) {
      const matches = [];
      for (const use of mod.uses) {
        if (use.name === head) {
          const value = use.external ? dependency(mod, use.parts[0]) : resolve(mod, use.parts, seen);
          if (value) matches.push(value);
        } else if (use.name === '*') {
          const value = resolve(mod, [...use.parts.slice(0, -1), head], seen);
          if (value) matches.push(value);
        }
      }
      const unique = [...new Set(matches)];
      if (unique.length > 1) return;
      target = unique[0] ?? dependency(mod, head);
      if (!target && ['std', 'core', 'alloc'].includes(head)) target = { kind: 'external', prefix: head };
      if (!target && prelude.has(head)) target = { kind: 'external', prefix: `std::${head}` };
    }
    return tail.length ? resolve(target, tail, seen) : target;
  }
  const identity = item => ['external', 'unresolved'].includes(item.kind) ? item.prefix : [item.mod.crate.lib, ...item.mod.names, item.name].join('::');
  const exposed = new Set();
  // One item reachable by several public paths is one pin, named by its shortest path (ties: alphabetical).
  const fnPaths = new Map();
  const shorter = (a, b) => a.split('::').length - b.split('::').length || (a < b ? -1 : a > b ? 1 : 0);
  function exports(mod, prefix = [], seen = new Set()) {
    const key = `${mod.file}:${mod.names.join('::')}`;
    if (seen.has(key)) return;
    seen = new Set([...seen, key]);
    function expose(item, name) {
      if (!item) return;
      exposed.add(item);
      if (item.kind === 'module') exports(item, [...prefix, name], seen);
      if (item.kind === 'fn') {
        const fn = [...prefix, name].join('::');
        if (!fnPaths.has(item) || shorter(fn, fnPaths.get(item)) < 0) fnPaths.set(item, fn);
      }
    }
    for (const [name, item] of mod.items) if (item.pub) expose(item, name);
    for (const use of mod.uses.filter(u => u.pub)) {
      if (use.name === '*') {
        const target = resolve(mod, use.parts.slice(0, -1));
        if (target?.kind === 'module') exports(target, prefix, seen);
      } else expose(resolve(mod, use.parts), use.name);
    }
  }
  function emit(mod, node, fn, ownerItem, implNode) {
    const unresolved = new Set();
    const uncertain = name => unresolved.add(name);
    const generics = new Map();
    for (const n of [implNode, node]) {
      for (const parameter of children(n?.getChild('TypeParamList'))) {
        if (parameter.name === 'TypeIdentifier') generics.set(source(mod, parameter), []);
        if (parameter.name === 'ConstrainedTypeParameter') generics.set(source(mod, parameter.getChild('TypeIdentifier')), [parameter.getChild('TraitBounds')].filter(Boolean));
      }
      for (const bound of children(n?.getChild('WhereClause'))) {
        if (bound.name !== 'TypeBoundClause') continue;
        const name = source(mod, bound.firstChild);
        if (generics.has(name)) generics.get(name).push(bound.getChild('TraitBounds'));
      }
    }
    const associated = new Map(children(implNode?.getChild('DeclarationList')).filter(n => n.name === 'TypeItem').map(n => [itemName(mod, n), n.getChild('=')?.nextSibling]));
    function types(n, seen = new Set(), context = mod, bindings = new Map()) {
      if (!n) return [];
      if (n.name === 'SelfParameter') return [];
      if (n.name === 'TypeIdentifier' || n.name === 'ScopedTypeIdentifier') {
        const name = source(context, n);
        if (primitives.has(name)) return [];
        if ((name === 'Self' || name.startsWith('Self::')) && ownerItem) {
          if (ownerItem.kind !== 'unresolved') return [record(ownerItem)];
          if (name.startsWith('Self::') && associated.has(name.slice(6)) && !seen.has(name)) return types(associated.get(name.slice(6)), new Set([...seen, name]));
          if (generics.has(ownerItem.prefix)) return generic(ownerItem.prefix, seen, context, bindings);
          uncertain(name); return [];
        }
        const qualified = n.getChild('QualifiedScope');
        if (qualified) return types(qualified, seen, context, bindings);
        const parameter = name.split('::')[0];
        if (bindings.has(parameter)) return bindings.get(parameter);
        if (generics.has(parameter)) return generic(parameter, seen, context, bindings);
        const item = resolve(context, name.split('::').filter(Boolean));
        if (!item || !['type', 'external'].includes(item.kind)) { uncertain(name); return []; }
        if (item.kind === 'type' && item.node.name === 'TypeItem') return alias(item, undefined, seen, context, bindings);
        return [record(item)];
      }
      if (n.name === 'GenericType') {
        const args = n.getChild('TypeArgList');
        const head = children(n).find(c => c !== args);
        const name = source(context, head);
        const item = resolve(context, name.split('::'));
        if (item?.kind === 'type' && item.node.name === 'TypeItem') return alias(item, args, seen, context, bindings);
        const wrapper = item?.kind === 'external' && /^(std|core|alloc)::(?:.*::)?(Box|Vec|Option|Result)$/.test(item.prefix);
        return [...(wrapper ? [] : types(head, seen, context, bindings)), ...types(args, seen, context, bindings)];
      }
      if (n.name === 'Parameter') return /^self\s*:/.test(source(context, n)) ? [] : types(n.getChild(':')?.nextSibling, seen, context, bindings);
      if (n.name === 'TypeBinding') return types(n.getChild('=')?.nextSibling, seen, context, bindings);
      if (n.name === 'MacroType' || n.type.isError) { uncertain(source(mod, n)); return []; }
      return children(n).flatMap(c => types(c, seen, context, bindings));
    }
    function generic(name, seen, context, bindings) {
      if (seen.has(name)) return [];
      const bounds = generics.get(name);
      if (!bounds.length) return ['generic'];
      return bounds.flatMap(bound => types(bound, new Set([...seen, name]), context, bindings));
    }
    function alias(item, args, seen, context, bindings) {
      const key = identity(item);
      if (seen.has(key)) { uncertain(key); return []; }
      const parameters = children(item.node.getChild('TypeParamList')).filter(n => ['TypeIdentifier', 'ConstrainedTypeParameter'].includes(n.name));
      const arguments_ = children(args).filter(n => !['<', '>', ',', 'Lifetime'].includes(n.name));
      const scoped = new Map();
      parameters.forEach((parameter, i) => {
        const name = source(item.mod, parameter.name === 'TypeIdentifier' ? parameter : parameter.getChild('TypeIdentifier'));
        const fallback = parameter.getChild('=')?.nextSibling ?? parameter.getChild('TraitBounds');
        scoped.set(name, arguments_[i] ? types(arguments_[i], seen, context, bindings)
          : fallback ? types(fallback, seen, item.mod, scoped) : ['generic']);
      });
      return types(item.node.getChild('=')?.nextSibling, new Set([...seen, key]), item.mod, scoped);
    }
    function record(item) {
      const name = identity(item);
      if (item.kind === 'type') definitions.set(name, item.mod.file);
      return name;
    }
    const output = node.getChild('->')?.nextSibling;
    // Its `///` lines, above any attributes.
    const lines = [];
    const outer = node.parent.name === 'AttributeItem' ? node.parent : node;
    for (let above = outer.prevSibling; above?.name === 'LineComment' && source(mod, above).startsWith('///'); above = above.prevSibling) lines.unshift(source(mod, above).slice(3));
    const says = firstSentence(lines);
    const pin = { fn, signature: oneLine(source(mod, node.getChild('ParamList')) + (output ? ` → ${source(mod, output)}` : '')), ...(says ? { says } : {}), takes: [...new Set(types(node.getChild('ParamList')))], gives: [...new Set(types(node.getChild('->')?.nextSibling))] };
    if (unresolved.size) pin.unresolved = [...unresolved];
    if (ownerItem) pin.owner = identity(ownerItem).split('::').at(-1);
    if (!pins.has(mod.file)) pins.set(mod.file, []);
    pins.get(mod.file).push(pin);
  }
  for (const mod of modules.filter(m => m.root)) {
    exports(mod);
    const tree = parseRust(texts.get(mod.file)).topNode;
    for (const node of children(tree)) {
      const marker = node.name === 'LineComment' && texts.get(mod.file).slice(node.from, node.to).match(/^\/\/!\s*does:\s*(.+?)\s*$/);
      if (marker) { does.set(mod.file, marker[1]); break; }
    }
  }
  for (const [item, fn] of fnPaths) emit(item.mod, item.node, fn);
  for (const { mod, node } of impls) {
    const parts = children(node);
    const forNode = node.getChild('for');
    const ownerNode = forNode ? forNode.nextSibling : parts.find(n => !['impl', 'unsafe', 'TypeParamList'].includes(n.name));
    const typeHead = n => n?.name === 'GenericType' ? n.firstChild : ['ReferenceType', 'PointerType'].includes(n?.name) ? typeHead(n.lastChild) : n;
    const ownerName = source(mod, typeHead(ownerNode));
    const builtinOwner = primitives.has(ownerName) ? ownerName
      : typeHead(ownerNode)?.name === 'ArrayType' ? (typeHead(ownerNode).getChild(';') ? 'array' : 'slice') : undefined;
    const ownerItem = resolve(mod, ownerName.split('::')) ?? (builtinOwner
      ? { kind: 'external', prefix: `std::${builtinOwner}` } : { kind: 'unresolved', prefix: ownerName });
    if (!['type', 'external', 'unresolved'].includes(ownerItem.kind)) continue;
    const trait = forNode && resolve(mod, source(mod, typeHead(forNode.prevSibling)).split('::'));
    const localPublic = ownerItem.kind === 'type' && ownerItem.mod.crate === mod.crate && exposed.has(ownerItem);
    const localTrait = trait?.kind === 'type' && trait.node.name === 'TraitItem' && trait.mod.crate === mod.crate;
    if (forNode ? !localTrait && !localPublic : !localPublic) continue;
    for (const wrapped of children(node.getChild('DeclarationList'))) {
      const method = wrapped.name === 'AttributeItem' ? children(wrapped).find(n => n.name === 'FunctionItem') : wrapped;
      if (method?.name === 'FunctionItem' && (forNode || publicItem(mod, method))) {
        emit(mod, method, [...mod.names, ownerName, itemName(mod, method)].join('::'), ownerItem, node);
      }
    }
  }
  for (const [file, values] of pins) pins.set(file, [...new Map(values.map(pin => [JSON.stringify(pin), pin])).values()]);
  // Every struct, enum and type alias, private ones too: a field names what the data holds, whoever may touch it.
  const shapes = new Map();
  const said = (mod, node) => oneLine(source(mod, node).replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g, ' '));
  const inOrder = list => children(list).filter(n => !['(', ')', ',', 'Vis', 'Attribute', 'LineComment', 'BlockComment'].includes(n.name));
  function mentioned(mod, node, uses) {
    if (['TypeIdentifier', 'ScopedTypeIdentifier'].includes(node.name)) {
      const item = resolve(mod, source(mod, node).split('::').filter(Boolean));
      if (item?.kind === 'type') uses.add(identity(item));
    }
    for (const child of children(node)) mentioned(mod, child, uses);
  }
  for (const mod of modules) for (const item of new Set(mod.items.values())) {
    if (item.kind !== 'type' || item.mod !== mod || !['StructItem', 'UnionItem', 'EnumItem', 'TypeItem'].includes(item.node.name)) continue;
    const { node } = item, fields = {}, uses = new Set();
    const named = node.getChild('FieldDeclarationList'), ordered = node.getChild('OrderedFieldDeclarationList');
    const body = named ?? ordered ?? node.getChild('EnumVariantList') ?? node.getChild('=')?.nextSibling;
    for (const field of named?.getChildren('FieldDeclaration') ?? []) fields[source(mod, field.getChild('FieldIdentifier'))] = said(mod, field.getChild(':').nextSibling);
    inOrder(ordered).forEach((field, i) => { fields[i] = said(mod, field); });
    for (const variant of node.getChild('EnumVariantList')?.getChildren('EnumVariant') ?? []) {
      const [name, ...rest] = children(variant).filter(n => n.name !== 'Attribute');
      fields[source(mod, name)] = oneLine(rest.map(part => said(mod, part)).join(' '));
    }
    if (node.name === 'TypeItem' && body) fields['='] = said(mod, body);
    if (body) mentioned(mod, body, uses);
    const id = identity(item), known = shapes.get(id);
    if (!known) shapes.set(id, { file: mod.file, fields, uses: [...uses].filter(use => use !== id) });
    else if (known.file !== mod.file) (known.also ??= []).push(mod.file);
  }
  // What one file declares, with the lines each takes, the files of its crates it names an item or module of, and the
  // text of every string in it. Code marked `cfg(test)` is left out. A path inside a macro's arguments is not seen.
  function inside(file, text) {
    const starts = [0];
    for (let at = text.indexOf('\n'); at >= 0; at = text.indexOf('\n', at + 1)) starts.push(at + 1);
    const line = at => { let low = 0, high = starts.length; while (high - low > 1) { const mid = (low + high) >> 1; if (starts[mid] <= at) low = mid; else high = mid; } return low + 1; };
    const declares = new Map(), uses = new Set(), tests = [];
    const testOnly = (mod, node) => node.name === 'AttributeItem' && node.getChildren('Attribute').some(attr => /^#\[\s*(?:test|cfg\s*\(\s*test\s*\))\s*\]$/.test(source(mod, attr)));
    const add = (kind, name, node) => declares.set(node.from, { name, kind, line: line(node.from), lines: line(node.to) - line(node.from) + 1 });
    const point = (mod, parts) => {
      // The longest start of a path that names something: the rest is a method, a variant or a constant.
      for (let end = parts.length; end; end--) {
        const item = resolve(mod, parts.slice(0, end));
        const to = item?.kind === 'module' ? item.file : item?.mod?.file;
        if (to) { if (to !== file) uses.add(to); return; }
      }
    };
    for (const mod of modules.filter(item => item.file === file)) {
      const named = (node) => {
        if (node.name === 'ModItem' || testOnly(mod, node)) return;
        if (node.name === 'UseDeclaration') return;
        if (['ScopedIdentifier', 'ScopedTypeIdentifier'].includes(node.name)) point(mod, source(mod, node).split('::').filter(part => /^\w+$/.test(part)));
        for (const child of children(node)) named(child);
      };
      const inTest = tests.some(range => range.from <= mod.tree.from && mod.tree.to <= range.to);
      if (inTest) continue;
      for (const use of mod.uses) if (!use.external) point(mod, use.name === '*' ? use.parts.slice(0, -1) : use.parts);
      for (const wrapped of children(mod.tree)) {
        if (testOnly(mod, wrapped)) { tests.push(wrapped); continue; }
        named(wrapped);
        const node = wrapped.name === 'AttributeItem' ? children(wrapped).find(n => n.name !== 'Attribute') : wrapped;
        const path = name => [...mod.names, name].join('::');
        if (node?.name === 'FunctionItem') add('function', path(itemName(mod, node)), node);
        if (node?.name !== 'ImplItem' && node?.name !== 'TraitItem') continue;
        const list = node.getChild('DeclarationList'), forNode = node.getChild('for');
        const owner = node.name === 'TraitItem' ? itemName(mod, node) : source(mod, forNode ? forNode.nextSibling : children(node).find(n => !['impl', 'unsafe', 'TypeParamList'].includes(n.name))).replace(/<[\s\S]*$/, '');
        for (const item of children(list)) {
          const method = item.name === 'AttributeItem' ? children(item).find(n => n.name === 'FunctionItem') : item;
          if (method?.name === 'FunctionItem' && method.getChild('Block')) add('method', `${path(owner)}::${itemName(mod, method)}`, method);
        }
      }
    }
    return {
      declares: [...declares.values()], uses: [...uses].sort(),
      texts: rustLiterals(text).filter(({ at }) => !tests.some(range => range.from <= at && at < range.to)).map(({ text, at }) => ({ text, line: line(at) })),
    };
  }
  return { pins, definitions, does, shapes, inside };
}
