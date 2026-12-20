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

## Inside the checker

This view expands the core, its readers, and the check station guarding them.
Generate it with `node structure/cli.mjs draw --focus structure --depth 2`.

<!-- factory:begin -->

```mermaid
flowchart LR
  subgraph outside_inputs["Outside inputs"]
    direction TB
    input0(["structure-table"])
    input1(["source-tree"])
  end
  subgraph folder0["structure"]
    direction TB
    folder1["structure/readers"]
    folder2["structure/test<br/>structure-test: test dynamic (unseen operations)"]
  end
  subgraph outside_outputs["Deliverables"]
    direction TB
    output0(["structure-findings"])
    output1(["structure-diagram"])
  end
  folder1 -->|"dependency-edges, import"| folder0
  folder0 -->|"import"| folder1
  folder2 -->|"import, launch"| folder0
  folder2 -->|"import"| folder1
  input0 -->|"structure-table"| folder0
  input1 -->|"source-tree"| folder0
  folder0 -->|"structure-findings"| output0
  folder0 -->|"structure-diagram"| output1
  input1 -->|"source-tree"| folder1
  input0 -->|"structure-table"| folder2
  input1 -->|"source-tree"| folder2
  folder2 -.->|"guards: structure-test"| folder0
  folder2 -.->|"guards: structure-test"| folder1
  classDef dynamicTest fill:#fff4df,stroke:#a66b00,stroke-dasharray:5 5
  class folder2 dynamicTest
```

<!-- factory:end -->
