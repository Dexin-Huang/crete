import { isBuiltin } from 'node:module';
import { matches } from '../globs.mjs';
import { basename, dirname, extname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import { nodePins } from './node-pins.mjs';
import { strings } from './node-shapes.mjs';
import { holdsSql } from './sql.mjs';
import { nodeInside } from './node-inside.mjs';

const CODE = ['.js', '.mjs', '.cjs', '.ts', '.mts', '.cts', '.jsx', '.tsx'];
const SOURCE = CODE.map(ext => `**/*${ext}`);
const JSON_FILES = ['**/*.json'];
const DEPENDENCIES = ['dependencies', 'optionalDependencies', 'peerDependencies', 'bundleDependencies', 'bundledDependencies', 'devDependencies'];
const NODE_GLOBALS = new Map([['require', 'require'], ['module', 'commonjs-module'], ['process', 'process'], ['globalThis', 'globalThis'], ['global', 'globalThis']]);
const LAUNCHES = new Set(['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']);
const wrapper = node => node && (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isTypeAssertionExpression(node) || ts.isNonNullExpression(node) || ts.isSatisfiesExpression(node));
const unwrap = node => wrapper(node) ? unwrap(node.expression) : node;
const literal = node => node && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node));

const FLAGS = {
  node: {
    switches: ['--expose-gc', '--expose-internals', '--enable-source-maps', '--no-warnings', '--trace-warnings', '--trace-uncaught', '--no-deprecation', '--experimental-strip-types', '--version', '-v', '--help', '-h', '--check'],
    values: ['--input-type', '--test-reporter', '--conditions', '--test-name-pattern', '--test-skip-pattern', '--test-concurrency', '--test-timeout', '--test-reporter-destination'],
    inline: ['-e', '--eval', '-p', '--print'],
    preloads: ['--loader', '--import', '--require', '-r'],
  },
  bun: { switches: ['--quiet', '--silent', '--smol'], values: [], inline: [] },
  deno: { switches: ['--quiet', '-q', '--no-check'], values: [], inline: [] },
  python: { switches: [], values: ['-W', '-X', '--check-hash-based-pycs'], inline: ['-c'] },
  shell: { switches: ['--noprofile', '--norc'], values: ['-o', '-O'], inline: ['-c'] },
};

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

