import { createNodeReader } from './node.mjs';
import rust from './rust.mjs';
import { createPythonReader } from './python.mjs';

// Register trusted readers here; structure.json only selects their stable names.
export function createReaders(context) {
  return [createNodeReader(context), rust, createPythonReader(context)];
}
