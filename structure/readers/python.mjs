import { posix as path } from 'node:path';
import { definedText, kids, parsePython, pythonLiterals } from './python-parse.mjs';
import { firstSentence, oneLine } from './says.mjs';
import { holdsSql } from './sql.mjs';

// The standard library, whose modules are no dependency.
const STANDARD = new Set('abc annotationlib antigravity argparse array ast asyncio atexit base64 bdb binascii bisect builtins bz2 cProfile calendar cmath cmd code codecs codeop collections colorsys compileall compression concurrent configparser contextlib contextvars copy copyreg csv ctypes curses dataclasses datetime dbm decimal difflib dis doctest email encodings ensurepip enum errno faulthandler fcntl filecmp fileinput fnmatch fractions ftplib functools gc genericpath getopt getpass gettext glob graphlib grp gzip hashlib heapq hmac html http idlelib imaplib importlib inspect io ipaddress itertools json keyword linecache locale logging lzma mailbox marshal math mimetypes mmap modulefinder msvcrt multiprocessing netrc nt ntpath nturl2path numbers opcode operator optparse os pathlib pdb pickle pickletools pkgutil platform plistlib poplib posix posixpath pprint profile profiling pstats pty pwd py_compile pyclbr pydoc pydoc_data pyexpat queue quopri random re readline reprlib resource rlcompleter runpy sched secrets select selectors shelve shlex shutil signal site smtplib socket socketserver sqlite3 ssl stat statistics string stringprep struct subprocess symtable sys sysconfig syslog tabnanny tarfile tempfile termios textwrap this threading time timeit tkinter token tokenize tomllib trace traceback tracemalloc tty turtle turtledemo types typing unicodedata unittest urllib uuid venv warnings wave weakref webbrowser winreg winsound wsgiref xml xmlrpc zipapp zipfile zipimport zlib zoneinfo __future__ distutils imp asynchat asyncore smtpd telnetlib cgi crypt pipes'.split(' '));
const STARTS = /(?:^|\.)subprocess\.(run|Popen|call|check_call|check_output|getoutput|getstatusoutput)$|^os\.(system|popen|execv|execve|execvp|execvpe|execl|execle|execlp|execlpe|posix_spawnp?|spawn[lv]p?e?)$|^asyncio\.create_subprocess_(exec|shell)$/;
const SHELL = new Set(['getoutput', 'getstatusoutput', 'system', 'popen', 'shell']);
const PYTHON = /^python[\d.]*$/, RUNS = /^(?:node|tsx|bash|sh|zsh|bun|deno|ruby|perl)$/;
const PROJECT = /(^|\/)(pyproject\.toml|setup\.py|setup\.cfg)$/;
const normal = file => { const out = path.normalize(file); return out === '.' ? '' : out.replace(/\/$/, ''); };

/**
 * Python, read and never run. A module is found as Python would find it, from: the folder of the file, the folder above
 * its package, the folders the file or its part adds to `sys.path`, each project's folder (`pyproject.toml`) and its
 * `src`, and the root. What is decided only while running is reported as computed.
 */
