# The structure package, drawn

Generated from `structure.json` and the scanned code by `node structure/cli.mjs draw`; checked by `node structure/cli.mjs draw --check docs/FACTORY.md`. Do not edit between the markers.

<!-- factory:begin -->

```mermaid
flowchart LR
  subgraph outside_inputs["Outside inputs"]
    direction TB
    input0(["structure-table"])
    input1(["source-tree"])
  end
  subgraph folder0["."]
    direction TB
    folder1["structure<br/>structure-test: test dynamic (unseen operations)<br/>structure-mirror: test dynamic (unseen operations)<br/>structure-view: runtime dynamic (unseen operations)"]
  end
  subgraph outside_outputs["Deliverables"]
    direction TB
    output0(["structure-findings"])
    output1(["structure-diagram"])
    output2(["owner-view"])
  end
  input0 -->|"structure-table"| folder1
  input1 -->|"source-tree"| folder1
  folder1 -->|"structure-findings"| output0
  folder1 -->|"structure-diagram"| output1
  input0 -->|"structure-table"| folder0
  input1 -->|"source-tree"| folder0
  folder0 -.->|"guards: crete"| folder1
  folder1 -->|"owner-view"| output2
  classDef dynamicTest fill:#fff4df,stroke:#a66b00,stroke-dasharray:5 5
  class folder1 dynamicTest
  classDef dynamicRuntime fill:#ffe0e0,stroke:#b00020,stroke-width:3px,stroke-dasharray:none
  class folder1 dynamicRuntime
```

<!-- factory:end -->
