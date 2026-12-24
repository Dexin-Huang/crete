// The shape of the data: the fields of each named type an artifact carries, and the columns of each database table a
// piece creates. The code states both and the readers read them; `structure.json` holds the approved copy (an
// artifact's `type`, the table's `shapes`, a piece's `database`), and any difference between the two is a finding.
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const kebab = name => name.replace(/([a-z0-9])([A-Z])|([A-Z])([A-Z][a-z])/g, '$1$3-$2$4').toLowerCase();

// Every field of either side: `match`, `changed`, or in one of them only.
export function compare(approved = {}, code = {}) {
  return [...new Set([...Object.keys(code), ...Object.keys(approved)])].map(name => ({
    name, type: code[name] ?? approved[name],
    state: !Object.hasOwn(approved, name) ? 'only in the code' : !Object.hasOwn(code, name) ? 'only in the table' : approved[name] === code[name] ? 'match' : 'changed',
    ...(Object.hasOwn(approved, name) && Object.hasOwn(code, name) && approved[name] !== code[name] && { approved: approved[name] }),
  }));
}

// A type and every type of the repository its fields name, and theirs.
export function reached(shapes, type, seen = new Set()) {
  if (!shapes[type] || seen.has(type)) return seen;
  seen.add(type);
  for (const next of shapes[type].uses) reached(shapes, next, seen);
  return seen;
}

// Where the approved shapes and the code differ, each finding with the shape it is about. An artifact without a `type`
// and a piece without a `database` approve nothing, so nothing is compared for them.
export function shapeFindings(table, { shapes, databases }) {
  const found = [];
  const differ = (name, approved, code) => {
    for (const { name: field, type, state, approved: was } of compare(approved, code)) {
      if (state === 'changed') found.push({ name, message: `${name}: ${field} is ${JSON.stringify(type)} in the code, ${JSON.stringify(was)} in the table` });
      else if (state !== 'match') found.push({ name, message: `${name}: ${field} is ${state}` });
    }
  };
  const users = new Map();
  for (const [artifact, { type }] of Object.entries(table.artifacts)) {
    if (type === undefined) continue;
    if (!shapes[type]) found.push({ name: `type ${type}`, message: `type ${type}: artifact ${artifact} carries it, but the code defines no such type` });
    for (const name of reached(shapes, type)) if (!users.has(name)) users.set(name, artifact);
  }
  const approved = table.shapes ?? {};
  for (const [type, artifact] of users) {
    const name = `type ${type}`;
    if (shapes[type].also) found.push({ name, message: `${name}: defined more than once (${[shapes[type].file, ...shapes[type].also].join(', ')})` });
    if (!approved[type]) found.push({ name, message: `${name}: artifact ${artifact} carries it, but its shape is not in the table` });
    else differ(name, approved[type], shapes[type].fields);
  }
  for (const type of Object.keys(approved)) if (!users.has(type) && !Object.values(table.artifacts).some(artifact => artifact.type === type)) {
    found.push({ name: `type ${type}`, message: `type ${type}: in the table, but no artifact carries it` });
  }
  for (const [piece, row] of Object.entries(table.pieces)) if (row.database) {
    const code = databases[piece] ?? {};
    for (const name of new Set([...Object.keys(code), ...Object.keys(row.database)])) {
      const label = `database table ${piece}.${name}`;
      if (!row.database[name]) found.push({ name: label, message: `${label}: only in the code` });
      else if (!code[name]) found.push({ name: label, message: `${label}: only in the table` });
      else differ(label, row.database[name], code[name]);
    }
  }
  return found;
}

// The table with every shape as the code has it now. In a table that names no `type` yet, an artifact gets one when its
// contract file defines exactly one type of its name (`run-request`: `RunRequest`); every other is named by hand, so
// recording one change never brings in shapes nobody asked for.
export function record(table, { shapes, databases }) {
  const next = structuredClone(table);
  const first = Object.values(next.artifacts).every(({ type }) => type === undefined);
  if (first) for (const [name, artifact] of Object.entries(next.artifacts)) {
    const named = Object.keys(shapes).filter(type => shapes[type].file === artifact.contract && kebab(type.split('::').at(-1)) === name);
    if (named.length === 1) artifact.type = named[0];
  }
  const types = new Set(Object.values(next.artifacts).flatMap(({ type }) => type === undefined ? [] : [...reached(shapes, type)]));
  delete next.shapes;
  if (types.size) next.shapes = Object.fromEntries([...types].sort().map(type => [type, shapes[type].fields]));
  for (const [piece, row] of Object.entries(next.pieces)) {
    delete row.database;
    if (databases[piece]) row.database = databases[piece];
  }
  return next;
}

// The approved shapes and tables that differ between two tables: what a proposal plans, or a `record` changes.
export function changedShapes(before, after) {
  const all = table => new Map([
    ...Object.entries(table.shapes ?? {}).map(([type, fields]) => [`type ${type}`, fields]),
    ...Object.entries(table.pieces).flatMap(([piece, row]) => Object.entries(row.database ?? {}).map(([name, columns]) => [`database table ${piece}.${name}`, columns])),
  ]);
  const a = all(before), b = all(after);
  return [...new Set([...a.keys(), ...b.keys()])].filter(name => !same(a.get(name), b.get(name)));
}