export function createPythonReader({ owner = () => '' } = {}) {
  let tracked, folders, projects, searched, facts;

  // The names of one file: what each import and each name assigned once stands for.
  function factsOf(file, text) {
    if (facts.has(file)) return facts.get(file);
    const tree = parsePython(text), names = new Map(), values = new Map(), imports = [], calls = [], added = [], loops = new Map();
    const say = node => text.slice(node.from, node.to);
    const assign = (name, node) => values.set(name, values.has(name) ? null : node);
    tree.topNode.cursor().iterate(({ name, node }) => {
      if (name === 'ImportStatement') {
        const words = say(node).replace(/\\\r?\n|#[^\n]*|[()]/g, ' ').replace(/\s+/g, ' ').trim();
        const from = /^from (\.*) ?([\w. ]*?) ?import (.+)$/.exec(words.replace(/^from ((?:\. ?)+)/, (_, dots) => `from ${dots.replaceAll(' ', '')} `));
        const items = (from ? from[3] : words.replace(/^import /, '')).split(',').map(item => item.trim().split(' as ').map(word => word.replaceAll(' ', ''))).filter(([item]) => item);
        if (from) {
          const module = from[2].replaceAll(' ', '');
          imports.push({ level: from[1].length, module, names: items.map(([item]) => item) });
          for (const [item, alias = item] of items) names.set(alias, `${module}.${item}`);
        } else for (const [module, alias] of items) {
          imports.push({ level: 0, module, names: [] });
          names.set(alias ?? module.split('.')[0], alias ? module : module.split('.')[0]);
        }
        return false;
      }
      if (name === 'AssignStatement') {
        const parts = kids(node), at = parts.findLastIndex(part => part.name === 'AssignOp');
        if (at === 1 || at === 2 && parts[1].name === 'TypeDef') { if (parts[0].name === 'VariableName') assign(say(parts[0]), parts[at + 1]); }
        else for (const part of parts.slice(0, at)) if (part.name === 'VariableName') assign(say(part));
      } else if (name === 'UpdateStatement' || name === 'NamedExpression') { const [first] = kids(node); if (first?.name === 'VariableName' && !/^(ArrayExpression|TupleExpression)$/.test(values.get(say(first))?.name)) assign(say(first)); }
      else if (name === 'ParamList') { for (const part of kids(node)) if (part.name === 'VariableName') assign(say(part)); }
      else if (name === 'ForStatement') {
        const parts = kids(node), at = parts.findIndex(part => part.name === 'in');
        for (const part of parts.slice(1, at)) if (part.name === 'VariableName') { assign(say(part)); if (at === 2) loops.set(say(part), parts[at + 1]); }
      } else if (name === 'CallExpression') calls.push(node);
    });
    const found = { file, text, names, values, loops, imports, calls, roots: [] };
    facts.set(file, found);
    for (const call of calls) {
      const [callee, list] = kids(call), at = origin(found, callee);
      if (!/^sys\.path\.(insert|append|extend)$/.test(at ?? '')) continue;
      const { plain: args } = argumentsOf(list), last = args.at(-1);
      const each = last && /^(ArrayExpression|TupleExpression)$/.test(last.name) ? items(last) : last?.name === 'VariableName' && loops.has(say(last)) ? items(loops.get(say(last))) : [last];
      for (const item of each) {
        const value = item && valueOf(found, item);
        if (typeof value === 'string' && !value.startsWith('../')) found.roots.push(normal(value)); else added.push(call);
      }
    }
    found.unknownRoots = added;
    return found;
  }

  // `sp.run` after `import subprocess as sp` is subprocess.run.
  function origin(at, node) {
    if (!node) return;
    if (node.name === 'VariableName') { const name = at.text.slice(node.from, node.to); return at.names.get(name) ?? (at.values.has(name) ? undefined : name); }
    if (node.name !== 'MemberExpression') return;
    const [object, , property] = kids(node), base = origin(at, object);
    return base && property?.name === 'PropertyName' ? `${base}.${at.text.slice(property.from, property.to)}` : undefined;
  }
  const items = node => kids(node).filter(({ name }) => !['(', ')', '[', ']', ','].includes(name));
  function argumentsOf(list) {
    const plain = [], named = new Map(), groups = [[]];
    for (const node of list ? kids(list).slice(1, -1) : []) if (node.name === ',') groups.push([]); else groups.at(-1).push(node);
    for (const [first, second, third] of groups) if (second?.name === 'AssignOp') named.set(first, third); else if (first) plain.push(first);
    return { plain, named };
  }

  // The text an expression stands for, when the source alone decides it. A path from `__file__` is one from the root.
  function valueOf(at, node, seen = new Set()) {
    const { text } = at, say = item => text.slice(item.from, item.to), value = item => valueOf(at, item, seen);
    const key = `${node?.from} ${node?.to} ${node?.name}`;
    if (!node || seen.has(key)) return;
    seen = new Set(seen).add(key);
    if (/^(String|ContinuedString|FormatString)$/.test(node.name)) return definedText(node, text);
    if (node.name === 'ParenthesizedExpression') return value(kids(node)[1]);
    if (node.name === 'VariableName') return say(node) === '__file__' ? at.file : at.values.get(say(node)) ? value(at.values.get(say(node))) : undefined;
    if (node.name === 'BinaryExpression') {
      const [left, op, right] = kids(node), a = value(left), b = value(right);
      return a === undefined || b === undefined ? undefined : say(op) === '/' ? path.join(a || '.', b) : say(op) === '+' ? a + b : undefined;
    }
    if (node.name === 'MemberExpression') {
      const [object, part, inner] = kids(node);
      if (part?.name === 'Subscript') {
        const [base, , property] = object.name === 'MemberExpression' ? kids(object) : [], index = kids(part)[1], start = property && say(property) === 'parents' && index?.name === 'Number' ? value(base) : undefined;
        return start === undefined ? undefined : Array.from({ length: Number(say(index)) + 1 }).reduce(folder => path.dirname(folder), start);
      }
      if (origin(at, node) === 'sys.executable') return 'python';
      if (inner && say(inner) === 'parent') { const base = value(object); return base === undefined ? undefined : path.dirname(base); }
      return;
    }
    if (node.name !== 'CallExpression') return;
    const [callee, list] = kids(node), { plain } = argumentsOf(list), called = origin(at, callee);
    if (/^(os\.path\.(abspath|realpath|normpath|expanduser)|os\.fspath|str|pathlib\.Path|pathlib\.PurePath|shutil\.which)$/.test(called ?? '')) return plain.length === 1 ? value(plain[0]) : joined(plain.map(value));
    if (called === 'os.path.dirname') { const base = value(plain[0]); return base === undefined ? undefined : path.dirname(base); }
    if (called === 'os.path.join') return joined(plain.map(value));
    if (callee.name === 'MemberExpression') {
      const [object, , property] = kids(callee), base = property && value(object);
      if (base === undefined) return;
      if (['resolve', 'absolute', 'expanduser', 'as_posix'].includes(say(property))) return base;
      if (say(property) === 'joinpath') return joined([base, ...plain.map(value)]);
      if (say(property) === 'with_name' && plain.length === 1) return joined([path.dirname(base), value(plain[0])]);
    }
  }
  const joined = parts => parts.length && parts.every(part => part !== undefined) ? path.join(...parts) : undefined;

  // Where a dotted name is, under one root: its file, or the folder of a package with no `__init__.py`.
  function under(root, parts) {
    const at = normal(path.join(root || '.', ...parts));
    if (at.startsWith('..')) return;
    for (const file of [`${at}.py`, `${at}/__init__.py`, `${at}.pyi`]) if (tracked.has(file)) return { file, folder: at };
    return folders.has(at) && at ? { folder: at } : undefined;
  }
  function packageRoot(folder) {
    while (folder && tracked.has(`${folder}/__init__.py`)) folder = normal(path.dirname(folder));
    return folder;
  }
  function rootsOf(at) {
    const own = normal(path.dirname(at.file)), inside = tracked.has(path.join(own || '.', '__init__.py'));
    const above = projects.filter(folder => !folder || own === folder || own.startsWith(folder + '/')), others = projects.filter(folder => !above.includes(folder));
    const list = folder => [folder, normal(path.join(folder || '.', 'src'))];
    return { first: [...inside ? [] : [own], packageRoot(own), ...at.roots], rest: [...above.flatMap(list), '', ...searched.get(owner(at.file)) ?? [], ...inside ? [own] : [], ...others.flatMap(list)] };
  }

  // The files an import reads, or the outside package it names.
  function resolve(at, { level, module, names }) {
    const parts = module ? module.split('.') : [];
    if (level) {
      let folder = normal(path.dirname(at.file));
      for (let i = 1; i < level; i++) folder = normal(path.dirname(folder || '.'));
      const base = parts.length ? under(folder, parts) : { folder, ...tracked.has(path.join(folder || '.', '__init__.py')) && { file: path.join(folder || '.', '__init__.py') } };
      return base ? reached(base, names) : [{ kind: 'untracked', to: `${normal(path.join(folder || '.', ...parts))}.py`, detail: 'import' }];
    }
    const { first, rest } = rootsOf(at), standard = STANDARD.has(parts[0]);
    for (const root of standard ? first : [...first, ...rest]) {
      const top = under(root, parts.slice(0, 1));
      // A folder that only shares a name with an outside package holds no module of it.
      if (!top || !top.file && !under(root, parts)?.file && !names.some(name => under(root, [...parts, name])?.file)) continue;
      const base = under(root, parts);
      return base ? reached(base, names) : [{ kind: 'untracked', to: `${normal(path.join(root || '.', ...parts))}.py`, detail: 'import' }];
    }
    return standard ? [] : [{ kind: 'external', to: parts[0] }];
  }
  function reached(base, names) {
    const inner = names.map(name => under(base.folder, [name])?.file).filter(Boolean), files = [...base.file && inner.length < Math.max(1, names.length) ? [base.file] : [], ...inner];
    return files.map(to => ({ kind: 'import', to }));
  }

  function started(at, call, what) {
    const { text } = at, { plain, named } = argumentsOf(kids(call)[1]), computed = [{ kind: 'computed', to: oneLine(text.slice(call.from, call.to)).slice(0, 160) }];
    const option = name => [...named].find(([key]) => text.slice(key.from, key.to) === name)?.[1];
    let command = plain[0] ?? option('args');
    if (command?.name === 'VariableName') command = at.values.get(text.slice(command.from, command.to)) ?? command;
    while (command?.name === 'BinaryExpression' && /^(ArrayExpression|TupleExpression)$/.test(kids(command)[0].name)) [command] = kids(command);
    if (command && (SHELL.has(what) || option('shell') && text.slice(option('shell').from, option('shell').to) === 'True')) {
      const line = valueOf(at, command);
      if (line === undefined || /[`$<(]/.test(line)) return computed;
      return line.split(/&&|\|\||[;|\n]/).map(part => part.trim().split(/\s+/).filter(word => !/^\w+=/.test(word))).filter(words => words[0]).flatMap(words => program(at, words, computed));
    }
    const listed = /^(ArrayExpression|TupleExpression)$/.test(command?.name), words = listed ? items(command) : [command, ...what === 'exec' || /^(exec|spawn)l/.test(what) ? plain.slice(1) : []];
    return program(at, words.map(word => word && valueOf(at, word)), computed);
  }
  function program(at, [name, ...rest], computed) {
    if (!name) return computed;
    const base = path.basename(name), script = PYTHON.test(base) || RUNS.test(base);
    if (!script) {
      if (tracked.has(normal(name))) return [{ kind: 'launch', to: normal(name) }];
      // A path into the repository that no file is at was built there: which program it is, the source does not say.
      return name.includes('/') && !/^[/~]|node_modules\/\.bin\//.test(name) ? computed : [{ kind: 'external-program', to: base }];
    }
    const runs = [{ kind: 'external-program', to: PYTHON.test(base) ? 'python' : base }];
    const first = rest.findIndex(word => word === undefined || !word.startsWith('-') || word === '-m' || word === '-c' || word === '-e');
    const word = rest[first];
    if (first < 0 || word === '-c' || word === '-e') return runs;
    if (word === '-m') { const module = rest[first + 1]; return module ? [...runs, ...resolve(at, { level: 0, module, names: [] }).map(edge => edge.kind === 'import' ? { ...edge, kind: 'launch' } : edge)] : [...runs, ...computed]; }
    const to = word && [normal(word), normal(path.join(path.dirname(at.file), word))].find(file => tracked.has(file));
    return to ? [...runs, { kind: 'launch', to }] : [...runs, ...computed];
  }

  // Functions and classes at the top of a module, and the methods of its classes, with what their docstring says first.
  function declared(text) {
    const out = [], line = at => text.slice(0, at).split('\n').length;
    const visit = (node, owner) => {
      for (const item of kids(node)) {
        const inner = item.name === 'DecoratedStatement' ? kids(item).at(-1) : item;
        if (['IfStatement', 'TryStatement', 'Body'].includes(inner.name) && !owner) { visit(inner, owner); continue; }
        if (!['FunctionDefinition', 'ClassDefinition'].includes(inner.name)) continue;
        const parts = kids(inner), named = parts.find(part => part.name === 'VariableName'), body = parts.find(part => part.name === 'Body');
        if (!named) continue;
        const own = text.slice(named.from, named.to), name = owner ? `${owner}.${own}` : own, first = body && kids(body).find(part => part.name !== ':');
        const doc = first?.name === 'ExpressionStatement' && /^(String|ContinuedString)$/.test(kids(first)[0]?.name) ? definedText(kids(first)[0], text) : undefined;
        const list = parts.find(part => part.name === 'ParamList'), type = parts.find(part => part.name === 'TypeDef');
        out.push({ name, own, kind: inner.name === 'ClassDefinition' ? 'class' : owner ? 'method' : 'function', line: line(item.from), lines: line(text.slice(0, inner.to).trimEnd().length) - line(item.from) + 1, doc, ...list && { signature: oneLine(text.slice(list.from, list.to)) + (type ? ` → ${oneLine(text.slice(type.from, type.to).replace(/^\s*->\s*/, ''))}` : '') } });
        if (inner.name === 'ClassDefinition' && !owner) visit(body, own);
      }
    };
    visit(parsePython(text).topNode, '');
    return out;
  }

  return {
    name: 'python',
    // A project that has not named this reader keeps its Python unread, as before the reader existed.
    optional: true,
    files: ['**/*.py'],
    manifests: ['**/*.py'],
    setup(manifests, paths) {
      tracked = new Set(paths); facts = new Map(); searched = new Map();
      folders = new Set(paths.filter(file => /\.pyi?$/.test(file)).flatMap(file => file.split('/').slice(0, -1).map((_, i, parts) => parts.slice(0, i + 1).join('/'))));
      projects = [...new Set(paths.filter(file => PROJECT.test(file)).map(file => normal(path.dirname(file))))].sort();
      for (const { file, text } of manifests) {
        const { roots } = factsOf(file, text), part = owner(file);
        if (roots.length) searched.set(part, [...new Set([...searched.get(part) ?? [], ...roots])]);
      }
    },
    edges(file, text) {
      const at = factsOf(file, text), found = at.imports.flatMap(item => resolve(at, item));
      const computed = node => ({ kind: 'computed', to: oneLine(text.slice(node.from, node.to)).slice(0, 160) });
      found.push(...at.unknownRoots.map(computed));
      const unread = parsePython(text).unread;
      if (unread !== undefined) found.push({ kind: 'computed', to: `line ${unread}: syntax the reader does not know` });
      for (const call of at.calls) {
        const [callee, list] = kids(call), called = origin(at, callee) ?? '', starts = STARTS.exec(called);
        if (starts) found.push(...started(at, call, starts[1] ?? starts[2] ?? starts[3]));
        else if (/^(importlib\.import_module|__import__|runpy\.run_module)$/.test(called)) {
          const module = valueOf(at, argumentsOf(list).plain[0]);
          found.push(...module && !module.startsWith('.') ? resolve(at, { level: 0, module, names: [] }) : [computed(call)]);
        } else if (called === 'runpy.run_path') {
          const target = valueOf(at, argumentsOf(list).plain[0]);
          found.push(target && tracked.has(normal(target)) ? { kind: 'import', to: normal(target) } : computed(call));
        }
      }
      return found;
    },
    pins(file, text) {
      return declared(text).filter(({ name, kind }) => kind !== 'class' && !name.split('.').some(word => word.startsWith('_') && word !== '__init__'))
        .map(({ name, own, kind, signature, doc }) => { const says = doc && firstSentence(doc.split('\n')); return { fn: name, signature, ...says && { says }, takes: [], gives: [], ...kind === 'method' && { owner: name.slice(0, -own.length - 1) } }; });
    },
    sql(file, text) { return pythonLiterals(text).filter(({ doc }) => !doc).map(item => item.text).filter(holdsSql); },
    inside() { return (file, text) => ({ declares: declared(text).map(({ name, kind, line, lines }) => ({ name, kind, line, lines })), texts: pythonLiterals(text).map(({ text: said, at }) => ({ text: said, line: text.slice(0, at).split('\n').length })) }); },
  };
}
