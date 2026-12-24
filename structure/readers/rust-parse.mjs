// Rust source to a syntax tree. The grammar behind it lacks two newer forms: `if let P = &x && let Q = y`, and an
// open-ended range in a pattern (`15..`). Where it fails on one of them, that form's operator is blanked and the text
// parsed again: no name or path is touched and every offset stays, so the tree reads against the original text.
import { parser } from '@lezer/rust';

function firstError(tree) {
  let at;
  tree.iterate({ enter(node) { if (at === undefined && node.type.isError) at = node.from; return at === undefined; } });
  return at;
}

function blanked(text, at) {
  const before = text.slice(0, at), after = text.slice(at);
  const form = /^let\b/.test(after) ? /=\s*(&(?:\s*mut\b)?)[^&;{}]*&&\s*$/.exec(before) : /^(?:[,)|\]]|=>|if\b)/.test(after) ? /[\w'](\.\.)\s*$/.exec(before) : null;
  if (!form) return;
  const from = form.index + form[0].indexOf(form[1]);
  return text.slice(0, from) + ' '.repeat(form[1].length) + text.slice(from + form[1].length);
}

// One scan reads each source several times: its tree is kept until the next scan starts.
let trees = new Map();
export const forgetTrees = () => { trees = new Map(); };
export function parseRust(text) {
  if (!trees.has(text)) trees.set(text, parsed(text));
  return trees.get(text);
}

function parsed(text) {
  const original = parser.parse(text);
  let tree = original;
  for (let at = firstError(tree); at !== undefined; at = firstError(tree)) {
    text = blanked(text, at);
    if (text === undefined) return original;
    tree = parser.parse(text);
  }
  return tree;
}

// The value of every string literal in a source.
export const rustStrings = text => rustLiterals(text).map(item => item.text);
export function rustLiterals(text) {
  const out = [];
  parseRust(text).iterate({ enter(node) {
    const raw = text.slice(node.from, node.to);
    if (node.name === 'RawString') out.push({ text: raw.replace(/^b?r#*"|"#*$/g, ''), at: node.from });
    else if (node.name === 'String') out.push({ text: raw.replace(/^b?"|"$/g, '').replace(/\\\n\s*/g, '').replace(/\\n/g, '\n').replace(/\\(["\\])/g, '$1'), at: node.from });
  } });
  return out;
}
