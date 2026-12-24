// The tables a text of SQL statements creates, each as its columns and constraints in the author's words. No database
// is opened and no dialect assumed: only CREATE, ALTER and DROP TABLE are read.
const NAME = String.raw`((?:"[^"]+"|\x60[^\x60]+\x60|\[[^\]]+\]|[\w$]+)(?:\s*\.\s*(?:"[^"]+"|\x60[^\x60]+\x60|\[[^\]]+\]|[\w$]+))*)`;
const STATEMENT = new RegExp(String.raw`\bcreate\s+(?:(?:global\s+|local\s+)?temp(?:orary)?\s+|unlogged\s+)?table\s+(?:if\s+not\s+exists\s+)?${NAME}\s*\(|\balter\s+table\s+(?:if\s+exists\s+)?(?:only\s+)?${NAME}\s+([^;]*)|\bdrop\s+table\s+(?:if\s+exists\s+)?${NAME}`, 'gi');
const COLUMN = new RegExp(String.raw`^${NAME}\s*([\s\S]*)$`);
const CONSTRAINT = /^(?:constraint\b|primary\s+key\b|foreign\s+key\b|(?:unique|check|exclude)\s*\()/i;
const bare = name => name.replace(/["`[\]]/g, '').replace(/\s*\.\s*/g, '.');
const line = text => text.replace(/\s+/g, ' ').trim();

export const mentionsTable = text => /\b(?:create|alter)\s+(?:\w+\s+){0,2}table\b/i.test(text);

const STATEMENTS = /\b(?:select\b[\s\S]*\bfrom|insert\s+(?:or\s+\w+\s+)?into|replace\s+into|update\s+\S+\s+set|delete\s+from|(?:create|alter|drop)\s+(?:\w+\s+){0,2}table)\b/i;
const quoted = name => String.raw`(?:[\w$]+\.)?["\x60[]?${name.split('.').at(-1).replace(/[$]/g, '\\$&')}["\x60\]]?(?![\w$.])`;
const ACCESS = [
  ['creates', name => String.raw`\bcreate\s+(?:\w+\s+){0,2}table\s+(?:if\s+not\s+exists\s+)?${quoted(name)}`],
  ['alters', name => String.raw`\b(?:alter|drop)\s+table\s+(?:if\s+exists\s+)?${quoted(name)}`],
  ['writes', name => String.raw`\b(?:into|update(?:\s+or\s+\w+)?|delete\s+from)\s+${quoted(name)}`],
  ['reads', name => String.raw`(?<!\bdelete\s+)\bfrom\s+${quoted(name)}|\bjoin\s+${quoted(name)}`],
];

// How each table is touched by the SQL in one string, for a part that may keep tables of its own under the same name
// as another part's: its own is meant.
export function tableUses(databases) {
  const known = Object.entries(databases).flatMap(([part, tables]) => Object.keys(tables).map(name => ({ part, name, access: ACCESS.map(([how, form]) => [how, new RegExp(form(name), 'i')]) })));
  return (piece, text) => {
    if (!STATEMENTS.test(text)) return [];
    const found = known.map(({ part, name, access }) => ({ part, name, how: access.filter(([, form]) => form.test(text)).map(([how]) => how) })).filter(({ how }) => how.length);
    const own = new Set(found.filter(({ part }) => part === piece).map(({ name }) => name));
    return found.filter(({ part, name }) => part === piece || !own.has(name));
  };
}

export const holdsSql = text => mentionsTable(text) || STATEMENTS.test(text);

// `tables` is changed in place: name to { column: definition }. A migration file's DROP counts; a program's own does
// not (it says when a table goes, not that the design has none).
export function readTables(text, tables, { migration = false } = {}) {
  if (migration) text = text.split(/^\s*--\s*(?:migrate:down|\+goose\s+down)\b/im)[0];
  const quoted = /'(?:[^']|'')*'|--[^\n]*|\/\*[\s\S]*?\*\//g;
  text = text.replace(quoted, part => part[0] === "'" ? part : ' '.repeat(part.length));
  // The same text with string values blanked: a parenthesis or comma inside one is not structure.
  const mask = text.replace(quoted, part => '_'.repeat(part.length));
  function parts(from, to) {
    const out = [];
    let depth = 0, start = from;
    for (let i = from; i <= to; i++) {
      if (i === to || (mask[i] === ',' && !depth)) { out.push(line(text.slice(start, i))); start = i + 1; }
      else if (mask[i] === '(') depth++;
      else if (mask[i] === ')') depth--;
    }
    return out.filter(Boolean);
  }
  function add(columns, item) {
    const column = !CONSTRAINT.test(item) && item.match(COLUMN);
    if (column) columns[bare(column[1])] ??= column[2];
    else columns[item] = '';
  }
  for (const match of mask.matchAll(STATEMENT)) {
    const [whole, created, altered, , dropped] = match;
    if (created) {
      const open = match.index + whole.length;
      let close = open;
      for (let depth = 1; close < mask.length; close++) if (mask[close] === '(') depth++; else if (mask[close] === ')' && !--depth) break;
      const columns = {};
      if (close === mask.length) columns['(not readable)'] = '';
      else for (const item of parts(open, close)) add(columns, item);
      tables[bare(created)] ??= columns;
    } else if (altered) {
      const from = match.index + whole.length - match[3].length;
      for (const action of parts(from, match.index + whole.length)) {
        const name = bare(altered), columns = tables[name] ??= {};
        const added = action.match(/^add\s+(?:column\s+)?(?:if\s+not\s+exists\s+)?([\s\S]+)$/i);
        const gone = action.match(new RegExp(String.raw`^drop\s+(?:column\s+)?(?:if\s+exists\s+)?${NAME}`, 'i'));
        const renamed = action.match(new RegExp(String.raw`^rename\s+(?:column\s+)?${NAME}\s+to\s+${NAME}`, 'i'));
        const moved = action.match(new RegExp(String.raw`^rename\s+to\s+${NAME}`, 'i'));
        if (moved) { tables[bare(moved[1])] = columns; delete tables[name]; }
        else if (renamed) tables[name] = Object.fromEntries(Object.entries(columns).map(([key, value]) => [key === bare(renamed[1]) ? bare(renamed[2]) : key, value]));
        else if (added) add(columns, added[1]);
        else if (gone) delete columns[bare(gone[1])];
        else columns[`alter: ${action}`] = '';
      }
    } else if (migration) delete tables[bare(dropped)];
  }
  return tables;
}
