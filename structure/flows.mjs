import { matches } from './globs.mjs';
import { validateTable, isCheck } from './schema.mjs';
import { readTracked } from './tracked.mjs';

export function checkFlows(root, table, files) {
  const problems = files === undefined ? validateTable(table) : [];
  if (problems.length) return { problems, dead: [] };
  const artifacts = table.artifacts;
  const tracked = new Set(files ?? readTracked(root).files);
  for (const [name, { contract }] of Object.entries(artifacts)) {
    if (!matches(contract, table.contractRoots) || !tracked.has(contract)) {
      problems.push(`${name}: contract must name a tracked non-symlink file under contractRoots`);
    }
  }
  function list(value, label) {
    for (const name of value) if (!Object.hasOwn(artifacts, name)) problems.push(`${label}: undeclared artifact ${name}`);
    return value;
  }
  const inputs = list(table.inputs, 'inputs');
  const deliverables = list(table.deliverables, 'deliverables');
  const pieces = Object.entries(table.pieces).map(([name, row]) => {
    if (isCheck(row)) for (const target of row.guards) {
      if (!Object.hasOwn(table.pieces, target)) problems.push(`${name}: unknown guarded piece ${target}`);
      else if (isCheck(table.pieces[target]) || table.pieces[target].testOnly) problems.push(`${name}: cannot guard check-kind piece ${target}`);
    }
    return { name, check: isCheck(row), guards: row.guards, consumes: list(row.consumes, `${name}.consumes`), produces: list(row.produces, `${name}.produces`),
      verification: Boolean(row.testOnly) };
  });
  table.exceptions.forEach((item, i) => {
    if ('from' in item && !Object.hasOwn(table.pieces, item.from)) problems.push(`exceptions[${i}].from: unknown piece ${item.from}`);
  });
  if (problems.length) return { problems, dead: [] };

  const producers = new Map(Object.keys(artifacts).map(name => [name, pieces.filter(piece => piece.produces.includes(name))]));
  const consumers = new Map(Object.keys(artifacts).map(name => [name, pieces.filter(piece => piece.consumes.includes(name))]));
  for (const piece of pieces) {
    for (const name of piece.consumes) if (!inputs.includes(name) && producers.get(name).length === 0) {
      problems.push(`${piece.name}: consumes ${name}, but nobody produces it and it is not an input`);
    }
    for (const name of piece.produces) if (!deliverables.includes(name) && consumers.get(name).length === 0) {
      problems.push(`${piece.name}: produces ${name}, but nobody consumes it and it is not a deliverable`);
    }
  }
  for (const name of inputs) if (consumers.get(name).length === 0) problems.push(`input ${name}: nobody consumes it`);
  for (const name of deliverables) if (producers.get(name).length === 0) problems.push(`deliverable ${name}: nobody produces it`);

  const fromInput = new Set(), toDelivery = new Set();
  let changed;
  do {
    changed = false;
    for (const piece of pieces.filter(piece => !piece.check)) {
      if (!fromInput.has(piece.name) && piece.consumes.some(name => inputs.includes(name) || producers.get(name).some(p => fromInput.has(p.name)))) {
        fromInput.add(piece.name);
        changed = true;
      }
      const delivers = piece.produces.some(name => {
        if (piece.verification && artifacts[name].kind !== 'verdict') return false;
        if (!piece.verification && deliverables.includes(name)) return true;
        return consumers.get(name).some(p => p.name !== piece.name && toDelivery.has(p.name));
      });
      if (!toDelivery.has(piece.name) && delivers) {
        toDelivery.add(piece.name);
        changed = true;
      }
    }
  } while (changed);
  const live = name => fromInput.has(name) && toDelivery.has(name);
  const dead = pieces.filter(piece => piece.check ? !piece.guards.some(live) : !live(piece.name)).map(piece => ({
    piece: piece.name,
    reason: piece.check ? 'no guarded station on a path from an input to a deliverable' : !fromInput.has(piece.name) ? 'no path from an input' : piece.verification
      ? 'no verdict consumed on a path to a deliverable' : 'no path to a deliverable',
  }));
  return { problems, dead };
}

// A wire is confirmed when the artifact names its type, a public function of the consumer takes that type, and the
// producer defines it or returns it from a public function. It does not prove a call. An artifact without a type, or
// a producer that hands its data over any other way, stays unconfirmed: a gap in the proof is never shown as proof.
export function confirmedWires(table, result) {
  const pins = result.pins ?? [];
  const rows = Object.entries(table.pieces);
  return rows.flatMap(([from, producer]) => rows.flatMap(([to, consumer]) => {
    return producer.produces.filter(name => consumer.consumes.includes(name)).map(artifact => {
      const type = table.artifacts[artifact].type, owners = result.typeOwners?.[type] ?? [];
      const confirmed = type !== undefined && pins.some(pin => pin.from === to && pin.takes.includes(type))
        && ((owners.length === 1 && owners[0] === from) || pins.some(pin => pin.from === from && pin.gives.includes(type)));
      return { from, to, artifact, confirmed };
    });
  }));
}
