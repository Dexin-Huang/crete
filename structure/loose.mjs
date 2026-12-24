// The leftovers: files that belong to nothing. Start from what a tool, a person or the table finds by itself, follow
// everything those files use or name, and so on; what is never reached is left over. A name said only by a left-over
// file therefore counts for nothing. This goes by the words of the repository, so it errs towards belonging.
import { posix as path } from 'node:path';
import { isTable } from './table.mjs';

// Files found by name or place, and Crete's own proposals. Of Rust, only what Cargo finds; `mod` names the rest.
const FOUND = /(^|\/)(\.[^/]*(\/.*)?|(README|LICENSE|LICENCE|NOTICE|COPYING|CHANGELOG|CONTRIBUTING|SECURITY|AGENTS|CLAUDE|SKILL|HANDOVER)[^/]*|package(-lock)?\.json|tsconfig[^/]*\.json|structure\.json|part\.json|Cargo\.(toml|lock)|pyproject\.toml|[^/]*\.config\.[^/]*|[^/]*ignore|[^/]*\.u(plugin|project)|Config\/Default\w+\.ini|[^/]*\.d\.[cm]?ts|[^/]*[.-]lock[^/]*|Makefile|Dockerfile[^/]*|build\.rs|src\/(main|lib)\.rs|(src\/bin|examples|benches)\/.+\.rs|(main|index)\.[cm]?[jt]sx?)$|^proposals\//i;
// What a web framework finds: its routes, and the files served as they are.
const ROUTED = /(^|\/)(app|pages|routes)\/(.*\/)?(\+?(page|layout|route|template|loading|error|not-found|default|server)|(opengraph|twitter)-image|icon|apple-icon|favicon|sitemap|robots|manifest)(\.server)?\.\w+$|(^|\/)pages\/.+\.[jt]sx?$|(^|\/)(middleware|instrumentation)\.[jt]s$|(^|\/)public\//;
const SCRIPT = /\.(rs|[cm]?[jt]sx?)$/i;
const PROSE = /\.(md|mdx|txt|rst|adoc|jsonl|patch|diff|log|orig)$/i;
const ENDS = ['.ts', '.tsx', '.mts', '.js', '.jsx', '.mjs', '.cjs', '/index.ts', '/index.tsx', '/index.js', '/index.mjs'];
const WORD = /(?:\.{0,2}\/)?[\w.@+-]+(?:\/[\w.@+-]+)*\/?/g;

/**
 * @param {string[]} files every tracked file
 * @param {{ uses: Map<string, string[]>, text: (file: string) => string | undefined, belongs: (file: string) => boolean, said: string }} how
 *   `uses`: the files each file imports or starts; `belongs`: files placed otherwise, such as tests; `said`: what the
 *   table says to run or read (it names every folder too, so being on the map is no sign of use)
 */
export function looseFiles(files, { uses, text, belongs, said }) {
  const known = new Set(files), group = key => Map.groupBy(files, key);
  const named = group(file => path.basename(file)), folders = new Map();
  for (const file of files) for (let at = path.dirname(file); at !== '.'; at = path.dirname(at)) folders.get(at)?.push(file) ?? folders.set(at, [file]);
  const stems = Map.groupBy(files.filter(file => !SCRIPT.test(file)), file => path.basename(file).replace(/\.[^.]+$/, ''));
  const reached = new Set(), queue = [];
  const reach = list => { for (const file of list ?? []) if (known.has(file) && !reached.has(file)) { reached.add(file); queue.push(file); } };
  function read(words, dir, prose) {
    for (const found of new Set(words.match(WORD) ?? [])) {
      const word = found.replace(/\.$/, ''), at = [path.join(dir, word), path.normalize(word)].map(file => file.replace(/\/$/, '')), base = path.basename(word);
      // A script is also imported by the name it compiles to, or by none; `@/` stands for the source folder.
      if (/^[@~]\//.test(word)) at.push(word.slice(2), `src/${word.slice(2)}`);
      const exact = at.flatMap(file => [file, file.replace(/\.([cm]?)js(x?)$/, '.$1ts$2'), ...(word.includes('/') ? ENDS.map(end => file + end) : [])]).filter(file => known.has(file));
      reach(exact.length ? exact : named.get(base) ?? named.get(base.replace(/\.([cm]?)js(x?)$/, '.$1ts$2')));
      // `barrel_side`, or Python's `body.clip_reader`: a stem of one word may be any word, unless it is quoted.
      const stem = base.split('.').at(-1);
      if (/[_-]/.test(stem)) reach(stems.get(stem));
      // Code or configuration that names a folder of data, one that is no package and has no script in it, may read all below.
      if (!prose && word.includes('/')) for (const folder of at) if (folder !== '.' && !folders.get(folder)?.some(file => path.dirname(file) === folder && (SCRIPT.test(file) || /^(package\.json|Cargo\.toml)$/.test(path.basename(file))))) reach(folders.get(folder)?.filter(file => !SCRIPT.test(file)));
    }
    for (const [, word] of words.matchAll(/['"`]([\w-]+)['"`]/g)) reach(stems.get(word));
  }
  reach(files.filter(file => FOUND.test(file) || ROUTED.test(file) || belongs(file)));
  read(said, '.', false);
  while (queue.length) {
    const file = queue.pop(), words = isTable(file) || file.startsWith('.crete/') ? '' : text(file) ?? '', dir = path.dirname(file);
    reach(uses.get(file));
    read(words, dir, PROSE.test(file));
    if (file.endsWith('.rs')) {
      const own = /(^|\/)(main|lib|mod|build)\.rs$/.test(file) ? dir : file.slice(0, -3);
      for (const [, name] of words.matchAll(/^\s*(?:pub(?:\([^)]*\))?\s+)?mod\s+(\w+)\s*;/gm)) reach([own, dir].flatMap(folder => [`${folder}/${name}.rs`, `${folder}/${name}/mod.rs`]));
    }
  }
  return files.filter(file => !reached.has(file));
}
