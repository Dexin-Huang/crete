# Crete

Crete is a blueprint for building software with agents that a person can steer
through one true graph of the code. Every folder is a declared piece, every
dependency between pieces is permitted in one table, and every artifact flows
from an input to a deliverable. The graph is checked, not drawn by hand, so the
picture a person steers by is the code as it is.

Crete is published one module at a time. Today it publishes one module.

## Modules

- [structure](structure/): `@crete/structure`, the checker behind the graph. It
  reads a repository's `structure.json` and Git index and checks tracked-file
  ownership, declared dependencies, closed artifact flows and live stations,
  then draws the same graph as Mermaid. Cadmus consumes `@crete/structure` v1.

## This repository

This repository is governed by its own module: its [structure.json](structure.json)
declares the pieces above.

```sh
npm install
npm test
node structure/cli.mjs check .
```

Requires Node >=22.19 and Git. Released under the [MIT licence](LICENSE).
