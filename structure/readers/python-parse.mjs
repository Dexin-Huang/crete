// Python source to a syntax tree. The grammar behind it lacks a few forms: a starred name in a loop's or `=`'s targets,
// `with x as (a, b)`, a number ending in its point (`4.`) and a `yield` of nothing. Where it fails on one, the characters
// it stumbles over are blanked, or read as `None`, and the text parsed again: every name and every offset stays.
import { parser } from '@lezer/python';

export function kids(node) {
  const out = [];
  for (let child = node?.firstChild; child; child = child.nextSibling) if (child.name !== 'Comment') out.push(child);
  return out;
}

function firstError(tree) {
  let at;
  tree.iterate({ enter(node) { if (at === undefined && node.type.isError) at = node.from; return at === undefined; } });
  return at;
}

const blank = (text, from, to = from + 1) => text.slice(0, from) + text.slice(from, to).replace(/[^\n]/g, ' ') + text.slice(to);
function blanked(text, at) {
  const start = text.lastIndexOf('\n', at - 1) + 1, end = (text.indexOf('\n', at) + 1 || text.length + 1) - 1, line = text.slice(start, end);
  for (const [, star] of line.matchAll(/(\*)[A-Za-z_]\w*(?=[^()]*\bin\b)/dg).map(match => [match, match.indices[1][0]])) if (/\bfor\b[^:()[\]{}]*$/.test(line.slice(0, star))) return blank(text, start + star);
  const nothing = /\byield(?=\s*(?:[)\]#]|$))/.exec(line);
  if (nothing) return text.slice(0, start + nothing.index) + 'None ' + text.slice(start + nothing.index + 5);
  const point = /(?<![\w.])\d+(\.)(?![\w.])/d.exec(line);
  if (point) return blank(text, start + point.indices[1][0]);
  const group = /\bas (\()[^()]*(\)) *[:,]/d.exec(line);
  if (group && /^\s*(async )?with\b/.test(line)) return blank(blank(text, start + group.indices[1][0]), start + group.indices[2][0]);
}

// One scan reads each source several times: its tree is kept while the source is.
const trees = new Map(), KEPT = 4000;
export function parsePython(text) {
  if (!trees.has(text)) { if (trees.size >= KEPT) trees.clear(); trees.set(text, parsed(text)); }
  return trees.get(text);
}
function parsed(original) {
  let text = original, tree = parser.parse(text), tries = 0;
  for (let at = firstError(tree); at !== undefined; at = firstError(tree)) {
    text = tries++ < 200 ? blanked(text, at) : undefined;
    if (text === undefined) { tree.unread = original.slice(0, at).split('\n').length; return tree; }
    tree = parser.parse(text);
  }
  return tree;
}

const ESCAPES = { n: '\n', t: '\t', r: '\r', '\\': '\\', "'": "'", '"': '"', '\n': '' };
function plain(raw) {
  const [, prefix, quote] = /^([a-z]*)("""|'''|"|')/i.exec(raw) ?? [];
  if (quote === undefined) return;
  const body = raw.slice(prefix.length + quote.length, raw.endsWith(quote) ? -quote.length : undefined);
  return /r/i.test(prefix) ? body : body.replace(/\\([\s\S])/g, (all, next) => ESCAPES[next] ?? all);
}
/** The text of a string literal, its parts joined; undefined when a value is put into it while running. */
export function definedText(node, text) {
  if (node.name === 'ContinuedString') { const parts = kids(node).map(part => definedText(part, text)); return parts.includes(undefined) ? undefined : parts.join(''); }
  if (node.name === 'FormatString' && kids(node).some(part => part.name === 'FormatReplacement')) return;
  return plain(text.slice(node.from, node.to));
}

/** Every string literal, with where it is and whether it is a docstring. What an f-string is given shows as `{}`. */
export function pythonLiterals(text) {
  const out = [];
  parsePython(text).iterate({ enter({ name, node }) {
    if (!/^(String|FormatString|ContinuedString)$/.test(name)) return;
    const say = part => part.name === 'ContinuedString' ? kids(part).map(say).join('') : plain(kids(part).filter(item => item.name === 'FormatReplacement').reduceRight((all, item) => all.slice(0, item.from - part.from) + '{}' + all.slice(item.to - part.from), text.slice(part.from, part.to))) ?? '';
    out.push({ text: say(node), at: node.from, doc: node.parent?.name === 'ExpressionStatement' });
    return false;
  } });
  return out;
}
