# @crete/structure

`@crete/structure` checks that a repository is the graph it says it is. A
repository declares its pieces, their permitted dependencies, and the artifacts
that flow between them in one `structure.json`. The checker reads that table and
the Git index, and fails when a tracked file has no owner, a piece imports or
launches something it is not permitted to, an artifact flow is left open, or a
station is dead. It draws the same graph as Mermaid.

Version 1.0.1. Requires Node >=22.19 and Git. MIT License.

## Install

Releases are Git tags of the form `structure-vX.Y.Z` on
`https://github.com/Dexin-Huang/crete`; the current release is `structure-v1.0.1`.
Pin one by tag:

```sh
git clone --branch structure-v1.0.1 --depth 1 https://github.com/Dexin-Huang/crete crete
npm install --prefix crete/structure --workspaces=false --ignore-scripts --package-lock=false
node crete/structure/cli.mjs check /path/to/project
```

To install it as a dependency of your project, pack the pinned checkout:

```sh
npm pack crete/structure --pack-destination /tmp
npm install --save-dev --save-exact /tmp/crete-structure-1.0.1.tgz
npx --no-install structure check
```

The package's runtime dependencies are `typescript` 5.9.3, `minimatch` 11.0.19,
`@lezer/rust` 1.0.3 and `smol-toml` 1.9.0.

## Commands

Commands use the current directory unless given a positional repository root or
`--root ROOT`. They read that root's `structure.json` and Git index, using the
working-tree contents of tracked files. Stage new files before checking them.

```sh
structure check [ROOT]
structure scan --json [ROOT]
structure inventory [ROOT]
structure draw [ROOT] [--level N] [--focus FOLDER] [--depth N] [--check FILE]
structure selftest [--json]
```

- `check` validates the table, the inventory, the three laws below, reader
  coverage and exceptions. Exit 0 when clean, 1 for findings, 2 for invalid
  arguments or unreadable input.
- `scan --json` (alias `inventory`) prints the normalized inventory: `files`,
  `directories`, `edges`, `problems` and `outsideCoverage`. It exits 1 when there
  are findings.
- `draw` prints a Mermaid flowchart of the folders and their flows. `--level N`
  expands N folder levels (default 1); `--focus FOLDER --depth N` draws one
  subtree. `--check FILE` compares the block between `<!-- factory:begin -->` and
  `<!-- factory:end -->` in FILE (relative to the root) with a fresh drawing and
  exits 1 when it is stale. Drawing does not replace `check`.
- `selftest` builds disposable indexed fixtures under `TMPDIR`, plants one
  violation per rule, and exits 0 only when every violation is caught by its
  intended diagnostic. It never reads or changes your table.

`node structure/scan.mjs` and `node structure/draw.mjs`, run from the governed
root, remain as source entry points. For version-1 tables where a piece omits
`readers`, these two infer `["node"]` in memory; the CLI and the library require
`readers` on every piece. `scan.mjs --inventory` only reports and keeps exit 0.

## The table

`structure.json` has `version: 1` and these fields, all required:

- `pieceRoots`: folder globs; every tracked folder matching one needs a piece.
- `testPaths`: file globs classified as tests.
- `contractRoots`: where artifact contracts may live (nonempty).
- `artifacts`: `{ name: { meaning, contract, kind? } }`; `contract` names an
  existing file under `contractRoots`; `kind: "verdict"` marks a check result.
- `inputs` and `deliverables`: artifact names entering and leaving the graph.
- `pieces`: `{ name: row }`. A row owns exactly one folder (`["folder/**"]`, or
  `["**"]` for the root) and has `kind` (`runtime`, `check`, `harness` or
  `verification`), `consumes`, `produces`, `imports: { runtime, test }`,
  `launches`, `external: { runtime, test }` and `readers`. Check kinds add
  `guards` (the pieces they judge) and `command`. Optional: `testPaths`,
  `testOnly`, `node` (package names and Node-specific assertions) and `meta`
  (free-form annotations).
- `exceptions`: exact excuses for one dependency finding, or for one dead
  station, each with a `reason`. An exception that no longer matches a finding
  fails.

Unknown fields fail; only `meta` is open. This repository's own
[structure.json](../structure.json) is a small working example.

The three laws:

1. **Closed flows.** Every consumed artifact has a producer or is an input;
   every produced artifact has a consumer or is a deliverable.
2. **No dead stations.** A runtime piece must lie on a path from an input to a
   deliverable. A check is alive when it guards a live runtime piece.
3. **Ownership and declared dependencies.** Every tracked code file belongs to
   the nearest piece folder above it. Cross-piece imports, launches and
   external modules must match the owner's permissions for their phase.

## Readers and coverage

A reader turns files into dependency edges. Assign readers per piece:

- `node`: JavaScript and TypeScript (`.js`, `.mjs`, `.cjs`, `.ts`, `.mts`,
  `.cts`, `.jsx`, `.tsx`), `package.json` dependencies, static launch forms
  such as `spawn('node', ['../b/index.mjs'])`, and `command`/`driver` arrays in
  any JSON file (except `package-lock.json`). It parses; it never runs project
  code.
- `rust`: `.rs` files and `Cargo.toml` dependencies, including workspace,
  path, `[patch]` and `[replace]` declarations. It does not expand macros or
  evaluate `cfg` or features; keep Cargo's own checks.

Use `readers: []` for a piece with no supported syntax. A supported file in a
piece without its reader fails. Files no reader supports are listed in
`outsideCoverage`: ownership of Python, shell, C or header files is checked, but
their dependencies are not, so keep those projects' own checks.

Readers are registered in `readers/index.mjs`; tables select them by name. A
contributed reader is a plain object as its module's default export:
`{ name, files, manifests?, setup?(manifests, paths), edges(file, text) }`.
`setup` runs once per scan before any `edges` call, with the tracked manifests
as `{ file, text }` and every tracked path; a setup error becomes a finding
naming the reader. `edges` returns `{ to, kind }` with kind `import`, `launch`,
`external` or `computed`. Readers must not read project files themselves or run
project code.

## Library

```js
import { scan, validateTable, checkFlows, draw, diagramBlock, checkDiagram } from '@crete/structure';
```

The same functions are exported from `@crete/structure/scan`, `/schema`,
`/flows` and `/draw`. `scan(root, table)` returns the inventory with its
`problems`. `validateTable(table)` returns schema problems without reading the
filesystem.

## Tests

`npm test` in this folder runs the regression tests, including a check that this
repository follows its own table and that the packed package installs and checks
an outside project.
