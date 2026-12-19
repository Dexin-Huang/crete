import { statSync } from 'node:fs';
import { join } from 'node:path';
import { matches } from './globs.mjs';

export const isCheck = row => ['check', 'harness', 'verification'].includes(row.kind);

export function checkFlows(root, table) {
  const problems = [];
  const artifacts = table.artifacts;
  if (!artifacts || typeof artifacts !== 'object' || Array.isArray(artifacts)) {
    return { problems: ['artifacts: expected a map of named artifact contracts'], dead: [] };
  }
  const roots = table.contractRoots;
  if (!Array.isArray(roots) || !roots.length || roots.some(root => typeof root !== 'string' || root.split('/').includes('..'))) {
    return { problems: ['contractRoots: expected a list of repository paths or globs where contracts live'], dead: [] };
  }
  for (const [name, artifact] of Object.entries(artifacts)) {
    if (!/^[a-z][a-z0-9-]*$/.test(name)) problems.push(`${name}: invalid artifact name`);
    if (typeof artifact?.meaning !== 'string' || !artifact.meaning.trim() || /[\r\n]/.test(artifact.meaning)) {
      problems.push(`${name}: artifact needs a one-line meaning`);
    }
    const contract = artifact?.contract;
    const permitted = typeof contract === 'string' && !contract.split('/').includes('..') &&
      (roots.includes(contract) || matches(contract, roots));
    if (!permitted || !statSync(join(root, contract), { throwIfNoEntry: false })?.isFile()) {
      problems.push(`${name}: contract must name an existing file under contractRoots`);
    }
    if (artifact?.kind !== undefined && artifact.kind !== 'verdict') problems.push(`${name}: unknown artifact kind ${artifact.kind}`);
  }
  function list(value, label) {
    if (!Array.isArray(value) || value.some(name => typeof name !== 'string')) {
      problems.push(`${label}: expected a list of artifact names`);
      return [];
    }
    if (new Set(value).size !== value.length) problems.push(`${label}: duplicate artifact`);
    for (const name of value) if (!Object.hasOwn(artifacts, name)) problems.push(`${label}: undeclared artifact ${name}`);
    return value;
  }
  const inputs = list(table.inputs, 'inputs');
  const deliverables = list(table.deliverables, 'deliverables');
  const pieces = Object.entries(table.pieces).map(([name, row]) => {
    if (!['runtime', 'check', 'harness', 'verification'].includes(row.kind)) problems.push(`${name}: unknown station kind ${row.kind}`);
    if (isCheck(row)) {
      if (!Array.isArray(row.guards) || row.guards.some(target => typeof target !== 'string')) problems.push(`${name}.guards: expected a list of pieces`);
      else {
        if (new Set(row.guards).size !== row.guards.length) problems.push(`${name}.guards: duplicate guarded piece`);
        for (const target of row.guards) {
          if (!Object.hasOwn(table.pieces, target)) problems.push(`${name}: unknown guarded piece ${target}`);
          else if (isCheck(table.pieces[target]) || table.pieces[target].testOnly) problems.push(`${name}: cannot guard check-kind piece ${target}`);
        }
      }
      if (typeof row.command !== 'string' || !row.command.trim()) problems.push(`${name}.command: expected a non-empty string`);
    }
    return { name, check: isCheck(row), guards: row.guards, consumes: list(row.consumes, `${name}.consumes`), produces: list(row.produces, `${name}.produces`),
      verification: row.testOnly || ['check', 'harness', 'verification'].includes(row.kind) };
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
