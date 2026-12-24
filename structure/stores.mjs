// Where a project keeps data outside SQL tables: a place, known by its name, that its code puts data in and takes
// data out of. From each call that puts or takes, follow the words of its path to the names written in the code:
// through constants, small functions that return a path and, when the path is a parameter, to whoever calls the helper.
// A name that is both put and taken is a store; a report nobody reads, a scratch file and a file people write are not.
import { posix as path } from 'node:path';

// [call, which argument is the place]; -1: the place is what the method is called on.
const PUT = [[/\b(?:writeFile|appendFile)(?:Sync)?\(/g, 0], [/\bcreateWriteStream\(/g, 0], [/\b(?:rename|copyFile)(?:Sync)?\(/g, 1], [/\bBun\.write\(/g, 0], [/\.setItem\(/g, 0], [/\bindexedDB\.open\(/g, 0],
  [/\bfs::write\(/g, 0], [/\bFile::create(?:_new)?\(/g, 0], [/\.append\(true\)[^;]*?\.open\(/g, 0], [/\.write\(true\)[^;]*?\.open\(/g, 0], [/\bfs::rename\(/g, 1],
  [/\.write_(?:text|bytes)\(/g, -1], [/\btorch\.save\(/g, 1], [/\bnp\.savez?(?:_compressed)?\(/g, 0], [/\.open\(\s*["'][wax]/g, -1], [/(?<![.\w])open\((?=[^()]*(?:\([^()]*\)[^()]*)*,\s*["'][wax])/g, 0], [/\bgzip\.open\((?=[^()]*(?:\([^()]*\)[^()]*)*,\s*["'][wax])/g, 0]];
const TAKE = [[/\b(?:readFile|createReadStream|readdir)(?:Sync)?\(/g, 0], [/\bBun\.file\(/g, 0], [/\.getItem\(/g, 0], [/\bindexedDB\.open\(/g, 0],
  [/\bfs::read(?:_to_string|_dir)?\(/g, 0], [/\bFile::open\(/g, 0], [/\.read_(?:text|bytes)\(/g, -1], [/\btorch\.load\(/g, 0], [/\bnp\.load\(/g, 0], [/\.open\(\s*(?:\)|["']r)/g, -1], [/(?<![.\w])open\((?![^()]*(?:\([^()]*\)[^()]*)*,\s*["'][wax])/g, 0], [/\bgzip\.open\((?![^()]*(?:\([^()]*\)[^()]*)*,\s*["'][wax])/g, 0]];
const CODE = /\.(rs|py|[cm]?[jt]sx?)$/, SCRATCH = /\b(mkdtemp(Sync)?|tmpdir|temp_dir|tempfile|TemporaryDirectory|NamedTemporaryFile)\b/;
// A variable that holds what a file says is not its name.
const CONTENT = /\b(readFile\w*|JSON\.parse|json\.loads?|read_text|read_to_string|fs::read|execFile\w*|spawnSync|fetch)\s*\(/;
const NAME = /[A-Za-z_$][\w$]*/g, DEEP = 5, TYPES = '(?:<(?:[^<>()]|<[^<>]*>)*>)?';
const literally = name => name.replace(/\$/g, '\\$');

// Comments and the tests at the end of a Rust file say nothing; strings stay.
const bare = (file, text) => (file.endsWith('.rs') ? text.replace(/^#\[cfg\(test\)\]\s*mod [\s\S]*/m, '') : text)
  .replace(file.endsWith('.py') ? /("""|''')[\s\S]*?\1|("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*')|#.*/g : /\/\*[\s\S]*?\*\/|("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`)|(?<![:"'\\])\/\/.*/g, (all, a, b) => all.startsWith('"""') || all.startsWith("'''") ? '' : (b ?? a ?? '').length > 2 || b || a ? all : '');

// The arguments of the call whose bracket opens at `from`, or the statement from there on.
function parts(text, from, end = ')') {
  const out = [''];
  let depth = 0, quote = '';
  for (let i = from; i < Math.min(text.length, from + 1500); i++) {
    const c = text[i];
    if (quote) { if (c === '\\') { out[out.length - 1] += c + text[++i]; continue; } if (c === quote) quote = ''; }
    else if (c === '"' || c === '`' || (c === "'" && /[^\w<&]/.test(text[i - 1]))) quote = c;
    else if ('([{'.includes(c)) depth++;
    else if (')]}'.includes(c)) { if (!depth) break; depth--; }
    else if (!depth && c === ',' && end === ')') { out.push(''); continue; }
    else if (!depth && (c === ';' || (c === '\n' && end === '\n'))) break;
    out[out.length - 1] += c;
  }
  return out;
}
// What a method is called on: back from the dot over one name chain or bracket.
function owner(text, dot) {
  let i = dot, depth = 0;
  while (i > 0 && dot - i < 300) { const c = text[i - 1]; if (')]'.includes(c)) depth++; else if ('(['.includes(c)) { if (!depth) break; depth--; } else if (!depth && !/[\w$.]/.test(c)) break; i--; }
  return text.slice(i, dot);
}

function read(file, text) {
  const values = new Map(), functions = [];
  const value = (name, said, at) => (values.get(name) ?? values.set(name, []).get(name)).push({ said, at });
  for (const { 1: name, index, 0: all } of text.matchAll(/^[ \t]*(?:export\s+)?(?:pub(?:\([^)]*\))?\s+)?(?:static\s+|readonly\s+|private\s+)*(?:const|let|var|static)\s+(?:mut\s+)?([\w$]+)\s*(?::[^=\n]+)?=(?!=)/gm)) value(name, parts(text, index + all.length, '\n')[0], index);
  for (const { 1: name, index, 0: all } of text.matchAll(/,\s*([\w$]+)\s*=\s*(?=["'`])/g)) value(name, parts(text, index + all.length)[0], index);
  if (file.endsWith('.py')) for (const { 1: name, index, 0: all } of text.matchAll(/^[ \t]*([\w]+)(?:\s*:[^=\n]+)?\s*=(?!=)/gm)) value(name, parts(text, index + all.length, '\n')[0], index);
  for (const { 1: name, index, 0: all } of text.matchAll(/\b(?:this|self)\.#?(\w+)\s*=(?!=)/g)) value(name, parts(text, index + all.length, '\n')[0], index);
  // A loop's own names hold what is looped over, not what the same name holds elsewhere.
  for (const { 1: names, index } of text.matchAll(/\bfor\s*\(?\s*(?:const |let )?([^()=;]{1,60}?)\s(?:of|in)\s/g)) for (const name of names.match(NAME) ?? []) value(name, '', index);
  for (let { 1: name, 2: method, index, 0: all } of text.matchAll(/(?:\bfunction\s*\*?\s+|\bfn\s+|\bdef\s+|\b(?:const|let)\s+)([\w$]+)\s*(?:<[^>()]*>)?\s*(?:=\s*(?:async\s*)?(?:<[^>()]*>\s*)?)?\(|^[ \t]+(?:async\s+|static\s+|private\s+)*(?!(?:if|for|while|switch|catch|return|function|with|match)\b)([\w$#]+)\((?=[^()\n]*\)\s*(?::[^({;\n]+)?\{)/gm)) {
    if (!(name ??= method) || /=$/.test(all) || (/(const|let)\s/.test(all) && !/^[^()]*\)[^=;\n]*=>/.test(text.slice(index + all.length)))) continue;
    const takes = parts(text, index + all.length).map(item => /^\s*(?:&?mut\s+|\.\.\.)?([\w$]+)/.exec(item)?.[1]);
    // A class is called by its own name, and what it is given is kept in its fields.
    functions.push({ name: /^(constructor|__init__)$/.test(name) ? text.slice(0, index).match(/\bclass\s+(\w+)/g)?.at(-1).slice(6).trim() ?? name : name, at: index, takes: file.endsWith('.py') && takes[0] === 'self' ? takes.slice(1) : takes });
    const body = text.slice(index, index + 700), said = /=>\s*(?!\{)([^\n]+)/.exec(body.split('\n')[0]) ?? /\breturn\s+([^\n;]+)/.exec(body.split(/\n(?=\S)/)[0]) ?? (file.endsWith('.rs') ? /\{\s*([^;{}]+)\}/.exec(body) : null);
    if (said) value(name, parts(text, index + said.index + said[0].indexOf(said[1]), '\n')[0], index);
  }
  for (const list of values.values()) list.sort((a, b) => a.at - b.at);
  return { text, values, functions: functions.sort((a, b) => a.at - b.at) };
}

// The names of places in a piece of code. A file's name is clear by itself. Another word names a folder only where a
// constant (`INBOX`) holds it, with nothing but joining done to it, and a key of the browser's storage likewise.
const tongue = file => /\.(rs|py)$/.exec(file)?.[1] ?? 'js';
const isFile = name => /^[\w.@*-]*[A-Za-z]{2}[\w@*-]*(\.[\w*-]+)*\.(json\w*|ndjson|[ct]sv|txt|log|toml|ya?ml|ini|sqlite\d?|db|bin|dat|raw|np[yz]|pth?|ckpt|pkl|parquet|arrow|gz|zst|zip|tar|png|jpe?g|webp|svg|tiff?|wav|mp[34]|glb|cbor|xml|lock|key|pem|pid|patch|sha\d+)$/i.test(name) && !/^\*[-.]?\*?\.\w+$/.test(name);
function placesIn(said, { key, constant }) {
  const strings = [...said.matchAll(/(["'`])((?:\\.|(?!\1).)*)\1/g)].map(([, , text]) => text.replace(/\$\{[^}]*\}|\{[^}]*\}/g, '*').replace(/(\.\*)*\.(tmp|part|partial)$/, ''));
  const joined = !/[\w$]\s*\(|[?=<>[{]|^\s*\(/.test(said.replace(/(["'`])(?:\\.|(?!\1).)*\1/g, '').replace(/\b(join|resolve|URL|Path|String|from|PathBuf::from|encodeURIComponent)\s*\(/g, ' '));
  if (key) return joined ? strings.filter(text => /[A-Za-z]{3}/.test(text)) : [];
  return strings.map(text => path.basename(text)).filter(name => isFile(name) || (constant && joined && /^[\w@-]*[A-Za-z]{4}[\w@-]*$/.test(name) && !/^utf/i.test(name)));
}
// Names every project has: one says nothing of another part's.
const PLAIN = /^(index|manifest|meta|config|report|data)\./i;

/**
 * `leave`: files that do not count, such as tests; `part`: what a file belongs to; `linked`: whether two parts' code touch
 * @returns {{ where: string, puts: string[], takes: string[] }[]}
 */
export function storesOf(files, { text, leave = () => false, part = file => path.dirname(file), linked = () => false }) {
  const code = new Map(files.filter(file => CODE.test(file) && !leave(file)).map(file => [file, read(file, bare(file, text(file) ?? ''))]));
  const defined = new Map(), callers = new Map();
  for (const [file, { values, functions }] of code) for (const name of new Set([...values.keys(), ...functions.map(item => item.name)])) (defined.get(name) ?? defined.set(name, []).get(name)).push(file);
  const IMPORT = { js: /^\s*(?:import\b|export\s*(?:type\s*)?[*{])[^;]*?["'][^"'\n]+["']/gm, rs: /^\s*(?:pub\s+)?use\b[^;]*;/gm, py: /^\s*(?:from\s+\S+\s+import\s*(?:\([^)]*\)|.*)|import\s.*)/gm };
  const imports = file => { const own = code.get(file); return own.imports ??= [...own.text.matchAll(IMPORT[tongue(file)])].map(([line]) => line); };
  // Where a word of this file is defined: here, else in a file of the same language that the line importing it names,
  // by the file or by its folder.
  const home = (file, name) => {
    const at = defined.get(name)?.filter(other => tongue(other) === tongue(file)) ?? [];
    if (!at.length || at.includes(file)) return at.length ? file : undefined;
    const from = imports(file).filter(line => new RegExp(`\\b${literally(name)}\\b`).test(line.replace(/["'][^"']*["']/g, '')));
    const names = other => [path.basename(other).replace(/\.\w+$/, ''), ...other.split('/').slice(0, -1).filter(folder => folder !== 'src').slice(-1)];
    return from.length ? at.find(other => from.some(line => new RegExp(`\\b${names(other)[0]}\\b`).test(line))) ?? at.find(other => from.some(line => names(other)[1] && new RegExp(`\\b${names(other)[1].replace(/[^\w-]/g, '.')}\\b`).test(line))) : undefined;
  };
  const callsOf = (file, name) => {
    const id = file + '\n' + name;
    if (!callers.has(id)) callers.set(id, [...code].flatMap(([other, own]) => own.text.includes(name) && (other === file || home(other, name) === file) ? [...own.text.matchAll(new RegExp(`(?<!function |fn |def |[\\w$])${literally(name)}${TYPES}\\(`, 'g'))].map(({ index, 0: all }) => ({ file: other, at: index, args: parts(own.text, index + all.length) })) : []));
    return callers.get(id);
  };
  // What a name holds: by the last definition above, else by any in the file.
  const holds = (file, name, at) => { const all = code.get(file).values.get(name) ?? [], last = at === Infinity ? undefined : all.findLast(item => item.at < at); return last ? [last] : all; };
  // Every [place, file that decides it] the code `said` at `at` in `file` can mean.
  function places(file, at, said, key, depth = 0, seen = new Set(), constant = false, wanted = undefined) {
    const { functions } = code.get(file), words = [...new Set(said.replace(/(["'`])(?:\\.|(?!\1)[^\\$])*\1/g, ' ').match(NAME) ?? [])];
    if (SCRATCH.test(said) || words.some(word => holds(file, word, at).some(({ said }) => SCRATCH.test(said)))) return null;
    const own = placesIn(said, { key, constant }).map(name => [name, file]);
    if (depth > DEEP || own.some(([name]) => key || isFile(name))) return own;
    const found = [], within = functions.findLast(item => item.at <= at);
    for (const name of words) {
      const id = `${file}\n${name}\n${within?.at}`, param = within?.takes.indexOf(name) ?? -1, field = new RegExp(`\\b${literally(name)}\\.#?(\\w+)`).exec(said)?.[1] ?? wanted;
      if (seen.has(id)) continue;
      seen.add(id);
      if (param >= 0) { for (const call of callsOf(file, within.name)) if (call.args[param] && !(call.file === file && call.at === within.at)) { const more = places(call.file, call.at, call.args[param], key, depth + 1, new Set(seen), false, field); if (more) found.push(...more.map(([place]) => [place, call.file])); } continue; }
      const from = home(file, name);
      for (const { said: whole, at: there } of from ? holds(from, name, from === file ? at : Infinity) : []) if (!CONTENT.test(whole)) {
        // `paths.pid` is that one of the names in `paths`.
        const one = field && new RegExp(`\\b${field}\\s*:`).exec(whole), value = one ? parts(whole, one.index + one[0].length)[0] : whole;
        const more = places(from, there, value, key, depth + 1, seen, /^[A-Z][A-Z\d_]*$/.test(name), one ? undefined : field);
        if (more === null) return null;
        found.push(...more.map(([place]) => [place, file]));
      }
    }
    // `${key}.json`: which file is not known, only its folder.
    const named = found.filter(([name]) => isFile(name)), some = /[}*]["'`]?\.\w+["'`]|\*\.\w+$/.test(said);
    return some ? [...own, ...found].filter(([name]) => key || !isFile(name)) : named.length ? named : own.length ? own : found;
  }
  const seen = { puts: new Map(), takes: new Map() };
  for (const [file, { text: said }] of code) for (const [how, calls] of [['puts', PUT], ['takes', TAKE]]) for (const [form, which] of calls) for (const { index, 0: all } of said.matchAll(form)) {
    const place = which < 0 ? owner(said, index) : parts(said, index + all.length)[which];
    for (const [name, by] of place && places(file, index, place, /Item|indexedDB/.test(all)) || []) (seen[how].get(name) ?? seen[how].set(name, new Set()).get(name)).add(by);
  }
  // A folder with files of the repository in it holds its source.
  const source = new Set(files.flatMap(file => file.split('/').slice(0, -1)));
  // Parts that use one name mean one place when their code touches, or when the name has more than one word to it.
  const stores = [];
  for (const [where, puts] of seen.puts) {
    const takes = seen.takes.get(where), told = /[a-z\d][-_.:][a-z*]+[-_.:*]|[a-z\d][-_:][a-z]/i.test(where);
    if (!takes || where === 'package.json' || source.has(where)) continue;
    const left = new Set([...puts, ...takes].map(part));
    while (left.size) {
      const group = new Set([left.values().next().value]);
      for (const one of group) { left.delete(one); for (const other of left) if (told || (!PLAIN.test(where) && linked(one, other))) group.add(other); }
      const of = files => [...files].filter(file => group.has(part(file))).sort(), store = { where, puts: of(puts), takes: of(takes) };
      if (store.puts.length && store.takes.length) stores.push(store);
    }
  }
  return stores.sort((a, b) => a.where < b.where ? -1 : a.where > b.where ? 1 : a.puts[0] < b.puts[0] ? -1 : 1);
}
