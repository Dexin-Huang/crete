# @crete/structure

`@crete/structure` compares a repository's tracked files with its `structure.json`.
It reports ownership, dependency, artifact-flow, liveness, and coverage findings,
and draws the same graph as Mermaid. It parses source without executing project
code or the check commands in the table.

Package version 1.7.0. Schema version 1. Requires Node >=22.19 and Git. MIT license.
See [changes in 1.7.0](CHANGELOG.md).

## Install and run

From a checkout containing this version:

```sh
npm install --prefix structure --workspaces=false --ignore-scripts --package-lock=false
node structure/cli.mjs check /path/to/project
npm pack ./structure --pack-destination /tmp
```

In the consuming project:

```sh
npm install --save-dev --save-exact /tmp/crete-structure-1.7.0.tgz
npx --no-install structure check
```

The installed `structure` executable and `cli.mjs` are the same entry point.
The other modules are libraries. There are no legacy table defaults.

```sh
structure check [ROOT]
structure scan --json [ROOT]
structure inventory [ROOT]
structure draw [ROOT] [--level N] [--focus FOLDER] [--depth N] [--check FILE]
structure draft [ROOT] [--diff]
structure split [ROOT]
structure gaps [ROOT] [--json]
structure descriptions [ROOT] [--json]
structure apply-proposal PROPOSAL [--root ROOT]
structure selftest [--json]
```

Commands except `selftest` and `apply-proposal` default to the current directory. They accept either
one positional root or `--root ROOT`, and optional `--table FILE`. The table defaults
to ROOT/structure.json with the rows its folders keep (`part.json`, below). An explicit table path resolves from the caller directory
and does not change the governed root. Extra arguments and unknown flags fail.
`inventory` always emits JSON and does not accept `--json`.
`apply-proposal` requires the proposal path, defaults its root to the current
directory, and accepts `--root ROOT`. It writes the files of ROOT's own table and
does not accept `--table`.

`check`, `scan`, and `inventory` exit 0 when clean and 1 for findings. Invalid
arguments or input that prevents the command from running exit 2. A malformed
claimed source file is a finding. `check` prints findings or a positive checked
file count, followed by the outside-coverage count. The other two print the
inventory. "Tracked files outside dependency coverage" are tracked files whose imports and launches no enabled language reader checks; `inventory` lists their paths.

`gaps` holds every file against the table and lists what does not fit, by kind in the
order to clean up: breaks (`broken`), breaks an exception allows (`excused`), permissions
no code the checker reads uses (`unused`), files git
neither tracks nor ignores (`stray`), tracked files that nothing which itself belongs uses, names or reads (`loose`),
code in a language no reader reads (`unread`), runtime loads and launches the checker
cannot follow (`computed`), pieces that use each other with no artifact between them
(`unnamed`), and pieces with no check (`unwatched`). `loose` goes by the words of the
repository, so look before deleting. With no `structure.json` the code is held to the table
`draft` would print, and nothing is written. It exits 0 whatever it finds; `check` prints
the totals. Crete's gate refuses a change that adds any but `unused`: taking a permission away
changes the table, and removing code must not need the owner.

`descriptions` lists the parts whose `does` line is worth rereading. A sentence cannot be
checked by a tool, so this measures the part: it is listed when what it takes, gives, uses, runs or
keeps in a database changed, or when at least a quarter of its public functions (and at least
five) came or went, since the commit that wrote the line. After rereading, correct the line, or, when it
still holds, put `Described: <part>` in a commit message as a trailer. The code at those commits is read
once and kept in the git directory (`crete/described.json`), so the first run is slow. It exits 0
whatever it finds.

`draw` prints a Mermaid flowchart. Its default folder level is 1. A focused view
uses `--depth` relative to the focus, defaulting to 1; depth 0 collapses the view.
`--level` must be positive and `--depth` nonnegative. `--check FILE` compares one
ordered pair of `<!-- factory:begin -->` and `<!-- factory:end -->` markers with
the fresh drawing. The file is relative to the governed root. Drift or invalid
schema exits 1. Drawing can succeed despite dependency or flow findings; it does
not replace `check`.

