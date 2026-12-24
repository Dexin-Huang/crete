import ts from 'typescript';
import { literals } from './node-shapes.mjs';

const isFunction = node => node && (ts.isArrowFunction(node) || ts.isFunctionExpression(node));

// What one source file declares at its top level, with the lines each takes, and the text of every string in it.
export function nodeInside(file, text) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true), declares = [];
  const line = at => source.getLineAndCharacterOfPosition(at).line + 1;
  const add = (kind, name, node) => { const from = line(node.getStart()); declares.push({ name, kind, line: from, lines: line(node.end) - from + 1 }); };
  for (const node of source.statements) {
    if (ts.isFunctionDeclaration(node) && node.body) add('function', node.name?.text ?? 'default', node);
    else if (ts.isClassDeclaration(node)) {
      const owner = node.name?.text ?? 'default';
      add('class', owner, node);
      for (const member of node.members) if (member.body || isFunction(member.initializer)) add('method', `${owner}.${member.name?.getText() ?? 'constructor'}`, member);
    } else if (ts.isVariableStatement(node)) for (const item of node.declarationList.declarations) {
      if (!ts.isIdentifier(item.name) || !item.initializer) continue;
      if (isFunction(item.initializer)) add('function', item.name.text, item);
      else if (line(item.end) > line(item.getStart())) add('value', item.name.text, item);
    }
  }
  return { declares, texts: literals(file, text).map(({ text, at }) => ({ text, line: line(at) })) };
}
