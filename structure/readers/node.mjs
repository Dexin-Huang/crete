import { dirname, extname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

const CODE = ['.js', '.mjs', '.cjs', '.ts', '.mts', '.cts', '.jsx', '.tsx'];
const SOURCE = CODE.map(ext => `**/*${ext}`);
const JSON_FILES = ['**/*.json'];
export const DEPENDENCIES = ['dependencies', 'optionalDependencies', 'peerDependencies', 'bundleDependencies', 'bundledDependencies', 'devDependencies'];
const LAUNCH = new Set([...CODE, '.rs', '.py', '.sh', '.c', '.h']);
const literal = node => node && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node));

function lexicalLoads(source) {
  const found = [];
  const quoted = /(["'`])([^"'`]*)\1/.source;
  const forms = [
    new RegExp(`\\bimport\\s*(?:[\\w*{}\\s,$]+?\\s*\\bfrom\\s*)?${quoted}`, 'g'),
    new RegExp(`\\bexport\\s*(?:\\*(?:\\s*as\\s+[\\w$]+)?|\\{[^}]*\\})\\s*from\\s*${quoted}`, 'g'),
  ];
  for (const form of forms) for (const match of source.matchAll(form)) found.push({ specifier: match[2] });
  for (const match of source.matchAll(/\b(import|require)\s*\(\s*([^)]*)\)/g)) {
    const argument = match[2].trim().match(new RegExp(`^${quoted}$`));
    found.push(argument ? { specifier: argument[2] } : { computed: match[0] });
  }
  return found;
}

export function createNodeReader({ root, lexical = () => false, folders = new Map(), importSpellings = new Map() }) {
  let texts = new Map(), trees = new Map(), values = new Map(), bindings = new Map();
  function tree(file) {
    if (!trees.has(file)) trees.set(file, ts.createSourceFile(file, texts.get(file), ts.ScriptTarget.Latest, true));
    return trees.get(file);
  }
  function localTarget(file, specifier) {
    const target = relative(root, resolve(root, dirname(file), specifier));
    return [target, ...CODE.map(ext => target + ext), ...CODE.map(ext => join(target, 'index' + ext))].find(path => texts.has(path)) ?? target;
  }
  function definitions(file) {
    if (!bindings.has(file)) {
      const names = new Map();
      function visit(node) {
        if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) names.set(node.name.text, { node: node.initializer, file });
        if (ts.isImportDeclaration(node) && literal(node.moduleSpecifier) && node.moduleSpecifier.text.startsWith('.')) {
          const clause = node.importClause?.namedBindings;
          if (clause && ts.isNamedImports(clause)) for (const item of clause.elements) names.set(item.name.text, { imported: item.propertyName?.text ?? item.name.text, file: localTarget(file, node.moduleSpecifier.text) });
        }
        ts.forEachChild(node, visit);
      }
      visit(tree(file));
      bindings.set(file, names);
    }
    return bindings.get(file);
  }
  function value(node, file, seen = new Set()) {
    if (!node) return;
    const key = `${file}:${node.kind}:${node.pos}:${node.end}`;
    if (seen.has(key)) return;
    if (values.has(key)) return values.get(key);
    seen = new Set([...seen, key]);
    const result = evaluate(node, file, seen);
    values.set(key, result);
    return result;
  }
  function evaluate(node, file, seen) {
    const val = child => value(child, file, seen);
    if (literal(node)) return node.text.replaceAll('${REPO}', root);
    if (node.getText() === 'import.meta.url') return pathToFileURL(join(root, file)).href;
    if (node.getText() === 'import.meta.dirname' || node.getText() === '__dirname') return join(root, dirname(file));
    if (node.getText() === 'import.meta.filename' || node.getText() === '__filename') return join(root, file);
    if (ts.isPropertyAccessExpression(node) && ['href', 'pathname'].includes(node.name.text)) return val(node.expression);
    if (ts.isIdentifier(node)) {
      let binding = definitions(file).get(node.text);
      if (binding?.imported && texts.has(binding.file)) binding = definitions(binding.file).get(binding.imported);
      if (binding?.node) return value(binding.node, binding.file, seen);
    }
    if (ts.isTemplateExpression(node)) {
      let result = node.head.text;
      for (const span of node.templateSpans) {
        const part = val(span.expression);
        if (part === undefined) return;
        result += part + span.literal.text;
      }
      return result;
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const left = val(node.left), right = val(node.right);
      if (left !== undefined && right !== undefined) return left + right;
    }
    if (ts.isNewExpression(node) && node.expression.getText() === 'URL') {
      const args = (node.arguments ?? []).map(val);
      if (args.every(arg => arg !== undefined)) { try { return new URL(...args).href; } catch {} }
    }
    if (ts.isCallExpression(node)) {
      const name = node.expression.getText().split('.').at(-1);
      const args = node.arguments.map(val);
      if (args.some(arg => arg === undefined)) return;
      if (name === 'join') return join(...args);
      if (name === 'resolve') return resolve(root, ...args);
      if (name === 'dirname') return dirname(args[0]);
      if (name === 'fileURLToPath') { try { return fileURLToPath(args[0]); } catch {} }
      if (name === 'pathToFileURL') return pathToFileURL(args[0]).href;
      if (node.expression.getText() === 'process.cwd') return root;
    }
  }

  return {
    name: 'node',
    files: [...SOURCE, ...JSON_FILES],
    // Source modules also supply imported constants used to recover static launches.
    manifests: [...SOURCE, ...JSON_FILES],
    setup(manifests) {
      importSpellings.clear();
      texts = new Map(manifests.map(({ file, text }) => [file, text]));
      trees = new Map(); values = new Map(); bindings = new Map();
    },
    edges(file, text) {
      const found = [];
      const imported = specifier => {
        const local = specifier.startsWith('.');
        const to = local ? localTarget(file, specifier) : specifier;
        if (local) {
          const key = `${file}\0${to}`;
          if (!importSpellings.has(key)) importSpellings.set(key, new Set());
          importSpellings.get(key).add(specifier);
        }
        found.push({ kind: local ? 'import' : 'external', to });
      };
      function pathEdge(text, command = false) {
        if (typeof text !== 'string' || /[\n\r]/.test(text)) return;
        if (text.startsWith('file:')) { try { text = fileURLToPath(text); } catch { return; } }
        const resolved = text.startsWith(root + '/');
        if (!LAUNCH.has(extname(text)) && !command && !resolved && !text.startsWith('.')) return;
        const to = resolved ? relative(root, text) : text.startsWith('.') ? localTarget(file, text) : text;
        const target = to.replace(/\/$/, '');
        if (LAUNCH.has(extname(text)) || [...folders.values()].includes(target)) found.push({ kind: 'launch', to: target });
      }
      if (extname(file) === '.json') {
        if (file.endsWith('package-lock.json')) return [];
        let json;
        try { json = JSON.parse(text); } catch {
          if (file === 'package.json' || file.endsWith('/package.json')) throw new Error('invalid package manifest JSON');
          return [];
        }
        function commands(node) {
          if (!node || typeof node !== 'object') return;
          for (const [key, item] of Object.entries(node)) {
            if (['command', 'driver'].includes(key) && Array.isArray(item)) for (const arg of item) {
              if (typeof arg === 'string') pathEdge(arg.replaceAll('${REPO}', root), true);
            }
            commands(item);
          }
        }
        if (file === 'package.json' || file.endsWith('/package.json')) {
          for (const field of DEPENDENCIES) for (const name of Array.isArray(json[field]) ? json[field] : Object.keys(json[field] ?? {})) imported(name);
        }
        commands(json);
        return found;
      }
      texts.set(file, text);
      trees.delete(file);
      const source = tree(file);
      if (source.parseDiagnostics.length) throw new Error('cannot parse: ' + source.parseDiagnostics.map(d => ts.flattenDiagnosticMessageText(d.messageText, ' ')).join('; '));
      if (lexical(file)) for (const load of lexicalLoads(text)) {
        if (load.computed) found.push({ kind: 'computed', to: load.computed });
        else imported(load.specifier);
      }
      function visit(node) {
        if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && literal(node.argument.literal)) {
          imported(node.argument.literal.text);
          return;
        }
        if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) {
          imported(node.moduleSpecifier.text);
          return;
        }
        if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
          imported(node.moduleReference.expression.text);
          return;
        }
        if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || /^(?:require|module\.require)$/.test(node.expression.getText()))) {
          const arg = node.arguments[0];
          if (literal(arg)) imported(arg.text);
          else {
            found.push({ kind: 'computed', to: node.getText() });
            const resolved = value(arg, file);
            if (resolved?.startsWith('file:')) imported('./' + relative(join(root, dirname(file)), fileURLToPath(resolved)));
            else if (resolved?.startsWith(root + '/')) imported('./' + relative(join(root, dirname(file)), resolved));
          }
          return;
        }
        if (literal(node) || ts.isTemplateExpression(node) || ts.isBinaryExpression(node) || ts.isCallExpression(node) || ts.isNewExpression(node)) pathEdge(value(node, file));
        for (const doc of node.jsDoc ?? []) visit(doc);
        ts.forEachChild(node, visit);
      }
      visit(source);
      return found;
    },
  };
}
