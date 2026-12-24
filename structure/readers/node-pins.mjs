import { posix as path } from 'node:path';
import ts from 'typescript';
import nodePlatform from './node-platform.json' with { type: 'json' };
import { firstSentence, oneLine } from './says.mjs';
import { nodeShapes } from './node-shapes.mjs';

const typed = file => /\.(?:[cm]?ts|tsx)$/.test(file);
const code = file => /\.(?:[cm]?[jt]s|[jt]sx)$/.test(file);
const defaultLib = ts.getDefaultLibFilePath({ target: ts.ScriptTarget.Latest });
const platformFile = file => path.dirname(file) === path.dirname(defaultLib) && /^lib\..*\.d\.ts$/.test(path.basename(file));

// TypeScript's own library files never change: parsed once, shared by every scan of this process.
const platformTrees = new Map();

// What the comment directly above a declaration says: its JSDoc, or a run of `//` lines.
function saysOf(declaration) {
  let node = declaration;
  // Only the declaration that names the function: a comment above an enclosing function is not about it.
  while ([ts.SyntaxKind.VariableDeclaration, ts.SyntaxKind.VariableDeclarationList, ts.SyntaxKind.VariableStatement, ts.SyntaxKind.PropertyAssignment, ts.SyntaxKind.ExportAssignment].includes(node.parent.kind)) node = node.parent;
  const text = node.getSourceFile().text;
  let next = node.getStart();
  const lines = [];
  for (const { pos, end, kind } of (ts.getLeadingCommentRanges(text, node.getFullStart()) ?? []).reverse()) {
    if (/\n\s*\n/.test(text.slice(end, next))) break;
    const comment = text.slice(pos, end);
    if (kind === ts.SyntaxKind.MultiLineCommentTrivia) {
      if (!lines.length && comment.startsWith('/**')) return firstSentence(comment.slice(3, -2).split('\n').map(line => line.replace(/^\s*\*/, '')));
      break;
    }
    lines.unshift(comment.slice(2));
    next = pos;
  }
  return firstSentence(lines);
}

