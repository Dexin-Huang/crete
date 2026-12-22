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

export function parseRust(text) {
  const original = parser.parse(text);
  let tree = original;
  for (let at = firstError(tree); at !== undefined; at = firstError(tree)) {
    text = blanked(text, at);
    if (text === undefined) return original;
    tree = parser.parse(text);
  }
  return tree;
}
