import ts from 'typescript';
import { oneLine } from './says.mjs';

// The fields of every named type the sources declare: interfaces, type aliases, enums, classes and, in JavaScript,
// JSDoc typedefs. A type that is not a record (a union, a list) has the single field `=`; what a record adds to its
// own fields (`extends`, `&`) is its field `&`. `uses` names the repository's types those fields mention.
// A type is `piece::Name`; when several files of a piece define one Name, each is `piece::file::Name`.
export function nodeShapes(program, checker, files, owner) {
  const shapes = new Map(), named = new Map();
  const keyOf = (file, name) => `${file}\n${name}`;
  const printer = ts.createPrinter({ removeComments: true });
  const print = node => oneLine(printer.printNode(ts.EmitHint.Unspecified, node, node.getSourceFile()));
  const unalias = symbol => symbol?.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
  // `@typedef {import("./x.mjs").Y} Y` only brings Y into the file: Y is the type of x.mjs.
  const brought = node => {
    const type = ts.isJSDocTypedefTag(node) ? node.typeExpression?.type : undefined;
    return type && ts.isImportTypeNode(type) && type.qualifier && !type.typeArguments ? type.qualifier : undefined;
  };
  function idOf(symbol) {
    for (let step = 0; step < 20; step++) {
      symbol = unalias(symbol);
      if (!symbol || symbol.flags & ts.SymbolFlags.TypeParameter) return;
      const declaration = symbol.declarations?.find(d => owner(d.getSourceFile().fileName));
      if (!declaration) return;
      const next = brought(declaration);
      if (!next) return keyOf(declaration.getSourceFile().fileName, symbol.name);
      symbol = checker.getSymbolAtLocation(next);
    }
  }
  function mentioned(node, uses) {
    const name = ts.isTypeReferenceNode(node) ? node.typeName : ts.isExpressionWithTypeArguments(node) ? node.expression : ts.isImportTypeNode(node) ? node.qualifier : undefined;
    const id = name && idOf(checker.getSymbolAtLocation(name));
    if (id) uses.add(id);
    ts.forEachChild(node, child => mentioned(child, uses));
  }
  const hidden = node => ts.isPrivateIdentifier(node.name ?? node) || (node.modifiers ?? []).some(m => [ts.SyntaxKind.PrivateKeyword, ts.SyntaxKind.ProtectedKeyword, ts.SyntaxKind.StaticKeyword].includes(m.kind));
  function members(list, fields) {
    for (const member of list) {
      if (ts.isPropertySignature(member) || ts.isPropertyDeclaration(member) || ts.isGetAccessorDeclaration(member)) {
        if (!hidden(member)) fields[member.name.getText() + (member.questionToken ? '?' : '')] = member.type ? print(member.type) : checker.typeToString(checker.getTypeAtLocation(member));
      } else if (ts.isMethodSignature(member) || ts.isCallSignatureDeclaration(member)) {
        const key = `${member.name?.getText() ?? ''}${member.questionToken ? '?' : ''}()`;
        const call = `(${member.parameters.map(print).join(', ')})${member.type ? ` → ${print(member.type)}` : ''}`;
        fields[key] = fields[key] ? `${fields[key]} & ${call}` : call;
      } else if (ts.isIndexSignatureDeclaration(member)) fields[`[${member.parameters.map(print).join(', ')}]`] = print(member.type);
    }
  }
  function type(node, fields) {
    while (ts.isParenthesizedTypeNode(node)) node = node.type;
    if (ts.isTypeLiteralNode(node)) members(node.members, fields);
    else if (ts.isIntersectionTypeNode(node)) {
      const rest = node.types.filter(part => !ts.isTypeLiteralNode(part));
      for (const part of node.types) if (ts.isTypeLiteralNode(part)) members(part.members, fields);
      if (rest.length) fields['&'] = rest.map(print).join(' & ');
    } else fields['='] = print(node);
  }
  function add(file, name, node, read) {
    const key = keyOf(file, name), piece = `${owner(file)}::${name}`;
    // One interface declared in parts is one type.
    if (!shapes.has(key)) {
      shapes.set(key, { file, fields: {}, uses: new Set() });
      named.set(piece, [...(named.get(piece) ?? []), key]);
    }
    const shape = shapes.get(key);
    read(shape.fields);
    for (const part of [node].flat()) mentioned(part, shape.uses);
  }
  const bases = (node, fields) => {
    const rest = (node.heritageClauses ?? []).filter(clause => clause.token === ts.SyntaxKind.ExtendsKeyword).flatMap(clause => clause.types.map(print));
    if (rest.length) fields['&'] = rest.join(' & ');
  };
  for (const file of files) {
    const source = program.getSourceFile(file);
    if (!source || !owner(file)) continue;
    for (const node of [...source.statements, source.endOfFileToken]) {
      if (ts.isInterfaceDeclaration(node)) add(file, node.name.text, node, fields => { bases(node, fields); members(node.members, fields); });
      else if (ts.isTypeAliasDeclaration(node)) add(file, node.name.text, node.type, fields => type(node.type, fields));
      else if (ts.isEnumDeclaration(node)) add(file, node.name.text, node, fields => { for (const item of node.members) fields[item.name.getText()] = item.initializer ? print(item.initializer) : ''; });
      else if (ts.isClassDeclaration(node) && node.name) {
        const own = node.members.filter(member => ts.isPropertyDeclaration(member) && !hidden(member));
        add(file, node.name.text, own.flatMap(member => member.type ?? []), fields => { bases(node, fields); members(own, fields); });
      }
      if (!ts.isSourceFileJS(source)) continue;
      for (const tag of (node.jsDoc ?? []).flatMap(doc => doc.tags ?? [])) {
        if (!ts.isJSDocTypedefTag(tag) || !tag.name || !tag.typeExpression || brought(tag)) continue;
        const said = tag.typeExpression;
        add(file, tag.name.text, said, fields => {
          if (!ts.isJSDocTypeLiteral(said)) return type(said.type, fields);
          for (const property of said.jsDocPropertyTags ?? []) fields[property.name.getText() + (property.isBracketed ? '?' : '')] = property.typeExpression ? print(property.typeExpression.type) : '';
        });
      }
    }
  }
  const ids = new Map([...named].flatMap(([piece, keys]) => keys.map(key => {
    const { file } = shapes.get(key);
    return [key, keys.length === 1 ? piece : `${owner(file)}::${file}::${key.split('\n')[1]}`];
  })));
  return new Map([...shapes].map(([key, { file, fields, uses }]) => [ids.get(key), { file, fields, uses: [...uses].filter(use => use !== key && ids.has(use)).map(use => ids.get(use)) }]));
}

// The text of every string in a source, with adjacent literals joined and a template's computed parts left as `${…}`.
export const strings = (file, text) => literals(file, text).map(item => item.text);
export function literals(file, text) {
  const out = [];
  function value(node) {
    if (ts.isStringLiteralLike(node)) return node.text;
    if (ts.isTemplateExpression(node)) return node.head.text + node.templateSpans.map(span => '${…}' + span.literal.text).join('');
    if (ts.isParenthesizedExpression(node)) return value(node.expression);
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const left = value(node.left), right = value(node.right);
      if (left !== undefined && right !== undefined) return left + right;
    }
  }
  (function walk(node) {
    const found = value(node);
    if (found !== undefined) out.push({ text: found, at: node.getStart() });
    else ts.forEachChild(node, walk);
  })(ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true));
  return out;
}
