import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const legacyTables = new WeakSet();

// Checkout callers predate required reader assignments. The packaged CLI stays strict.
export function readLegacyTable(root) {
  const table = JSON.parse(readFileSync(join(root, 'structure.json'), 'utf8'));
  if (table?.version === 1 && table.pieces && typeof table.pieces === 'object') {
    for (const row of Object.values(table.pieces)) {
      if (row && typeof row === 'object' && !Array.isArray(row) && !Object.hasOwn(row, 'readers')) {
        row.readers = ['node'];
        legacyTables.add(table);
      }
    }
  }
  return table;
}
