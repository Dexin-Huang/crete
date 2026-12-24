# The factory graph

`structure.json` declares stations and artifact flows. The drawing combines those declarations with imports and launches read from tracked source. Artifact labels describe producer-to-consumer flows. Import and launch labels describe observed dependencies. An unused permission creates no edge. Stations need not run as separate processes.

Each level rolls nested pieces into their ancestor folders. Labels between the same endpoints combine; internal edges disappear. Dashed arrows identify guards. Dynamic operations are marked because static analysis cannot see their targets.

From a governed repository, with CRETE naming the installed kit clone:

```sh
node "$CRETE/structure/cli.mjs" check .
node "$CRETE/structure/cli.mjs" draw
node "$CRETE/structure/cli.mjs" draw --level 2
node "$CRETE/structure/cli.mjs" draw --focus src --depth 1
```

`check` exits nonzero for findings. Drawing alone does not validate the graph. Focus selects a repository-relative folder and omits neighbours outside that subtree. Depth counts folders below the focus.

A rulebook can name a structure-check station and select the checks guarding changed parts. Both ownership and commands come from the base table. See [STRUCTURE-CONTRACT.md](STRUCTURE-CONTRACT.md). The owner view and agent map tools read this same table; neither is another source of design decisions.

<!-- factory:begin -->

```mermaid
flowchart LR
  subgraph outside_inputs["Outside inputs"]
    direction TB
    input0(["structure-table"])
    input1(["source-tree"])
    input2(["proposal"])
    input3(["check-process-result"])
    input4(["verification-verdict"])
  end
  subgraph folder0["."]
    direction TB
    folder1["packages<br/>gate: runtime dynamic (unseen operations)<br/>gate-test: test dynamic (unseen operations)<br/>workspace: runtime dynamic (unseen operations)<br/>workspace: test dynamic (unseen operations)"]
    folder2["structure<br/>structure-test: test dynamic (unseen operations)<br/>structure-mirror: test dynamic (unseen operations)<br/>structure-view: runtime dynamic (unseen operations)"]
  end
  subgraph outside_outputs["Deliverables"]
    direction TB
    output0(["structure-findings"])
    output1(["structure-diagram"])
    output2(["owner-view"])
    output3(["merged-change"])
    output4(["decision"])
  end
  folder1 -->|"import, launch"| folder2
  folder2 -->|"database"| folder1
  input0 -->|"structure-table"| folder2
  input1 -->|"source-tree"| folder2
  folder2 -->|"structure-findings"| output0
  folder2 -->|"structure-diagram"| output1
  input0 -->|"structure-table"| folder0
  input1 -->|"source-tree"| folder0
  folder0 -.->|"guards: crete"| folder2
  folder0 -.->|"guards: crete"| folder1
  folder2 -->|"owner-view"| output2
  input2 -->|"proposal"| folder1
  input1 -->|"source-tree"| folder1
  input3 -->|"check-process-result"| folder1
  input4 -->|"verification-verdict"| folder1
  folder1 -->|"merged-change"| output3
  folder1 -->|"decision"| output4
  classDef dynamicTest fill:#fff4df,stroke:#a66b00,stroke-dasharray:5 5
  class folder2,folder1 dynamicTest
  classDef dynamicRuntime fill:#ffe0e0,stroke:#b00020,stroke-width:3px,stroke-dasharray:none
  class folder2,folder1 dynamicRuntime
```

<!-- factory:end -->