// `doors` are the files a package's manifest exports. In a piece that has one, a function no door exports is `inner`.
export function nodePins(texts, tree, owner, folders, pieces, doors) {
  const files = [...texts.keys()].filter(code);
  const pins = new Map(), definitions = new Map();
  const trees = new Map(files.map(file => [file, tree(file)]));
  const readFile = file => texts.get(file) ?? (platformFile(file) ? ts.sys.readFile(file) : undefined);
  function target(file) {
    const stem = file.replace(/\.[cm]?js$/, '');
    return [file, ...['.ts', '.tsx', '.mts', '.cts', '.d.ts', '.js', '.mjs', '.cjs'].flatMap(ext => [stem + ext, path.join(file, 'index' + ext)])].find(candidate => trees.has(candidate));
  }
  function entry(folder, subpath) {
    let manifest;
    try { manifest = JSON.parse(texts.get(path.join(folder, 'package.json')) ?? '{}'); } catch { return; }
    function select(value) {
      if (typeof value === 'string') return target(path.join(folder, value));
      if (!value || typeof value !== 'object') return;
      for (const key of ['types', 'import', 'default', ...Object.keys(value)]) {
        const file = select(value[key]);
        if (file) return file;
      }
    }
    const exported = manifest.exports;
    const value = subpath ? exported?.['./' + subpath] : exported?.['.'] ?? exported;
    return select(value) ?? (subpath ? target(path.join(folder, subpath)) : select(manifest.types ?? manifest.typings ?? manifest.main) ?? target(path.join(folder, 'index')));
  }
  const packages = new Map();
  for (const [id, folder] of folders) for (const name of pieces[id]?.node?.names ?? []) packages.set(name, folder);
  for (const [file, text] of texts) if (path.basename(file) === 'package.json') {
    try { const manifest = JSON.parse(text); if (manifest.name) packages.set(manifest.name, path.dirname(file)); } catch {}
  }
  const host = {
    getSourceFile(file) {
      const known = platformFile(file) ? platformTrees : trees;
      if (!known.has(file)) {
        const text = readFile(file);
        if (text !== undefined) known.set(file, ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true));
      }
      return known.get(file);
    },
    getDefaultLibFileName: () => defaultLib,
    writeFile() {},
    getCurrentDirectory: () => '',
    getDirectories: () => [],
    fileExists: file => texts.has(file) || (platformFile(file) && ts.sys.fileExists(file)),
    readFile,
    getCanonicalFileName: file => file,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => '\n',
    resolveModuleNames(names, containingFile) {
      return names.map(name => {
        let file;
        if (name.startsWith('.')) file = target(path.normalize(path.join(path.dirname(containingFile), name)));
        else {
          const pkg = [...packages.keys()].sort((a, b) => b.length - a.length).find(pkg => name === pkg || name.startsWith(pkg + '/'));
          if (pkg) file = entry(packages.get(pkg), name.slice(pkg.length + 1));
        }
        return file ? { resolvedFileName: file } : undefined;
      });
    },
  };
  const program = ts.createProgram(files, { types: [], allowJs: true, noEmit: true, target: ts.ScriptTarget.Latest, module: ts.ModuleKind.ESNext }, host);
  const checker = program.getTypeChecker();
  const unalias = symbol => symbol?.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
  function nodeBuiltin(name) {
    let root = name;
    while (ts.isQualifiedName(root)) root = root.left;
    const symbol = checker.getSymbolAtLocation(root);
    let type;
    if (!symbol?.declarations?.length) type = nodePlatform.globals[name.getText()];
    else {
      for (const declaration of symbol.declarations ?? []) {
        let imported;
        if (ts.isImportSpecifier(declaration)) imported = (declaration.propertyName ?? declaration.name).text;
        else if (ts.isNamespaceImport(declaration)) imported = '';
        else if (ts.isImportClause(declaration)) imported = 'default';
        else continue;
        let statement = declaration.parent;
        while (statement && !ts.isImportDeclaration(statement)) statement = statement.parent;
        if (!statement || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
        const module = statement.moduleSpecifier.text.replace(/^node:/, '');
        const member = [imported, ...name.getText().split('.').slice(1)].filter(Boolean).join('.');
        type = nodePlatform.modules[module]?.[member];
      }
    }
    return typeof type === 'string' ? `builtin:${type}` : undefined;
  }
  const opened = new Set([...doors].map(owner)), seen = new Map();
  function emit(file, fn, signature, className) {
    const declaration = signature.getDeclaration();
    if (!declaration) return;
    // A function exported again by another file of its piece is one pin.
    const piece = owner(file);
    if (!seen.has(piece)) seen.set(piece, new Set());
    if (seen.get(piece).has(declaration)) return;
    seen.get(piece).add(declaration);
    // JavaScript states a type only in JSDoc; nothing is guessed for the rest.
    const stated = typed(declaration.getSourceFile().fileName);
    const unresolved = new Set();
    const uncertain = name => unresolved.add(name);
    function named(symbol) {
      symbol = unalias(symbol);
      const declaration = symbol?.declarations?.find(d => owner(d.getSourceFile().fileName));
      if (!declaration) {
        if (symbol?.declarations?.some(d => platformFile(d.getSourceFile().fileName))) {
          return `builtin:${checker.getFullyQualifiedName(symbol).replace(/^(?:"[^"]+"\.|global\.)/, '')}`;
        }
        return;
      }
      const source = declaration.getSourceFile().fileName;
      const type = `${owner(source)}::${symbol.name}`;
      definitions.set(type, source);
      return type;
    }
    function syntax(node, seen = new Set()) {
      if (!node) return [];
      if (ts.isTypeReferenceNode(node) || ts.isExpressionWithTypeArguments(node)) {
        const name = node.typeName ?? node.expression;
        const symbol = unalias(checker.getSymbolAtLocation(name));
        const args = (node.typeArguments ?? []).flatMap(n => syntax(n, seen));
        if (symbol?.flags & ts.SymbolFlags.TypeParameter) return [...inferred(checker.getTypeAtLocation(name), seen), ...args];
        const type = named(symbol) ?? nodeBuiltin(name);
        if (!type) uncertain(name.getText());
        return [...(type ? [type] : []), ...args];
      }
      if (ts.isImportTypeNode(node)) {
        const literal = node.argument.literal;
        const name = node.qualifier?.getText();
        const type = checker.getTypeAtLocation(node);
        const local = named(type.aliasSymbol ?? type.getSymbol());
        const builtin = literal && ts.isStringLiteral(literal) && nodePlatform.modules[literal.text.replace(/^node:/, '')]?.[name];
        if (local || typeof builtin === 'string') return [local ?? `builtin:${builtin}`, ...(node.typeArguments ?? []).flatMap(n => syntax(n, seen))];
        return inferred(type, seen);
      }
      if (ts.isTypeQueryNode(node)) return inferred(checker.getTypeAtLocation(node), seen);
      const found = [];
      ts.forEachChild(node, child => { found.push(...syntax(child, seen)); });
      return found;
    }
    function inferred(type, seen = new Set()) {
      if (!type || seen.has(type)) return [];
      seen = new Set([...seen, type]);
      if (type.flags & ts.TypeFlags.TypeParameter) {
        const declared = type.getSymbol()?.declarations?.find(ts.isTypeParameterDeclaration)?.constraint;
        if (declared) return syntax(declared, seen);
        const constraint = checker.getBaseConstraintOfType(type);
        if (constraint) return inferred(constraint, seen);
        return ['generic'];
      }
      if (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) { uncertain(checker.typeToString(type)); return []; }
      if (type.isUnionOrIntersection()) return type.types.flatMap(t => inferred(t, seen));
      const args = [...(type.aliasTypeArguments ?? []), ...(type.objectFlags & ts.ObjectFlags.Reference ? checker.getTypeArguments(type) : [])];
      const symbol = type.aliasSymbol ?? type.getSymbol();
      const name = symbol && !['__type', '__object', '__function'].includes(symbol.name) ? named(symbol) : undefined;
      if (name) return [name, ...args.flatMap(t => inferred(t, seen))];
      if (type.flags & ts.TypeFlags.Object) {
        return [...args.flatMap(t => inferred(t, seen)),
          ...checker.getPropertiesOfType(type).flatMap(p => inferred(checker.getTypeOfSymbolAtLocation(p, p.valueDeclaration ?? declaration), seen)),
          ...type.getCallSignatures().flatMap(s => [...s.parameters.flatMap(p => inferred(checker.getTypeOfSymbolAtLocation(p, p.valueDeclaration ?? declaration), seen)), ...inferred(s.getReturnType(), seen)])];
      }
      return [];
    }
    const takes = signature.parameters.flatMap(parameter => {
      if (parameter.name === 'this') return [];
      const node = parameter.valueDeclaration;
      if (!stated) return syntax(node && ts.getJSDocType(node));
      return node?.type ? syntax(node.type) : inferred(checker.getTypeOfSymbolAtLocation(parameter, node ?? declaration));
    });
    const gives = !stated ? syntax(ts.getJSDocReturnType(declaration)) : declaration.type ? syntax(declaration.type) : inferred(signature.getReturnType());
    const inputs = (declaration.parameters ?? []).filter(node => node.name.getText() !== 'this').map(node => node.getText()).join(', ');
    const output = declaration.type?.getText() ?? (stated ? checker.typeToString(signature.getReturnType()) : ts.getJSDocReturnType(declaration)?.getText());
    const says = saysOf(declaration);
    if (!pins.has(file)) pins.set(file, []);
    pins.get(file).push({ fn, signature: oneLine(`(${inputs})${output ? ` → ${output}` : ''}`), ...(says ? { says } : {}), ...(opened.has(piece) && !doors.has(file) ? { inner: true } : {}), takes: [...new Set(takes)], gives: [...new Set(gives)], ...(className ? { owner: className } : {}), ...(unresolved.size ? { unresolved: [...unresolved] } : {}) });
  }
  for (const file of files.sort((a, b) => doors.has(b) - doors.has(a))) {
    const source = program.getSourceFile(file);
    const module = checker.getSymbolAtLocation(source);
    if (!module) continue;
    for (const exported of checker.getExportsOfModule(module)) {
      const symbol = unalias(exported);
      if (!symbol) continue;
      const declaration = symbol.valueDeclaration ?? symbol.declarations?.[0];
      if (!declaration) continue;
      if (symbol.flags & ts.SymbolFlags.Class) {
        for (const member of declaration.members ?? []) {
          if (!ts.isMethodDeclaration(member) || ts.isPrivateIdentifier(member.name) || member.modifiers?.some(m => [ts.SyntaxKind.PrivateKeyword, ts.SyntaxKind.ProtectedKeyword].includes(m.kind))) continue;
          const signature = checker.getSignatureFromDeclaration(member);
          if (signature) emit(file, `${exported.name}::${member.name.getText()}`, signature, exported.name);
        }
      } else if (!(symbol.flags & (ts.SymbolFlags.TypeAlias | ts.SymbolFlags.Interface))) {
        const type = checker.getTypeOfSymbolAtLocation(symbol, declaration);
        for (const signature of type.getCallSignatures()) emit(file, exported.name, signature);
      }
    }
  }
  for (const [file, values] of pins) pins.set(file, [...new Map(values.map(pin => [JSON.stringify(pin), pin])).values()]);
  return { pins, definitions, shapes: nodeShapes(program, checker, files, owner) };
}
