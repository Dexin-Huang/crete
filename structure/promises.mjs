import ts from 'typescript';

// A promise is a rule a part keeps, stated once, as the title of the test that proves it: `test('promise: stock leaves out
// items it has none of', ...)`, or in Rust a `// promise: ...` line above the test. Text in a comment or a string, and a
// test that does nothing, promise nothing. `test` is the test's own text, to tell whether it changed.
const TITLE = /^promise:\s*(\S.*?)\s*$/;
const RUST = /^([ \t]*)\/\/\/?[ \t]*promise:[ \t]*(\S.*?)[ \t]*\n(?:[ \t]*(?:\/\/.*|#\[.*\])[ \t]*\n)*?[ \t]*#\[\s*(?:test|tokio::test|rstest)\b[\s\S]*?^\1\}/gm;

export function promisesIn(file, text) {
  if (!text.includes('promise:')) return [];
  const found = [];
  if (file.endsWith('.rs')) {
    const code = text.replace(/\/\*[\s\S]*?\*\//g, part => part.replace(/[^\n]/g, ' '));
    for (const match of code.matchAll(RUST)) found.push({ promise: match[2], line: code.slice(0, match.index).split('\n').length, test: match[0] });
  } else if (/\.[cm]?[jt]sx?$/.test(file)) {
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    (function visit(node) {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && ['test', 'it'].includes(node.expression.text) && ts.isStringLiteralLike(node.arguments[0] ?? node)) {
        const promise = node.arguments[0].text.match(TITLE)?.[1], body = node.arguments.at(-1).body;
        if (promise && body && (!ts.isBlock(body) || body.statements.length)) found.push({ promise, line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1, test: node.getText() });
      }
      ts.forEachChild(node, visit);
    })(source);
  }
  return found;
}
