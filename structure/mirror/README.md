# Reader mirrors

Run `node structure/mirror/run.mjs --reader node --seed 1 --cases 100 --output <directory>` from the repository root. Reports and reduced fixtures go into that directory (by default `structure/mirror/results`, which is not tracked). Existing reports are never overwritten. Before each case the runner waits while the one-minute load average is above `--max-load` (default 30; `Infinity` never waits); the harness's own tests never wait. Exit 1 means a silent miss; discarded cases and false findings are counted separately. `node --test structure/mirror/*.test.mjs` checks the harness, including applying a planted bug to a temporary reader copy.

The Node oracle executes generated modules in a fresh process. A synchronous Node loader hook, installed with `--import`, observes ESM and CommonJS resolution. Runtime accessors record `process` and `global` reads; V8 context-extension getters record CommonJS `require` and `module` reads without parsing bindings. Erasable TypeScript is stripped by Node's own TypeScript support, independently of the reader's TypeScript parser. Subprocess calls execute `/usr/bin/true`; their real calls are recorded. Children receive a small environment and filesystem access confined to their temporary directory and the oracle hook. Network permission is disabled; subprocess calls are limited to the fixed no-op command. V8 coverage requires the internal inspector permission, without a debugger listener.

Each generated module must reach its completion marker, the child must exit successfully, and V8 coverage must contain no unexecuted range in the generated modules. Otherwise the case is discarded, including timeouts. Generated functions and promise callbacks are invoked, not merely declared. The oracle is limited to this generator's straight-line programs; it is not a tracer for arbitrary project execution. CommonJS execution uses V8's `compileFunction` with context extensions to observe lexical reads; the tests check both module systems and actual launches.

Comparison is per source file and target, with duplicate observations collapsed. Built-ins are denied in the reader configuration so its normally suppressed built-in imports become visible. An unresolved (`computed`) finding covers missing edges only in that same folder (the linter’s ownership unit). An explicit reader rejection is visible uncertainty, with its diagnostic counted as an extra finding. An extra resolved edge, or unresolved finding with no otherwise missing edge, is counted as a false finding. A case containing both kinds of mismatch is classified as a silent miss, and retains both witness lists. Global-access telemetry is retained with fixtures; reading `process.pid` is not itself a dependency or launch.

Reduction repeatedly removes module groups together with their import statements, individual files, and chunks of lines while preserving the exact witness and successful, complete execution. It ends at a deletion fixed point (1-minimal for files and lines), not a mathematical guarantee of shortest source. Equivalent witnesses share a reduced fixture; every mismatching case links its fixtures. The seed, index, catalogue, and source together define reproduction.

The catalogue follows the import, alias, scope, TypeScript-wrapper, re-export, promise, computed-path, and subprocess-reference families in `structure/test/{structure,laws,review}.test.mjs` and the v11 review corpus. `capture-tests.mjs` captures all calls to the existing fixture helper without changing their assertions, preserving test provenance. Policy-only tests, JSON launch configuration, deliberately invalid syntax, interpreter argument grammars, and Rust syntax are not executable JavaScript modules and are not claimed as Node runtime coverage. Captured original cases and review fragments are also catalogue entries. Non-module, invalid, incomplete, or unavailable-target entries are discarded explicitly. Capture does not make such cases valid execution evidence.

The current acceptance environment requires deterministic generation, independent runtime/compiler observations, complete execution, per-folder uncertainty, mismatch preservation through reduction, and a planted reader defect that the oracle rejects. Loader hooks alone cannot observe lexical global reads. Human review remains responsible for whether the generator represents ordinary project code; case counts alone do not establish that.

The oracle was selected from two independently built candidates; the selection, the first measurements and the rejected one-law experiment are kept outside the repository (tag `mirror-evidence-2026-12-20`).

For Rust, use `--reader rust`, normally with 50 cases per seed. Cargo workspaces contain only local path crates and run `cargo check --offline --quiet --message-format=json -p app --jobs 1`, with temporary Cargo home and target directories. A successful baseline is mandatory. The oracle removes each dependency declaration; a compiler error must disappear after restoration before it is evidence of use. Infrastructure failures and invalid baselines are discarded.

Rust reports source-use edges and declaration-only edges in separate channels. A Cargo declaration must not mask a missed source use; the planted patch proves that distinction. The compiler's removal test defines actual use. Thus a declared-but-unused dependency is counted as a false finding in the declaration channel, even though reporting declarations is intentional reader behavior. These counts measure precision against this oracle, not policy violations or security failures. Within-crate source files exercise `mod` and `include` syntax, but the removal oracle measures crate dependencies, not a complete source-file include graph.

Reports include elapsed milliseconds, resource-gate wait milliseconds, active milliseconds, and the number of oracle evaluations (including reduction). Resource waits are separated from the five-minute work budget. All Cargo checks and generated Node executions are serialized. `planted-rust.patch` removes source findings while preserving manifest findings; the harness test requires both the comparison and the actual CLI to detect it.


`node --test structure/mirror/pins.test.mjs` compares Rust pins with rustdoc JSON
from a small local workspace. It runs `cargo rustdoc --offline --lib --jobs 1`
with nightly JSON output, temporary Cargo home and target directories, and no
registry dependencies. The test skips when Cargo or a nightly compiler is
unavailable. Other compiler failures fail the test.

The compiler supplies public reachability, re-export names, method owners, and
resolved input and output types. The fixture covers free functions, nested
modules, private exclusions, re-exports, inherent methods, a local trait on a
foreign type, and a foreign trait on a local type. The comparison rejects a
planted missing method and a wrong input type. It does not cover macros,
conditional compilation, arbitrary generic receivers, or every rustdoc JSON
version. The repository test suite includes this mirror.

## Node platform type names

`readers/node-platform.json` records global and exported type names from `@types/node`
26.6.6. The pin reader uses this inventory without loading an installed Node declaration
package or adding a runtime dependency. Project declarations take precedence over platform names.

To regenerate it from an existing `@types/node` installation, run from the repository root:

```sh
node structure/mirror/node-platform.mjs node_modules/@types/node > structure/readers/node-platform.json
```

The command exits nonzero if the source package or TypeScript entry point cannot be read.
The generated JSON records the source version. Review changes to both names and version.
