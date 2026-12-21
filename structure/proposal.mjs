const isObject = value => typeof value === 'object' && value !== null && !Array.isArray(value);

export function mergePatch(base, patch) {
  if (!isObject(patch)) return patch;
  const out = isObject(base) ? { ...base } : {};
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete out[key];
    else out[key] = mergePatch(out[key], value);
  }
  return out;
}

export const apply = (table, proposal) => mergePatch(table, proposal.table ?? {});

// A proposal's own shape, before its table patch is applied: an object of `why`, `checks` and a `table` patch.
export const FIELDS = ['why', 'checks', 'table'];
export function validateProposal(proposal) {
  if (!isObject(proposal)) return ['a proposal is a JSON object'];
  const problems = Object.keys(proposal).filter(key => !FIELDS.includes(key)).map(key => `unknown field ${key}; fields: ${FIELDS.join(', ')}`);
  if (!isObject(proposal.table)) problems.push('table must be an object: a JSON merge patch of structure.json');
  return problems;
}