`draft` prints a first table read from the code; it never writes `structure.json`,
because adopting a table is the owner's act. Every folder whose `Cargo.toml` has a
`[package]` or whose `package.json` has a `name` becomes a station; the root holds
everything else with `paths: ["**"]`. This root part provides initial ownership for metadata and shared files. It is meant to be narrowed by splitting meaningful folders into their own parts and reducing the root part's responsibilities and permissions; more specific parts own their files. One scan of that permission-free table lists every link the code
makes, and each becomes a permission: imports, launches, libraries and programs per
phase. A computed import or launch becomes a `dynamic` reason the owner must rewrite.
Artifacts, inputs and deliverables stay empty, so `check` on a draft reports every
station as dead until the owner names the data that flows; nothing else should be
reported. `draft --diff` compares the code with an existing table using the same
scan as `check`: links the table refuses (check's own findings), permissions no
readable code uses, and packages with no station of their own. It exits 1 when it
finds any.

`selftest` creates indexed fixtures below `TMPDIR` and removes its own temporary
directories. It checks each planted violation against its intended diagnostic.
It accepts no root and never reads the caller's table. Exit 0 means all cases
passed; exit 1 means at least one failed.

## Tracked files and ownership

The scanner uses the Git index and working-tree file contents. New files must
be staged. It ignores untracked files, gitlinks, and paths under `node_modules`.
Tracked symlinks, symlinked parent directories, and missing tracked files fail.

Each piece owns one whole folder subtree: `["folder/**"]`, or `["**"]` for the
repository root. A file belongs to its nearest piece folder. A parent excludes
its child pieces. Every tracked file claimed by a registered reader must have
exactly one owner. Zero or multiple nearest owners fail. Each row must own at
least one tracked file. Ownership does not depend on an extension allowlist.

A supported file whose owner does not assign a matching reader fails coverage.
Files no registered reader claims appear in `outsideCoverage`; their dependencies
and ownership are not checked. Unsupported languages still need their own checks.

### Promises

A rule a piece must keep is stated once, as the title of the test that proves it:
`test('promise: stock leaves out items it has none of', ...)` (also `it`), or in Rust
`// promise: ...` above the test's attribute. `scan` returns them as `promises`:
`{ file, line, from, promise }`, `from` being the piece owning the file. A title in a
comment or string, a skipped test and a test with an empty body state nothing. The
checker does not run the tests or judge whether one proves its title.

### Apply a proposal

Run `structure apply-proposal proposals/name.json` from the project root, or add
`--root ROOT`. The command applies the proposal's `table` JSON merge patch:
objects merge, arrays replace, and `null` deletes. It validates the resulting
table and scans the tracked code before writing it. Stage new
files first so the scan sees them. Findings exit 1 and leave the table unchanged;
invalid arguments or unreadable input exit 2. Commit the patch with its code and
ask the owner to land the branch with `--owner`.

### A row in its own folder

One file that every part must change is where agents working at the same time collide. So a folder may state its own row,
as `<folder>/part.json`: `name`, and the fields of a row but for `paths`, which is the folder itself. It may also state
the `artifacts`, `shapes`, `inputs`, `deliverables` and `exceptions` that are about this part alone. `structure.json` keeps
the rest. There is still one table: the two are joined before anything is checked, and stating one name twice is an error.

`structure split` moves every row of a table into its folder, except the row of the whole repository (`**`) and those of
parts under the table's `testPaths`. From then on `apply-proposal` and `record` write to the file a thing is stated in, and
a new part's row goes to its folder. A `part.json` under `testPaths` is a fixture and is not read. Crete's gate protects every `part.json` as it does
`structure.json`.

## Table reference

All root fields below are required except `launchFiles`, `folders` and `shapes`. Unknown fields fail throughout the schema,
except inside a piece's optional `meta` object.

| Field | Accepted value |
| --- | --- |
| `version` | Integer `1` |
| `pieceRoots` | Folder globs. Each matching tracked folder needs a piece at that folder or below it |
| `testPaths` | File globs that classify edges as test-phase by default |
| `contractRoots` | Nonempty list of permitted contract paths or globs |
| `artifacts` | Map of artifact names to `{ meaning, contract, kind?, type? }` |
| `inputs`, `deliverables` | Unique lists of declared artifact names |
| `pieces` | Map of piece names to rows |
| `exceptions` | List of exact exceptions described below |
| `launchFiles` | Optional list of repository-relative globs selecting JSON launch declarations; defaults to `[]` |
| `folders` | Optional map of a folder that holds parts to one line saying what it is; `.` is the whole project. The view and `crete_brief` show it |
| `shapes` | Optional map of type names to `{ field: type text }`: the approved [shapes](#data-shapes-and-databases) |

Artifact names match `^[a-z][a-z0-9-]*$`. Each meaning is a nonempty, single-line
string. A contract must be a tracked, existing, non-symlink file under
`contractRoots`. Its contents are not validated. The only optional artifact kind
is `"verdict"`.

Rows require `paths`, `kind`, `consumes`, `produces`, `imports`, `launches`,
`external`, and `readers`. `consumes` and `produces` are unique artifact-name
lists. `kind` is `runtime`, `check`, `harness`, or `verification`. The last three
are check kinds; they also require a unique `guards` list and a nonempty `command`
string. Runtime rows reject both fields. The checker records commands without
running or validating their shell syntax. A check row may also declare
`safe: true`: its command is free, offline and writes only temporary files, so a
tool may run it whenever its pieces change. Runtime rows reject `safe`.

A runtime row that is not `testOnly` may declare its own check, for tests that
live beside its code and own no folder:
`"check": { "command": "cargo test -p a", "safe": true }`. `command` is a
required nonempty single-line string; `safe` is an optional boolean with the
meaning it has on a check row. Unknown fields inside `check` fail, and check
rows reject it. The checker records the command without running it. The command
guards exactly that row. It changes no flow, liveness, ownership or permission
rule: the row stays a runtime piece that can be guarded, imported and consumed.

Optional row fields are `testPaths`, `testOnly`, `node`, `dynamic`, `meta`, `does`, `pure`, and `check`. `testOnly` is
boolean. `meta` is an opaque object and grants no permission. `does` is one line saying what the block turns its
inputs into; the drawing shows it. Empty lists are allowed except where stated otherwise.

`pure: true` (runtime rows only, not `testOnly`) declares a block that touches nothing but its pins
([docs/CHIP.md](../docs/CHIP.md)). The checker then requires: exactly one Rust library crate owned by the row, with
no program target, build script or procedural macro; `#![no_std]` (or `#![cfg_attr(not(test), no_std)]`) and
`#![forbid(unsafe_code)]` at the crate root; no `extern crate std`, `env!` or `option_env!` in runtime files; runtime
imports of pure rows only; and no runtime `external`, `external.programs`, `launches` or `dynamic`. The compiler then
refuses files, network, clock, environment, threads, output and foreign calls. A row of another language cannot be
pure.

Path and glob fields use repository-relative `/` separators. Absolute paths,
drive prefixes, backslashes, NUL, newlines, and `..` segments are rejected.
Globs use minimatch with dot paths included and with negation and comments
disabled. Ownership paths have the stricter whole-folder rule above.

### Permissions and phases

`imports` and `external` each require independent `runtime` and `test` lists.
Root and row `testPaths` select the default phase. `testOnly` does not change a
file's phase. Reader edges can override the phase.

`imports.runtime`, `imports.test`, and the single `launches` list accept:

- A piece name, allowing that target.
- `"*"`, allowing any owned target piece.
- `{ "piece": "name", "paths": ["target/public/**"] }`, allowing that piece only
  when the edge's `detail` matches a listed glob. The detail is normally the
  resolved path, or the package spelling for a Node package alias.

`launches` applies to both phases. Runtime imports into a `testOnly` piece fail
even with `"*"`. Own-piece imports and launches are omitted.

A piece whose runtime SQL touches a database table another piece creates uses that piece,
as an import does. Its row permits it in the optional `tables` list, by table
(`"ledger.sales"`) or for all of one piece's (`"ledger.*"`); anything else is a finding,
`file (runtime): table -> ledger [sales]`. When several pieces create a table of that name,
the permitted ones are meant. SQL is seen when one string holds the whole statement. Unowned or computed
edges cannot be permitted by `"*"`. `external` lists contain module-specifier
globs, not piece permissions. Here `*` has normal glob meaning and does not cross
`/`; `**` does. Valid Node built-ins, with or without `node:`, need no external permission; an
explicit `node.builtins` list can restrict them.

Program permissions use optional `external.programs: { "runtime": [], "test": [] }`.
When present, both phase lists are required. They use the same glob matching as
module lists. An absent map grants no programs. An undeclared program produces
`external-program` naming that program. Module permissions never grant program
permissions, and runtime permissions never grant test permissions.

A row may declare `dynamic: { "runtime": "reason", "test": "reason" }`, with
either phase omitted, but not both. Each reason must be a nonempty string. It permits only
`computed` edges within that station and phase. Inventory retains each such edge
with `status: "permitted-dynamic"` and `reason`; it does not remove it. Resolved
forbidden imports, launches, external dependencies, and unowned targets still
fail. A phase declaration with no computed edge is stale and fails. Exact
computed exceptions superseded by dynamic permission also become stale.

The drawing labels stations with unseen operations, including collapsed parent
folders. Test dynamism uses a dashed amber border. Runtime dynamism uses a solid
red border and takes visual precedence when a folder contains both phases.

### Closed flows and live stations

Every consumed artifact needs a producer or an input. Every produced artifact
needs a consumer or a deliverable. Every input needs a consumer, and every
deliverable needs a producer.

A runtime station must have a path from an input and a path to a deliverable.
This includes the draft root owning `**`. Give repository configuration its real
flow to the packages it configures; a guard alone does not make the root live.
This is graph reachability, not execution scheduling. Check kinds do not provide
runtime reachability. A check is live when it guards at least one live runtime
station. Guards cannot target missing, check-kind, or `testOnly` pieces.

A `testOnly` runtime station can reach delivery only through a verdict artifact
consumed by another station on a delivery path. Declaring its output a deliverable
alone does not make it live. Check kinds instead use guard liveness and may have
empty `produces` lists.

### Exact exceptions

A dependency exception requires `file`, `phase`, `kind`, `target`, `detail`, and a
nonempty `reason`. Optional `from` must match the source piece when supplied.
All matching fields use exact equality. Dependency kinds are `import`, `launch`,
`external`, `external-program`, `computed`, `invalid`, `unowned-import`, `unowned-launch`,
`untracked`, `relative-import`, and `package-subpath`.

`untracked` is an import or launch of a path inside the repository that is neither a
tracked file nor a folder holding one: generated output, an installed binary, a file
that exists only where a test later runs. Its code is never read, so its own
dependencies would otherwise pass silently. `target` is the path and `detail` is
`import` or `launch`; it always fails unless an exception gives the reason.

A dead-station exception is `{ "kind": "dead-station", "piece": "name",
"reason": "..." }`. It excuses only that station's liveness finding. Exceptions
do not waive schema, coverage, ownership, contract-file, or closed-flow failures.
An exception that matches no otherwise-forbidden edge or dead station fails as
stale. An empty reason is a schema error.

## Readers

### Node

The Node reader claims `.js`, `.mjs`, `.cjs`, `.ts`, `.mts`, `.cts`, `.jsx`, `.tsx`,
and `.json`. It excludes only the exact `package-lock.json` basename from JSON
parsing. Malformed claimed JSON produces `invalid`, which `dynamic` never permits. Source parse errors fail.

The reader uses one structural law for sensitive values. A reference whose origin
is `child_process`, `module`, `require`, `import.meta.resolve`,
`process.getBuiltinModule`, or a property of these is understood
only as the callee of a call the reader fully parses, or as a plain import or
require binding. Every other appearance is `computed` at the reference site.
Assignments, returns, storage, arguments, wrappers, aliases, spreads, and exports
follow this same rule. The reader does not follow the escaped value to later uses.
Parentheses and TypeScript `as`, `<T>`, `!`, and `satisfies` wrappers are unwrapped
before classification. They do not make an alias readable.

Dynamic `import` and `require` are sensitive callees. A literal or
constant-resolvable specifier produces an ordinary module edge. The result is
sensitive only when the imported module itself is sensitive, just as with a
static import. Ordinary load results may be awaited, passed to callbacks,
destructured, or used with `React.lazy` without becoming `computed`. A dynamic
import of a sensitive module remains a sensitive Promise until awaited. Its
`.then(...)` calls are `computed`, including calls through a plain binding.

Plain bindings include default, namespace, named, and import-equals declarations,
and direct load results bound to an identifier or flat object destructuring.
Awaited dynamic imports use the same binding rule. Reassigned or duplicate
bindings are unresolved. An ambiguous sensitive import is reported at its
binding declaration. Bare `process` and `import.meta` escapes are also computed;
ordinary properties such as `process.execPath` and `import.meta.url` are data.
Re-exports from `child_process`, `module`, and `process` are computed. Assigning
to `module.exports` is ordinary export syntax; its assigned value is still checked.

Readable load calls include `require`, `module.require`, `require.resolve`,
`import.meta.resolve`, `process.getBuiltinModule`, `process.mainModule.require`,
dynamic imports, and a direct
`createRequire` call whose base is the current file. Storing a `createRequire`
result is computed. The reader also reads static imports, re-exports, and nested
import types. Relative modules resolve against tracked source files, trying the
named path, code extensions, then directory index files. Literal strings,
constant references, templates, concatenations, URLs, and recognized Node path
and URL helpers can supply operands. Unresolvable loads are `computed`.
`module.isBuiltin` is a parsed query with no dependency edge. Other unmodeled
calls through sensitive references are computed. `require.resolve` with a second
argument is computed because its options can change the resolution base.
`import.meta.resolve` returns a string, not a module value.

Node globals `require`, `module`, `process`, `globalThis`, and `global` respect
enclosing value declarations. Type-only and ambient declarations do not shadow
these globals. Both `globalThis.process` and `global.process` resolve to `process`.
Other bindings still use file-wide lookup. The reader does not trace object,
callback, or re-export graphs.

Launches come from `child_process` `spawn`, `spawnSync`, `exec`, `execSync`,
`execFile`, `execFileSync`, and `fork`, including names bound by plain imports or requires.
JSON `command` and `driver` arrays or strings count only in files matched by `launchFiles`.
Other JSON remains data. Malformed claimed JSON still fails.
Unresolvable targets produce `computed`; resolved paths without an owner produce
`unowned-launch`.

A bare executable with no path separator is a PATH program and produces an
`external-program` edge. Arguments to ordinary programs do not affect that edge.
The reader does not inspect the host PATH. Executables directly under `/bin` or
`/usr/bin` also use their basename: these are standard system-program directories.
Other absolute executables keep their path identity, even when their basename
matches a known program.

The reader models a small set of command forms exactly. Unsupported syntax in a
launch position produces `computed`. Every independently resolvable operand still
produces its own edge, even when the same operation is computed. TypeScript
wrappers on launch options are unwrapped before reading those operands.

Interpreter families have separate flag tables:

| Family | Modeled flags |
| --- | --- |
| Node-like: `node`, `nodejs`, `tsx`, `ts-node` | Inline `-e`, `--eval`, `-p`, `--print`; preloads `--loader`, `--import`, `--require`, `-r`; value flags `--input-type`, `--conditions`, `--test-reporter`, `--test-name-pattern`, `--test-skip-pattern`, `--test-concurrency`, `--test-timeout`, `--test-reporter-destination`; switches `--test`, `--expose-gc`, `--expose-internals`, `--enable-source-maps`, `--no-warnings`, `--trace-warnings`, `--trace-uncaught`, `--no-deprecation`, `--experimental-strip-types`, `--version`, `-v`, `--help`, `-h`, `--check`, `--inspect`, `--inspect-brk` |
| Bun | Only `run <script>`, after `--quiet`, `--silent`, `--smol` |
| Deno | Only `run <script>`, after `--quiet`, `-q`, `--no-check`, or `--allow-read/write/net/env/run/ffi/sys` flags, individually spelled with optional `=value` |
| `python` with an optional numeric version | Inline `-c`; value flags `-W`, `-X`, `--check-hash-based-pycs`; combined single-letter switches from `bBdEiIOPqRsSuvVx` |
| `sh`, `bash`, `zsh` | Inline `-c`; value flags `-o`, `-O`; switches `--noprofile`, `--norc` and combined single-letter switches from `aefhkmnprtuvxBCEHPT` |

Value and inline flags accept `=value`. Node `-e`, `-p`, `-r`, Python `-c`,
`-W`, `-X`, and shell `-c` also accept attached values. Inline programs remain
computed, but parsing continues to recover later preloads. Their positional
arguments are not scripts. Preload flags are exclusive to Node-like interpreters.
Path preloads produce launch edges; module preloads produce import or external
edges. Unknown flags make subsequent positional operands ambiguous until `--`;
known preload flags remain independently readable. Shell `+` options are unknown
flags, never script operands. Unknown Bun/Deno subcommands remain computed and
never become scripts.

Ordinary interpreter modes select one script; subsequent arguments belong to that
script. Node `--test` checks every operand and is computed without explicit files.
`--` ends option parsing. `fork` checks `execPath` (default `node`), `execArgv`
(default empty), and its script independently. Unknown fork options are computed.
`process.execPath` uses the Node program identity.

`exec`, `execSync`, and shell-enabled launches accept only one simple command:
a program and literal arguments, optionally quoted, with no leading `VAR=value`
and none of `;&|<>$` plus backtick, backslash, `()*?~`, or newlines. Unsupported
command strings are computed. A non-literal shell option is computed even when a
simple command can be recovered. Explicit shell paths and PATH program names
are checked for `exec` and `execSync` as well as shell-enabled launches.
Whitespace-containing strings never become paths.
Shell `-c` bodies remain computed, including literal bodies.

Relative targets resolve from a statically resolved `cwd`. When no cwd is supplied,
`./x`, `../x` and a bare name resolve from the declaring file's directory, and so does
`a/x` when that directory holds it; otherwise `a/x` resolves from the scan root, where
processes start. This is the checker's convention, not a claim about an arbitrary
caller's process working directory.
Relative cwd strings resolve from the scan root; file-URL cwd values are accepted.
An unknown cwd makes only relative path targets computed. It does not obscure
PATH programs or absolute targets. `env`, `stdio`, `encoding`, `input`,
`maxBuffer`, and `timeout` never make a PATH launch computed. Unknown or spread
options are computed and retain PATH program edges but leave relative-target cwd
unresolved. Independently readable absolute targets and preloads remain checked
even when another argv operand is unknown.
Absolute paths under the scan root become repository paths. `${REPO}` in literal
strings and declared JSON commands denotes the scan root.

`package.json` is parsed once per reader visit. `dependencies`,
`optionalDependencies`, `peerDependencies`, `bundleDependencies`, and
`bundledDependencies` emit runtime edges. `devDependencies` emits test edges.
Array forms use their entries; object forms use their keys. Manifest names such
as `events` and `buffer` are npm dependencies, even when Node has same-named built-ins.

All `node` options are optional:

| Option | Rule |
| --- | --- |
| `names` | Unique package aliases. An alias must belong to exactly one piece |
| `builtins` | Optional allowlist of canonical `node:` specifier globs. An omitted list permits all valid built-ins; `[]` permits none |
| `noNestedModules` | A tracked nested `node_modules` under this piece fails Node setup |
| `exactPackageImports` | Package subpaths of registered aliases produce `package-subpath` findings |
| `noCrossPieceRelativeImports` | Relative cross-piece imports produce `relative-import` findings |
| `lexicalLoads` | Also inspect import/require text inside strings and comments; dynamic forms remain computed |
| `forbiddenText` | List of `{ paths, pattern }`. Matching source files reject JavaScript-regex matches; JSON is excluded |
| `manifest` | `{ paths, fields }` assertions on matching `package.json` files |

Each manifest field assertion is `"absent"`, `"empty"`, or a list of exact object
keys. `absent` rejects even `{}`. `empty` accepts absent fields or empty objects.
A key list compares the sorted keys, ignoring values; an absent field has no
keys. Arrays and non-object values fail these assertions. Missing boolean
options are false.

### Rust

The Rust reader claims `.rs` and `Cargo.toml`. It indexes tracked Cargo manifests,
workspace membership and dependencies, package/library names, local path
references, patches, and replacements. Unresolved workspace/path dependencies
and uncertain patch selection produce `computed`. Malformed manifests fail setup.
An `if let` chain and an open-ended range in a pattern, which Lezer Rust 1.0.3 rejects,
are read by blanking the operator it stops at. Any other Lezer error node adds an `invalid` finding. The reader continues through
the recovered tree and checks every recovered use, module, and include edge.
Only an exact `invalid` exception can excuse that finding; `dynamic` cannot.

Explicit `[lib] path`, `[[bin]] path`, `[[test]] path`, `[[example]] path`,
`[[bench]] path`, and string `package.build` values emit imports. Non-local target
paths are computed. Dev/build dependency declarations and test/example/bench/build
targets use phase `test`. Other declarations inherit the file's phase. Rust source
uses inherit their source file's phase, independently of the manifest declaration,
except inside test-only code.

Test-only code is an item that carries `#[cfg(test)]` or `#[cfg(all(test, ...))]`,
everything nested inside it, and a function that carries `#[test]`. Every edge
found there has phase `test`, whatever the file's phase. An inner `#![cfg(test)]`
makes its module or file test-only. A `cfg(any(...))` counts only when each of its
choices holds solely under test. No other `cfg` is evaluated: `cfg(not(test))`,
features and `cfg_attr` keep the file's phase. The body of an out-of-line
`#[cfg(test)] mod tests;` is another file. That file keeps its own phase, set by
`testPaths` or a test target. A file already in phase `test` stays `test`.

`Command::new(...)` starts a program when `Command` is `std::process::Command` or
`tokio::process::Command`: written in full, brought in by `use` (also through a
list, `use std::process;` then `process::Command`, a glob, or an `as` alias). A
string literal program gets the identity the Node reader gives it. A bare name is
an `external-program` edge. A program directly under `/bin` or `/usr/bin` uses its
basename. Another absolute path is a `launch` of that path, which no piece owns.
The reader does not know the repository root, so a relative path and every other
operand (a variable, `format!`, `env!`, a call) is `computed`, as is `Command::new`
used as a value.
Another type named `Command` is no launch. Names are looked up file-wide. When a
name is both such a `Command` and something else in the same file, its calls are
`computed`. A `Command` reached through a re-export of the project's own modules
is not followed.

Rust parsing covers module paths, crate references, re-exports, include macros,
and program launches. It does not expand macros, evaluate other `cfg` or features,
choose registry versions, or support Edition 2015 resolution. A missing edition, including a missing
inherited workspace edition, defaults to 2015. Uncertain supported forms are findings. Cargo
and project-specific Rust checks remain necessary.

### Python

Name `python` in a piece's `readers` to have its `.py` files read. Until then they are listed as `unread`, so a project
that upgrades is not refused for code it already had. No Python is run and no environment is looked at.

- **Imports** are found as Python would find them, from the file's folder, the folder above its package, the folders
  `sys.path.insert`, `append` and `extend` add in the file or its piece, each folder with a `pyproject.toml`,
  `setup.py` or `setup.cfg` and its `src`, and the root. A module found in the repository is an `import`; one inside a
  package of the repository that is not there is `untracked`; any other is `external`, by its first name. The standard
  library is neither. `importlib.import_module`, `__import__` and `runpy` count when their argument is a plain string or path.
- **Programs** started through `subprocess`, `os` or `asyncio` are `external-program`, and a script of the repository they
  run (`python x.py`, `python -m x`, `node x.mjs`) is a `launch`. Paths built from `__file__` with `os.path` or
  `pathlib`, and names assigned once, are followed within a file.
- **What is decided only while running** is `computed`: a program or a `sys.path` folder the source does not settle, and
  syntax the grammar does not know.
- **Functions** are listed with their signature and the first sentence of their docstring: those at the top of a module
  and the methods of its classes whose names do not start with `_`. Their types are not resolved, so a wire into or out of
  Python is never confirmed. Strings that hold SQL are read as in the other languages.

### Public pins and `does` markers

`scan` returns `pins` beside `edges`. A pin describes one public function signature:

```json
{
	"file": "dispatch/src/lib.rs",
	"from": "dispatch",
	"fn": "Queue::land",
	"owner": "Queue",
	"signature": "(&mut self, order: LandOrder) → JobTicket",
	"says": "Lands one order.",
	"takes": ["contracts::LandOrder"],
	"gives": ["contracts::JobTicket"]
}
```

`file` is the tracked source path. `from` is its owning piece, as for edges.
`fn` includes the public module path or class/type and method name. Methods also
have `owner`, the type name. `takes` and `gives` are deduplicated arrays of named
types, not parameter names. `signature` is the call as written, and `says` the first
sentence of the comment directly above it (`///` in Rust, JSDoc or `//` in TypeScript and
JavaScript), absent when there is none. `inner: true` marks a function only its own piece's
files use: the piece's `package.json` exports files or has an `index.*`, none of those
exports the function, and no other piece imports its file at runtime. Primitive types and unit returns add no named type.
Unresolved type text is listed in the pin's optional `unresolved: [type text, ...]`
array, deduplicated across inputs and outputs. It produces no dependency edge or
check finding. Dependencies are read separately and still fail when unresolved.
Only resolved input types can confirm a wire.

Rust pins include free `pub fn` declarations reachable through public modules or
`pub use`, inherent public methods on publicly reachable types, and methods in
impls of a local trait or a foreign trait for a local public type. A local trait
impl counts even when its receiver is foreign or generic. A foreign trait impl
for a foreign type does not count. `self` parameters do not contribute inputs.
Re-exported free functions retain their declaration file and use the exported
name. Types use `crate::module::Type`, with Cargo dependency aliases resolved to
the defining crate. References and standard `Box`, `Vec`, `Option`, and `Result`
wrappers expose their contents. Other generics retain their named type and named
arguments. Function and impl type parameters, including projections such as
`S::Error`, resolve through their inline and `where` bounds. Unbounded parameters
use `generic`. `Self` and `Self::X` resolve to the owning type's crate. A generic
receiver can also supply explicit associated-type definitions. Unresolvable names
within bounds remain listed in `unresolved`. Macro expansion and
conditional compilation remain outside the reader's model.

TypeScript and JavaScript pins cover functions exported from tracked `.ts`, `.tsx`, `.mts`, and
`.cts` modules, including declaration files, function-valued exports, overloads,
and re-exports. Exported classes contribute public methods, including static
methods. Private and protected methods are excluded. The TypeScript checker
resolves imports and re-exports against tracked source texts. Named types use
`piece::Type`, where the piece owns the declaring file. Explicit `this` parameters
are excluded. Arrays, promises, unions, and generic arguments expose their named
types. Types declared in TypeScript's `lib.*.d.ts` or listed in the reader's Node type inventory
use `builtin:` followed by the declaration's qualified name, such as
`builtin:AbortSignal`, `builtin:NodeJS.ProcessEnv`, `builtin:Promise`, or `builtin:Map`.
These markers have no piece owner, like Rust's `std::` types, and cannot confirm a
wire. A project declaration that shadows a platform name retains its project owner.
Type parameters resolve through their bounds or use `generic` when unbounded.
Exported JavaScript functions are pins too; their types come only from JSDoc, and
nothing is guessed for the rest. A function several files of one piece export is one pin.

The checker loads the standard libraries shipped with its TypeScript dependency
and recognizes Node type names from a bundled inventory generated from `@types/node`
26.6.6. It does not load installed declaration packages or project compiler configuration. Types unavailable in those libraries
or tracked sources are listed in the pin's `unresolved` array. No reader runs project code.

`scan.typeOwners` maps each resolved type name to an array of defining piece IDs.
External Rust types can appear in a pin without a local type owner.
The `generic` marker has no type owner and cannot confirm a wire.
`confirmedWires(table, result)`, exported from the package and `/flows`, returns
one `{ from, to, artifact, confirmed }` for every declared producer-consumer wire.
A wire is confirmed when its artifact names its `type`, a consumer pin takes that
type, and the producer is its unique defining piece or has a pin that gives it.
An artifact with no `type` is never confirmed, and neither is data handed over
another way (a trait the producer implements, a file, a message). Confirmation
does not prove a call or require reachability from outer pins.
The drawing continues to use its existing code-link rule.

Readers also return the block's description from a comment marker:

- Rust uses the first `//! does: <one line>` inner doc line at the crate root,
  including an explicit Cargo root path.
- TypeScript and JavaScript use `@does <one line>` in the first JSDoc block of
  the piece's entry file. The entry comes from root `package.json` exports,
  then `main` when exports has no root entry, else `index.*`. Export conditions
  can select multiple tracked entry files. Later JSDoc blocks do not count.

`scan.does` contains `{ file, from, does }` records. When a row and its code both
state `does`, their text must match exactly after marker whitespace is trimmed.
A mismatch reports the row and both values. Either declaration can be absent.
Markers require no published `crete` library.

### Data shapes and databases

The table can hold the approved shape of the project's data, and `check` then fails on any difference between it and
the code:

```json
"artifacts": { "land-order": { "meaning": "...", "contract": "contracts/src/lib.rs", "type": "contracts::LandOrder" } },
"shapes": { "contracts::LandOrder": { "faction": "u8", "area": "Region" }, "contracts::Region": { "...": "..." } },
"pieces": { "ledger": { "database": { "orders": { "id": "TEXT PRIMARY KEY", "state": "TEXT NOT NULL" } } } }
```

`structure record` writes all of it from the code as it is now and prints each shape it changed; landing that table is
the owner approving it. In a table that names no `type` yet, it names an artifact's itself when the artifact's contract
file defines exactly one type of its name (`run-request`: `RunRequest`); name the others by hand and record again. Name
the types that cross between parts, not a part's own state: every field recorded must then be recorded again to change. Without a `type` or a `database`
nothing is compared, and `draft --diff` names each piece that creates tables the table does not hold.

- **Types** are Rust structs, enums and aliases (`crate::module::Name`), TypeScript interfaces, aliases, enums and
  classes, and JavaScript's JSDoc typedefs (`piece::Name`, or `piece::file::Name` when two files of a piece define one
  name). `shapes` holds the artifact's type and every type of the repository its fields name, so a change inside a
  nested type is found too. A type that is not a record has the one field `=`; what a record adds by `extends` or `&`
  is its field `&`. Types are compared as text: a rename is a difference, a comment or a line break is not.
- **Database tables** come from `CREATE TABLE` and `ALTER TABLE` in runtime string literals and in `.sql` files, which
  are read in path order as migrations (up only). Nothing is run. Tables an ORM builds from code are not read.
- **A JSDoc typedef is what the author says.** The Rust and TypeScript compilers hold code to its types; plain
  JavaScript needs its own validators and tests for that.

`scan` returns every type as `shapes: { name: { file, fields, uses } }` and every database as
`databases: { piece: { table: { column: definition } } }`.

### Reader interface

`readers/index.mjs` registers trusted reader objects. Tables select their names;
there is no table-supplied executable plugin path. `scan(root, table, readers)`
can instead receive an explicit registry. A reader has this shape:

```js
{
	name: 'language',
	files: ['**/*.ext'],
	optional: true,                // optional: files of a piece that does not name the reader stay unread
	manifests: ['**/manifest.ext'], // optional
	setup(manifests, paths) {},    // optional
	edges(file, text) { return [{ kind: 'import', to: 'src/target.ext' }]; },
	pins(file, text) { return [{ fn: 'run', takes: [], gives: [] }]; }, // optional
	does(file, text) { return 'turns input into output'; }, // optional
	typeDefinitions() { return new Map([['crate::Type', 'src/type.ext']]); }, // optional
	shapes() { return new Map([['crate::Type', { file: 'src/type.ext', fields: { id: 'u8' }, uses: [] }]]); }, // optional
	sql(file, text) { return ['CREATE TABLE t (id INTEGER)']; }, // optional: texts holding SQL
	data: ['**/manifest.ext'], // optional: supported files that hold no code
	inside() { return (file, text) => ({ declares: [{ name: 'run', kind: 'function', line: 1, lines: 4 }], texts: [{ text: 'a string', line: 2 }], uses: ['src/other.ext'] }); } // optional; `uses` only when the reader resolves use between files itself
}
```

Setup runs once per active reader per scan. It receives matching tracked texts as
`{ file, text }` and all readable tracked paths. A setup failure is a finding and
prevents that reader's file calls; other readers continue. Readers must use the
supplied texts and paths without reading project files or running project code.

Edges use `to` and `kind`; optional `phase` is `runtime` or `test`, and optional
`detail` is preserved. `import` denotes a repository path, `external` a module
specifier, `external-program` a program name, and `launch` an executable path. A bare unqualified import with no
tracked path or detail is treated as external. Reader diagnostic kinds from the
exception list are also accepted and use the same permission and exception rules. Duplicate
normalized edges are removed.

The built-in Node and Python readers are constructed by `createNodeReader(context)` and
`createPythonReader(context)`; Rust exports an object. Registry context provides the root path, folders, pieces,
owner lookup, ignored nested module paths, and `launchFiles`. These are scan data, not permission
to perform filesystem I/O. Neither reader is exported as a package subpath.

## Library and verification

```js
import { scan, validateTable, checkFlows, confirmedWires, compare, reached, record, shapeFindings, view, draw, diagramBlock, checkDiagram } from '@crete/structure';
```

The same functions are available from `/scan`, `/schema`, `/flows`, and `/draw`.
`validateTable(table)` returns shape problems without filesystem access.
`checkFlows(root, table)` validates first and returns `{ problems, dead }`, where
`dead` contains `{ piece, reason }`. `scan` applies exceptions and returns
`{ files, directories, edges, pins, typeOwners, shapes, databases, does, problems, outsideCoverage }`. Each normalized edge
has `{ file, from, phase, kind, target, detail }`. Permitted computed edges also
have `status: "permitted-dynamic"` and the declaration's `reason`. Callers should check `problems`
for emptiness; diagnostic wording is not a structured API.

`npm test` runs the package tests, including the repository-policy check and an
offline packed-install test through the installed bin symlink. `npm run selftest`
runs the disposable rule checks. Both must exit 0 for a release to be ready.
