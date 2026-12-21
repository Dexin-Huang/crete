# Structure contract

The [package README](../structure/README.md) is the authoritative reference for
@crete/structure: the table schema, CLI, readers, coverage, exceptions, and
library API. This document records the gate integration.

## Gate integration

Implemented opt-in rulebook field:

```json
"structureChecks": { "check": "check-layout", "timeoutMs": 600000 }
```

The check value is a station name in the governed repository's table, not a fixed package path. The rulebook comes from the base commit. Guard selection is the union of the base and candidate tables; candidate edits never remove base checks or commands. The gate always selects that station, retains explicit rulebook checks, and adds each guard of a changed file's owning piece once. Selection is direct, not a dependency closure. It checks both sides of renames and deletions. All changed files need exactly one owner except the two whole-graph policy files. Ownership uses the nearest declared folder, including a root piece. Unowned files and duplicate folder declarations reject the proposal; nested pieces are valid.

Every derived command runs through the existing check runner and pure decision flow, with the supplied timeout and `required: true`. Exit failures, timeouts, missing results, and existing zero-test output detection block landing. `runAllChecks` controls whether checks after a required failure run. The table and `.crete/rulebook.json` always require the operator's rule-change entry. The project's own landing remains unchanged until it opts in. [Gate activation reference](../packages/gate/README.md#derive-checks-from-a-projects-structure) defines check-result names, recovery, and environment prerequisites.

## Proposal: facts the code states about itself (built)

The table (`structure.json`) keeps what is the owner's to decide: which blocks exist,
who may use whom, inputs and deliverables. The code states only what it can know about itself. Nothing below runs
project code: every fact is read statically by the language's reader.

### One truth per fact

| Fact | Where it is stated | Read by |
|---|---|---|
| `does`: one line, what the block turns its inputs into | a comment marker in the block's root file | the block's reader |
| A block's pins: what it takes in and gives out | its public functions' signatures | the Rust and TypeScript readers |
| The names on the wires | the types those signatures use, defined in the project's contracts block | the Rust reader |
| Which blocks may use which, inputs, deliverables | `structure.json` | the table, as today |

When both the code and the table state `does`, they must agree, or `check` reports the row; after a cutover the
row's `does` is deleted, not kept as a second copy. Pins and wire names exist only in the code; the table never
repeats them.

### The `does` marker

- **Rust:** the first inner doc line of the crate root (`src/lib.rs` or `src/main.rs`) of the form
  `//! does: <one line>`.
- **TypeScript and JavaScript:** the first JSDoc block in the block's entry file (its `package.json` `exports` or
  `main`, else `index.*`) holding a line `@does <one line>`.

A comment needs no library, so no `crete` crate or module is published for this. One would be added only if a fact
cannot be stated as a comment.

### Pins from signatures

For each crate a row owns, the reader lists every `pub fn` reachable from the crate root through `pub` modules and
`pub use`, with each parameter type and return type resolved to the crate that defines it (through the same name
resolution the reader already uses for dependencies; generic parameters and references are unwrapped to their named
types). Each becomes a pin in `scan().pins` beside the dependency edges:

```json
{ "file": "dispatch/src/lib.rs", "from": "dispatch", "fn": "land", "takes": ["contracts::LandOrder"], "gives": ["contracts::JobTicket"] }
```

A type the reader cannot resolve is listed on its pin as `unresolved: [type text, ...]`.
This amends the proposal's unresolved-to-computed rule: unresolved types are listed on the pin.
They produce no dependency edges or check findings. Dependencies are read separately and still fail loudly.
Only resolved input types can confirm a wire.

### Built behavior and limits

Rust includes inherent public methods on public types and methods from locally defined trait impls.
An impl counts when its trait is local, or when its receiver is a local public type.
Methods have an `owner` type name. Self parameters are excluded.
Function and impl type parameters and projections such as `S::Error` resolve through their bounds,
or use `generic` when unbounded. `Self` and `Self::X` resolve to the owning type's crate.
The `generic` marker has no defining piece and cannot confirm a wire.

TypeScript uses a checker over tracked sources to read exported function signatures and public class methods.
Types resolve to the piece owning their declaration file. Both readers preserve unresolved type text
in the pin's optional, deduplicated `unresolved` array. Neither reader executes project code.
TypeScript platform types from `lib.*.d.ts` and a bundled inventory of `@types/node` names use
`builtin:` markers, such as `builtin:AbortSignal`, `builtin:NodeJS.ProcessEnv`,
`builtin:Promise`, and `builtin:Map`. Like Rust's `std::` types, these have no piece owner
and cannot confirm a wire. Project declarations that shadow these names retain their owners.

`scan` returns `pins`, `typeOwners`, and `does` records. Code and table descriptions must agree when both exist.
No `crete` crate or module is published.

`confirmedWires(table, result)` returns `{ from, to, artifact, confirmed }` for each declared wire.
Any consumer pin taking a type from the producer or a contracts block confirms the wire.
The function uses `typeOwners` to require a unique defining piece. Contracts blocks are pieces with a folder
named `contracts`, or tracked Rust crates named `contracts`. It does not require reachability from outer pins,
prove a function call, or compare the artifact label with the type name.

The drawing still uses the existing code-link rule for solid and dashed wires. Integrating typed confirmation
into the view and checking outer pins against inner signatures remain separate work.
The [package README](../structure/README.md#public-pins-and-does-markers) defines the complete output schema and reader limits.