export function createNodeReader({ root, folders = new Map(), pieces = {}, owner = () => undefined, nestedModules = [], launchFiles = [] }) {
  let texts = new Map(), trees = new Map(), values = new Map(), bindings = new Map(), origins = new Map(), activeOrigins = new Set();
  let entries = new Set(), signatures = { pins: new Map(), definitions: new Map() };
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
      const names = new Map(), scopes = new Map(), writes = [];
      function declare(name, binding, declaration) {
        names.set(name, names.has(name) ? { ambiguous: true } : binding);
        if (!declaration || !NODE_GLOBALS.has(name)) return;
        const scope = bindingScope(declaration);
        const key = `${scope.kind}:${scope.pos}:${scope.end}`;
        if (!scopes.has(key)) scopes.set(key, new Map());
        const bindings = scopes.get(key);
        bindings.set(name, bindings.has(name) ? { ambiguous: true } : binding);
      }
      function assigned(node) {
        if (ts.isIdentifier(node)) {
          declare(node.text, {});
          if (NODE_GLOBALS.has(node.text)) writes.push(node);
        }
        else if (ts.isArrayLiteralExpression(node) || ts.isArrayBindingPattern(node)) for (const element of node.elements) assigned(element);
        else if (ts.isObjectLiteralExpression(node) || ts.isObjectBindingPattern(node)) for (const property of node.properties ?? node.elements) assigned(property);
        else if (ts.isPropertyAssignment(node)) assigned(node.initializer);
        else if (ts.isShorthandPropertyAssignment(node)) assigned(node.name);
        else if (ts.isSpreadElement(node) || ts.isSpreadAssignment(node)) assigned(node.expression);
        else if (ts.isBindingElement(node)) assigned(node.name);
        else if (ts.isBinaryExpression(node)) assigned(node.left);
        else if (ts.isParenthesizedExpression(node)) assigned(node.expression);
      }
      function visit(node) {
        if (ts.isTypeNode(node) || ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)
          || node.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.DeclareKeyword)) return;
        if (ts.isImportEqualsDeclaration(node) && !node.isTypeOnly && ts.isExternalModuleReference(node.moduleReference) && literal(node.moduleReference.expression)) declare(node.name.text, { module: node.moduleReference.expression.text }, node);
        if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) declare(node.name.text, { node: node.initializer, file }, node);
        if (ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly && literal(node.moduleSpecifier)) {
          const clause = node.importClause?.namedBindings;
          if (clause && ts.isNamedImports(clause)) for (const item of clause.elements) if (!item.isTypeOnly) declare(item.name.text, { imported: item.propertyName?.text ?? item.name.text, module: node.moduleSpecifier.text, file: localTarget(file, node.moduleSpecifier.text) }, node);
        }
        if (ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly && literal(node.moduleSpecifier)) {
          const clause = node.importClause;
          if (clause?.name) declare(clause.name.text, { module: node.moduleSpecifier.text }, node);
          if (clause?.namedBindings && ts.isNamespaceImport(clause.namedBindings)) declare(clause.namedBindings.name.text, { module: node.moduleSpecifier.text }, node);
        }
        if (ts.isVariableDeclaration(node) && ts.isObjectBindingPattern(node.name)) for (const item of node.name.elements) {
          if (ts.isIdentifier(item.name)) declare(item.name.text, { node: node.initializer, file, member: item.propertyName?.text ?? item.name.text }, node);
          else {
            const nested = child => { if (ts.isBindingElement(child) && ts.isIdentifier(child.name)) declare(child.name.text, {}, node); ts.forEachChild(child, nested); };
            nested(item.name);
          }
        }
        if ((ts.isParameter(node) || ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node) || ts.isFunctionExpression(node) || ts.isClassExpression(node) || ts.isEnumDeclaration(node) || ts.isModuleDeclaration(node)) && node.name && ts.isIdentifier(node.name)) declare(node.name.text, {}, node);
        if (ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment) assigned(node.left);
        if ((ts.isForOfStatement(node) || ts.isForInStatement(node)) && !ts.isVariableDeclarationList(node.initializer)) assigned(node.initializer);
        if ((ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) && ts.isIdentifier(node.operand) && [ts.SyntaxKind.PlusPlusToken, ts.SyntaxKind.MinusMinusToken].includes(node.operator)) assigned(node.operand);
        if ((ts.isParameter(node) && (ts.isObjectBindingPattern(node.name) || ts.isArrayBindingPattern(node.name))) || (ts.isVariableDeclaration(node) && ts.isArrayBindingPattern(node.name))) {
          const parameter = child => { if (ts.isBindingElement(child) && ts.isIdentifier(child.name)) declare(child.name.text, {}, node); ts.forEachChild(child, parameter); };
          parameter(node.name);
        }
        ts.forEachChild(node, visit);
      }
      visit(tree(file));
      for (const node of writes) {
        for (let scope = node.parent; scope; scope = scope.parent) {
          const names = scopes.get(`${scope.kind}:${scope.pos}:${scope.end}`);
          if (!names?.has(node.text)) continue;
          names.set(node.text, { ambiguous: true });
          break;
        }
      }
      bindings.set(file, { names, scopes });
    }
    return bindings.get(file).names;
  }
  function bindingScope(node) {
    if (ts.isParameter(node)) return node.parent;
    if (ts.isFunctionExpression(node) || ts.isClassExpression(node)) return node;
    const functionScoped = ts.isVariableDeclaration(node) && ts.isVariableDeclarationList(node.parent)
      && !(node.parent.flags & ts.NodeFlags.BlockScoped);
    for (let scope = node.parent; scope; scope = scope.parent) {
      if (ts.isSourceFile(scope) || ts.isModuleBlock(scope) || ts.isClassStaticBlockDeclaration(scope)
        || ts.isFunctionLike(scope) || (!functionScoped && (ts.isBlock(scope) || ts.isCaseBlock(scope)
          || ts.isCatchClause(scope) || ts.isForStatement(scope) || ts.isForInStatement(scope) || ts.isForOfStatement(scope)))) return scope;
    }
  }
  function definition(node, file) {
    const names = definitions(file);
    if (!NODE_GLOBALS.has(node.text)) return names.get(node.text);
    const scopes = bindings.get(file).scopes;
    for (let scope = node; scope; scope = scope.parent) {
      const names = scopes.get(`${scope.kind}:${scope.pos}:${scope.end}`);
      if (names?.has(node.text)) return names.get(node.text);
    }
  }
  function origin(node, file) {
    if (!node) return;
    if (origins.has(node)) return origins.get(node);
    if (activeOrigins.has(node)) return 'ambiguous';
    activeOrigins.add(node);
    const result = resolveOrigin(node, file);
    activeOrigins.delete(node);
    origins.set(node, result);
    return result;
  }
  function resolveOrigin(node, file) {
    if (wrapper(node)) return origin(node.expression, file);
    if (ts.isAwaitExpression(node)) return origin(node.expression, file)?.replace(/^promise:/, '');
    if (ts.isIdentifier(node)) {
      const binding = definition(node, file);
      if (!binding && NODE_GLOBALS.has(node.text)) return NODE_GLOBALS.get(node.text);
      if (binding?.ambiguous) return;
      if (binding?.module) {
        const base = binding.module.replace(/^node:/, '');
        return binding.imported ? memberOrigin(base, binding.imported) : base;
      }
      if (binding?.node && plainLoad(binding.node, file)) {
        const base = origin(binding.node, binding.file);
        return base && (binding.member ? memberOrigin(base, binding.member) : base);
      }
      return;
    }
    if (ts.isMetaProperty(node) && node.keywordToken === ts.SyntaxKind.ImportKeyword && node.name.text === 'meta') return 'import-meta';
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const base = origin(node.expression, file);
      if (!base) return;
      const member = ts.isPropertyAccessExpression(node) ? node.name.text : value(node.argumentExpression, file);
      return memberOrigin(base, member);
    }
    if (ts.isCallExpression(node)) {
      const callee = origin(node.expression, file);
      if (callee === 'module.createRequire') {
        const base = value(node.arguments[0], file);
        return base === join(root, file) || base === pathToFileURL(join(root, file)).href ? 'require' : 'ambiguous';
      }
      if (['require', 'process.getBuiltinModule'].includes(callee) || node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        const specifier = value(node.arguments[0], file);
        return typeof specifier === 'string' ? (node.expression.kind === ts.SyntaxKind.ImportKeyword ? 'promise:' : '') + specifier.replace(/^node:/, '') : undefined;
      }
    }
  }
  function sensitive(base) {
    return /^(?:promise:(?:child_process|module|process)(?:\.|$)|child_process(?:\.|$)|module(?:\.|$)|commonjs-module(?:\.|$)|import-meta$|process$|process\.getBuiltinModule(?:\.|$)|require(?:\.|$)|ambiguous(?:\.|$))/.test(base ?? '');
  }
  function memberOrigin(base, member) {
    if (typeof member !== 'string') return base === 'globalThis' || sensitive(base) ? 'require.unknown' : undefined;
    if (base === 'globalThis' && member === 'process') return 'process';
    if (base === 'import-meta' && member === 'resolve') return 'require.resolve';
    if (base === 'commonjs-module' && member === 'require') return 'require';
    if (base === 'process' && member === 'mainModule') return 'commonjs-module';
    return base + (member === 'default' ? '' : '.' + member);
  }
  function plainLoad(node, file) {
    node = unwrap(node);
    if (node && ts.isAwaitExpression(node)) return plainLoad(node.expression, file);
    if (node && (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node))) return plainLoad(node.expression, file);
    return node && ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword
      || ['require', 'process.getBuiltinModule'].includes(origin(node.expression, file)));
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
    if (wrapper(node)) return val(node.expression);
    if (ts.isArrayLiteralExpression(node)) return node.elements.map(val);
    if (node.kind === ts.SyntaxKind.TrueKeyword) return true;
    if (node.kind === ts.SyntaxKind.FalseKeyword) return false;
    if (node.getText() === 'process.execPath') return 'node';
    if (literal(node)) return node.text.replaceAll('${REPO}', root);
    if (node.getText() === 'import.meta.url') return pathToFileURL(join(root, file)).href;
    if (node.getText() === 'import.meta.dirname' || node.getText() === '__dirname') return join(root, dirname(file));
    if (node.getText() === 'import.meta.filename' || node.getText() === '__filename') return join(root, file);
    if (ts.isPropertyAccessExpression(node) && ['href', 'pathname'].includes(node.name.text)) return val(node.expression);
    if (ts.isIdentifier(node)) {
      let binding = definitions(file).get(node.text);
      if (binding?.imported && texts.has(binding.file)) binding = definitions(binding.file).get(binding.imported);
      if (binding?.node && !binding.member) return value(binding.node, binding.file, seen);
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
    if (ts.isNewExpression(node) && node.expression.getText() === 'URL' && !definitions(file).has('URL')) {
      const args = (node.arguments ?? []).map(val);
      if (args.every(arg => arg !== undefined)) { try { return new URL(...args).href; } catch {} }
    }
    if (ts.isCallExpression(node)) {
      const name = origin(node.expression, file);
      if (!['path.join', 'path.resolve', 'path.dirname', 'url.fileURLToPath', 'url.pathToFileURL'].includes(name) && node.expression.getText() !== 'process.cwd') return;
      const args = node.arguments.map(val);
      if (!args.every(arg => typeof arg === 'string')) return;
      if (['path.dirname', 'url.fileURLToPath', 'url.pathToFileURL'].includes(name) && args.length !== 1) return;
      if (name === 'path.join') return join(...args);
      if (name === 'path.resolve') return resolve(root, ...args);
      if (name === 'path.dirname') return dirname(args[0]);
      if (name === 'url.fileURLToPath') { try { return fileURLToPath(args[0]); } catch {} }
      if (name === 'url.pathToFileURL') return pathToFileURL(args[0]).href;
      if (node.expression.getText() === 'process.cwd') return root;
    }
  }

  return {
    name: 'node',
    files: [...SOURCE, ...JSON_FILES],
    data: JSON_FILES,
    inside() { return nodeInside; },
    // Source modules also supply imported constants used to recover static launches.
    manifests: [...SOURCE, ...JSON_FILES],
    pins(file) { return signatures.pins.get(file) ?? []; },
    typeDefinitions() { return signatures.definitions; },
    shapes() { return signatures.shapes; },
    sql(file, text) { return !file.endsWith('.json') && holdsSql(text) ? strings(file, text).filter(holdsSql) : []; },
    does(file, text) {
      if (!entries.has(file)) return;
      const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, ts.LanguageVariant.Standard, text);
      for (let token = scanner.scan(); token !== ts.SyntaxKind.EndOfFileToken; token = scanner.scan()) {
        if (token !== ts.SyntaxKind.MultiLineCommentTrivia || !scanner.getTokenText().startsWith('/**')) continue;
        const doc = scanner.getTokenText().slice(3, -2);
        return doc.match(/(?:^|\n)\s*\*?\s*@does\s+([^\r\n]+?)\s*(?:\r?\n|$)/)?.[1]?.trim();
      }
    },
    setup(manifests) {
      for (const path of nestedModules) if (pieces[owner(path + '/')]?.node?.noNestedModules) throw new Error(`${path}: nested node_modules forbidden`);
      texts = new Map(manifests.map(({ file, text }) => [file, text]));
      trees = new Map(); values = new Map(); bindings = new Map(); origins = new Map(); activeOrigins = new Set();
      entries = new Set();
      const doors = new Set();
      function targets(value) {
        if (typeof value === 'string') return [value];
        if (!value || typeof value !== 'object') return [];
        return Object.values(value).flatMap(targets);
      }
      for (const [id, folder] of folders) {
        const file = join(folder, 'package.json');
        let manifest;
        try { manifest = JSON.parse(texts.get(file) ?? '{}'); } catch { continue; }
        const exported = manifest.exports;
        const entry = exported && typeof exported === 'object' && !Array.isArray(exported) && Object.keys(exported).some(key => key.startsWith('.')) ? exported['.'] : exported;
        const paths = entry !== undefined ? targets(entry) : manifest.main !== undefined ? targets(manifest.main) : CODE.map(ext => './index' + ext);
        for (const target of paths) {
          const resolved = localTarget(file, target);
          if (texts.has(resolved) && owner(resolved) === id) entries.add(resolved);
        }
        for (const target of [...paths, ...targets(exported)]) {
          const resolved = localTarget(file, target);
          if (texts.has(resolved) && owner(resolved) === id) doors.add(resolved);
        }
      }
      signatures = nodePins(texts, tree, owner, folders, pieces, doors);
    },
    edges(file, text) {
      const found = [];
      const options = pieces[owner(file)]?.node ?? {};
      const imported = (specifier, phase, declaration = false) => {
        if (!declaration && isBuiltin(specifier)) {
          const canonical = 'node:' + specifier.replace(/^node:/, '');
          if (options.builtins && !matches(canonical, options.builtins)) found.push({ kind: 'invalid', to: canonical, detail: 'built-in not allowed by node.builtins' });
          return;
        }
        if (!declaration && specifier.startsWith('node:')) { found.push({ kind: 'invalid', to: specifier, detail: 'not a Node built-in', ...(phase ? { phase } : {}) }); return; }
        if (specifier.startsWith('.')) {
          // A bundler's query (`./kit.glb?url`) says how to load the file, not which.
          const to = localTarget(file, specifier.replace(/\?[^/]*$/, ''));
          const target = owner([...folders.values()].includes(to) ? to + '/' : to);
          if (options.noCrossPieceRelativeImports && target && target !== owner(file)) found.push({ kind: 'relative-import', to: target, detail: to, ...(phase ? { phase } : {}) });
          else found.push({ kind: 'import', to, detail: target ? to : specifier, ...(phase ? { phase } : {}) });
          return;
        }
        const target = Object.entries(pieces).find(([, row]) => row.node?.names?.some(name => specifier === name || specifier.startsWith(name + '/')));
        if (target) {
          const kind = options.exactPackageImports && !target[1].node.names.includes(specifier) ? 'package-subpath' : 'import';
          found.push({ kind, to: kind === 'import' ? folders.get(target[0]) + '/' : target[0], detail: specifier, ...(phase ? { phase } : {}) });
        } else found.push({ kind: 'external', to: specifier, ...(phase ? { phase } : {}) });
      };
      // With no cwd, `./x` and `../x` are read beside the declaring file. A plain `a/x` is read there only when it is
      // there: a process starts from the repository's root, and such a path is written from it.
      const besideFile = target => /^\.\.?\//.test(target) || !target.includes('/') || texts.has(join(dirname(file), target));
      function launchTarget(target, executable = false, cwd = join(root, besideFile(target) ? dirname(file) : '.')) {
        if (executable && !/[\\/]/.test(target)) {
          if (/\s/.test(target)) return false;
          found.push({ kind: 'external-program', to: target });
          return true;
        }
        if (target.startsWith('file:')) {
          try { target = fileURLToPath(target); } catch { return false; }
        }
        if (/\s/.test(target.startsWith(root + '/') ? target.slice(root.length + 1) : target)) return false;
        if (executable && ['/bin', '/usr/bin'].includes(dirname(target))) target = basename(target);
        if (executable && !/[\\/]/.test(target)) { found.push({ kind: 'external-program', to: target }); return true; }
        if (/[\n\r*?{}]/.test(target)) return false;
        if (target.includes('\\')) return false;
        const relativeTarget = !target.startsWith('/');
        if (relativeTarget) {
          if (cwd === null) return false;
          target = resolve(cwd, target);
        }
        const to = relativeTarget || target === root || target.startsWith(root + '/') ? relative(root, target) : target;
        found.push({ kind: 'launch', to: to.replace(/\/$/, '') });
        return true;
      }
      function command(args, expression, cwd, family) {
        const computed = () => found.push({ kind: 'computed', to: expression });
        if (!Array.isArray(args)) { computed(); return; }
        const [executable, ...rest] = args;
        if (typeof executable !== 'string' || !launchTarget(executable, true, cwd)) computed();
        const interpreter = typeof executable === 'string' ? basename(executable) : '';
        family ??= /^(node|nodejs|tsx|ts-node)$/.test(interpreter) ? 'node'
          : /^python[\d.]*$/.test(interpreter) ? 'python'
          : /^(sh|bash|zsh)$/.test(interpreter) ? 'shell'
          : ['bun', 'deno'].includes(interpreter) ? interpreter : undefined;
        if (!family) return;
        const flags = FLAGS[family];
        let subcommand = family === 'bun' || family === 'deno';
        let operands = false, multi = false, uncertain = false, inline = false, scripts = 0;
        for (let i = 0; i < rest.length; i++) {
          const arg = rest[i];
          if (typeof arg !== 'string') { computed(); uncertain = !multi; continue; }
          if (!operands) {
            const [flag] = arg.split('=');
            const attachedInline = (family === 'node' && /^-[ep].+/.test(arg)) || (['python', 'shell'].includes(family) && /^-c.+/.test(arg));
            if (flags.inline.includes(flag) || attachedInline) {
              computed(); inline = true;
              if (!arg.includes('=') && !attachedInline) i++;
              continue;
            }
            if (flags.preloads?.includes(flag) || (family === 'node' && /^-r.+/.test(arg))) {
              const preload = arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : /^-r.+/.test(arg) ? arg.slice(2) : rest[++i];
              if (typeof preload !== 'string') computed();
              else if (/^(?:\.|\/|file:)/.test(preload)) {
                if (!launchTarget(preload, false, cwd)) computed();
              } else imported(preload);
              continue;
            }
            if (flags.values.includes(flag)) {
              if (!arg.includes('=') && typeof rest[++i] !== 'string') computed();
              continue;
            }
            if (family === 'node' && arg === '--test') { multi = true; continue; }
            if (arg === '--') { operands = true; uncertain = false; continue; }
            if (flags.switches.includes(arg)
              || (family === 'node' && /^--inspect(?:-brk)?(?:=.*)?$/.test(arg))
              || (family === 'deno' && /^--allow-(?:read|write|net|env|run|ffi|sys)(?:=.*)?$/.test(arg))
              || (family === 'python' && (/^-[bBdEiIOPqRsSuvVx]+$/.test(arg) || /^-[WX].+/.test(arg)))
              || (family === 'shell' && /^-[aefhkmnprtuvxBCEHPT]+$/.test(arg))) continue;
            if (arg.startsWith('-') || (family === 'shell' && arg.startsWith('+'))) { computed(); uncertain = true; continue; }
          }
          if (uncertain || inline) continue;
          if (subcommand) {
            if (arg !== 'run') { computed(); return; }
            subcommand = false;
            continue;
          }
          scripts++;
          if (!launchTarget(arg, false, cwd)) computed();
          if (!multi) return;
          operands = true;
        }
        if (subcommand || (multi && !scripts)) computed();
      }
      function shell(commandText, expression, cwd) {
        if (typeof commandText !== 'string' || /[\n\r;&|<>$`()*?~\\]/.test(commandText)) {
          found.push({ kind: 'computed', to: expression }); return;
        }
        const tokens = commandText.match(/(?:[^\s'"\\]+|'[^']*'|"[^"]*")+/g);
        if (!tokens || tokens.join(' ').replace(/\s/g, '') !== commandText.replace(/\s/g, '') || /^[A-Za-z_][A-Za-z_0-9]*=/.test(tokens[0])) {
          found.push({ kind: 'computed', to: expression }); return;
        }
        command(tokens.map(token => token.replace(/(['"])(.*?)\1/g, '$2')), expression, cwd);
      }
      if (extname(file) === '.json') {
        if (file === 'package-lock.json' || file.endsWith('/package-lock.json')) return [];
        let json;
        try { json = JSON.parse(text); } catch {
          return [{ kind: 'invalid', to: 'unparseable JSON' }];
        }
        function commands(node) {
          if (!node || typeof node !== 'object') return;
          for (const [key, item] of Object.entries(node)) {
            if (['command', 'driver'].includes(key)) {
              if (typeof item === 'string') shell(item.replaceAll('${REPO}', root), JSON.stringify(item));
              else if (Array.isArray(item)) command(item.map(arg => typeof arg === 'string' ? arg.replaceAll('${REPO}', root) : arg), JSON.stringify(item));
              else found.push({ kind: 'computed', to: JSON.stringify(item) });
            }
            commands(item);
          }
        }
        if (file === 'package.json' || file.endsWith('/package.json')) {
          for (const field of DEPENDENCIES) for (const name of Array.isArray(json[field]) ? json[field] : Object.keys(json[field] ?? {})) imported(name, field === 'devDependencies' ? 'test' : 'runtime', true);
          const contract = options.manifest;
          if (contract && matches(file, contract.paths)) for (const [field, expected] of Object.entries(contract.fields)) {
            const actual = json[field];
            const keys = actual === undefined ? [] : actual !== null && typeof actual === 'object' && !Array.isArray(actual) ? Object.keys(actual) : undefined;
            const valid = expected === 'absent' ? actual === undefined
              : expected === 'empty' ? keys?.length === 0
              : keys !== undefined && JSON.stringify(keys.sort()) === JSON.stringify([...expected].sort());
            if (!valid) found.push({ kind: 'invalid', to: `manifest ${field} must be ${JSON.stringify(expected)}` });
          }
        }
        if (matches(file, launchFiles)) commands(json);
        return found;
      }
      if (texts.get(file) !== text) { texts.set(file, text); trees.delete(file); }
      const source = tree(file);
      if (source.parseDiagnostics.length) throw new Error('cannot parse: ' + source.parseDiagnostics.map(d => ts.flattenDiagnosticMessageText(d.messageText, ' ')).join('; '));
      for (const rule of options.forbiddenText ?? []) if (matches(file, rule.paths) && new RegExp(rule.pattern).test(text)) found.push({ kind: 'invalid', to: `forbidden source text ${rule.pattern}` });
      if (options.lexicalLoads) for (const load of lexicalLoads(text)) {
        if (load.computed) found.push({ kind: 'computed', to: load.computed });
        else imported(load.specifier);
      }
      function visit(node) {
        if (ts.isExportDeclaration(node) && node.moduleSpecifier && /^(?:node:)?(?:child_process|module|process)$/.test(node.moduleSpecifier.text)) found.push({ kind: 'computed', to: node.getText() });
        if (ts.isTypeNode(node) && !ts.isImportTypeNode(node)) {
          const imports = child => {
            if (ts.isImportTypeNode(child)) visit(child);
            else ts.forEachChild(child, imports);
          };
          ts.forEachChild(node, imports);
          return;
        }
        const parent = node.parent;
        const name = (parent?.name === node && !ts.isComputedPropertyName(node) && !ts.isObjectBindingPattern(node) && !ts.isArrayBindingPattern(node)
          && !ts.isShorthandPropertyAssignment(parent) && !(ts.isExportSpecifier(parent) && !parent.propertyName))
          || (parent && ts.isBindingElement(parent) && parent.propertyName === node && !ts.isComputedPropertyName(node));
        if (name) return;
        const extended = parent && ((wrapper(parent) || ts.isAwaitExpression(parent)
          || ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)) && parent.expression === node);
        const callee = parent && ts.isCallExpression(parent) && parent.expression === node;
        const binding = parent && ts.isVariableDeclaration(parent) && parent.initializer === node
          && (ts.isIdentifier(parent.name) || (ts.isObjectBindingPattern(parent.name)
            && parent.name.elements.every(item => !item.dotDotDotToken && ts.isIdentifier(item.name) && (!item.propertyName || !ts.isComputedPropertyName(item.propertyName)))))
          && !parent.parent.parent.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword)
          && plainLoad(node, file) && origin(node, file) !== 'require.unknown'
          && (ts.isIdentifier(parent.name) ? !definitions(file).get(parent.name.text)?.ambiguous : parent.name.elements.every(item => !definitions(file).get(item.name.text)?.ambiguous));
        const discardedCall = ts.isCallExpression(unwrap(node)) && parent && ts.isExpressionStatement(parent);
        if (!extended && !callee && !binding && (!discardedCall || origin(node, file) === 'ambiguous') && sensitive(origin(node, file)) && !(origin(node, file) === 'commonjs-module.exports' && ts.isBinaryExpression(parent) && parent.left === node && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken)) found.push({ kind: 'computed', to: node.getText() });
        if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && literal(node.argument.literal)) {
          imported(node.argument.literal.text);
          ts.forEachChild(node, visit);
          return;
        }
        if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) {
          if (ts.isImportDeclaration(node) && sensitive(node.moduleSpecifier.text.replace(/^node:/, ''))) {
            const clause = node.importClause;
            const names = [clause?.name, ...(clause?.namedBindings && ts.isNamedImports(clause.namedBindings) ? clause.namedBindings.elements.map(item => item.name) : [clause?.namedBindings?.name])];
            if (names.some(name => name && definitions(file).get(name.text)?.ambiguous)) found.push({ kind: 'computed', to: node.getText() });
          }
          imported(node.moduleSpecifier.text);
          return;
        }
        if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
          if (sensitive(node.moduleReference.expression.text.replace(/^node:/, '')) && (node.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword) || definitions(file).get(node.name.text)?.ambiguous)) found.push({ kind: 'computed', to: node.getText() });
          imported(node.moduleReference.expression.text);
          return;
        }
        if (ts.isCallExpression(node) && origin(node.expression, file)?.startsWith('ambiguous')) {
          found.push({ kind: 'computed', to: node.getText() });
          ts.forEachChild(node, visit);
          return;
        }
        if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || ['require', 'require.resolve', 'process.getBuiltinModule'].includes(origin(node.expression, file)))) {
          const arg = node.arguments[0];
          const resolved = value(arg, file);
          if (typeof resolved !== 'string' || (origin(node.expression, file) === 'require.resolve' && node.arguments.length > 1)) found.push({ kind: 'computed', to: node.getText() });
          else if (origin(node.expression, file) === 'process.getBuiltinModule' && !isBuiltin(resolved)) found.push({ kind: 'invalid', to: resolved, detail: 'not a Node built-in' });
          else if (resolved.startsWith('file:')) {
            try { imported('./' + relative(join(root, dirname(file)), fileURLToPath(resolved))); }
            catch { found.push({ kind: 'computed', to: node.getText() }); }
          }
          else if (resolved.startsWith(root + '/')) imported('./' + relative(join(root, dirname(file)), resolved));
          else imported(resolved);
          ts.forEachChild(node, visit);
          return;
        }
        if (ts.isCallExpression(node)) {
          const operation = origin(node.expression, file)?.match(/^child_process\.(.+)$/)?.[1];
          if ((operation && !LAUNCHES.has(operation)) || (sensitive(origin(node.expression, file)) && !operation && !['module.createRequire', 'module.isBuiltin'].includes(origin(node.expression, file)) && value(node, file) === undefined)) found.push({ kind: 'computed', to: node.getText() });
          if (LAUNCHES.has(operation)) {
            const args = node.arguments.map(arg => value(arg, file));
            const shellOperation = operation === 'exec' || operation === 'execSync';
            const options = unwrap(shellOperation ? node.arguments[1] : node.arguments[2] ?? (Array.isArray(args[1]) ? undefined : node.arguments[1]));
            let cwd, useShell = shellOperation, execPath = 'node', execArgv = [];
            const computed = () => found.push({ kind: 'computed', to: node.getText() });
            if (options && !ts.isArrowFunction(options) && !ts.isFunctionExpression(options)) {
              if (!ts.isObjectLiteralExpression(options)) {
                computed();
                cwd = null; useShell = undefined; execPath = undefined; execArgv = undefined;
              } else {
                for (const property of options.properties) {
                  if (ts.isSpreadAssignment(property) || ts.isComputedPropertyName(property.name)) {
                    computed();
                    if (typeof useShell === 'string' && !launchTarget(useShell, true, cwd)) computed();
                    cwd = null; useShell = undefined; execPath = undefined; execArgv = undefined;
                  } else {
                    const resolved = value(property.initializer ?? property.name, file);
                    if (property.name?.text === 'cwd') {
                      try {
                        cwd = typeof resolved === 'string' ? resolved.startsWith('file:') ? fileURLToPath(resolved) : resolve(root, resolved) : null;
                      } catch { cwd = null; }
                    }
                    if (property.name?.text === 'shell') useShell = resolved;
                    if (property.name?.text === 'execPath') execPath = resolved;
                    if (property.name?.text === 'execArgv') execArgv = resolved;
                  }
                }
              }
            }
            if (useShell === undefined) computed();
            if (typeof useShell === 'string' && !launchTarget(useShell, true, cwd)) computed();
            if (operation === 'fork') {
              if (!Array.isArray(execArgv)) { computed(); execArgv = []; }
              command([execPath, ...execArgv], node.getText(), cwd, 'node');
              if (typeof args[0] !== 'string' || !launchTarget(args[0], false, cwd)) computed();
            } else if (shellOperation) shell(args[0], node.getText(), cwd);
            else {
              const argv = Array.isArray(args[1]) ? args[1] : args[1] === undefined && node.arguments.length < 2 || options === unwrap(node.arguments[1]) ? [] : [undefined];
              if (useShell !== false) {
                if ([args[0], ...argv].every(arg => typeof arg === 'string')) shell([args[0], ...argv].join(' '), node.getText(), cwd);
                else { computed(); command([args[0], ...argv], node.getText(), cwd); }
              } else command([args[0], ...argv], node.getText(), cwd);
            }
          }
        }
        for (const doc of node.jsDoc ?? []) visit(doc);
        ts.forEachChild(node, visit);
      }
      visit(source);
      return found;
    },
  };
}
