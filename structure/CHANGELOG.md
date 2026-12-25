# Changelog

## 1.7.0 (2026-12-25)

Upgrading: nothing to change. To put Python on the map, name `python` in the `readers` of each part that has some, then
add what `check` reports it uses.

- A plan shown in the view stands out: everything it does not add goes faint, its new wires say what they carry, and the
  panel lists that data in the table's own words, with who gives and who takes it.
- Python is read: a part that names `python` in its `readers` has its imports, the programs and scripts it starts, its
  functions with their docstrings and its SQL on the map. Until a part names it, its Python stays `unread`, so upgrading
  breaks nothing. `draft` names it, and finds a station by its `pyproject.toml`.
- `structure gaps` and `check` count the permissions no code uses (`unused`), which only `draft --diff` listed. Crete's
  gate does not refuse them.
- `check` counts the files git neither tracks nor ignores (`stray`), as `gaps` does.

## 1.6.1 (2026-12-24)

- `structure split` leaves the rows of parts under `testPaths` in `structure.json`. It moved them to a `part.json` there,
  which is never read, so those parts left the map.
- A part whose readers read no JSON, such as a Rust one, may keep its row in its folder. `check` refused its `part.json`.
- `structure record` names artifact types by itself only in a table that names none, so recording one changed field no
  longer brings in others. A new shape goes to the folder of the part that defines it, also when the part is named by its path.

## 1.6.0 (2026-12-24)

Upgrading: an arrow turns solid only when its artifact names its `type`, so a table that names none shows every one as
declared. `structure record` names the types it can tell; name the rest by hand.

- A wire is confirmed only when its artifact names its `type`, the consumer takes that type and the producer defines or
  returns it. Before, taking any type from a `contracts` block confirmed every wire into a piece. An artifact with no
  `type` now shows as declared, not proven.
- `structure descriptions` (`crete_descriptions` for agents, ⚠ in the view) lists the parts that changed much since
  their one-line description was written, with what changed.
- The table may say what a folder of several parts, or the whole project (`.`), is: `folders`. The view shows it on the
  folder's box in place of the list of its parts.
- The view draws outside inputs, and deliverables, that touch the same boxes as one, so a large page opens larger.

## 1.5.0 (2026-12-24)

Upgrading: a project whose SQL touches another piece's tables must now say so in `tables` (`draft` fills it in).
Crete's gate now refuses a change that adds a gap or drops a promise, unless the owner lands it.

- `crete-workspace land` checks landings side by side, each on top of the one ahead in line, and moves main in order.
- Two changes that touch different files of a part that only holds tests no longer count as changing the same part: `land`
  merges them and the gate checks the result.
- A folder may keep its own row, in `<folder>/part.json`, so agents in different parts no longer meet in one file.
  Every command, Crete's gate and the view read `structure.json` with those rows joined in (`readTable`). `structure split`
  moves every row of an existing table to its folder; a project that keeps one file needs no change.
- `structure gaps` holds every file against the table and lists what does not fit, left-over
  files among it, in the order to clean up, also for a project with no `structure.json` yet.
  `check` prints the totals, agents read it as `crete_gaps`, and Crete's gate refuses a change
  that adds any without the owner.
- `crete_brief` gives agents the whole project on one short page, also with no `structure.json`:
  what each part does, takes, gives, stores and uses, and which branch is changing it now.
- Agents and the owner see where data is kept outside SQL: files, folders and the browser's
  storage that code puts data in and takes it out of again (`scan`'s `stores()`, and `stores` in
  `crete_brief`, `crete_map`, `crete_api` and `crete_page`), with the other parts that fill or
  read each. The view draws such a part as one that keeps data.
- A test titled `promise: <rule>` (in Rust, `// promise: <rule>` above it) states a rule its piece
  must keep. `scan` returns them as `promises`, `crete_api` lists a station's and `crete_map`
  counts them. Crete's gate refuses a change that drops or rewords one without the owner.
- A piece whose SQL reads or writes another piece's database table now needs it in its row's
  `tables` list: until it is there, `check` reports `table -> piece [name]`. `draft` fills the
  list in and `draft --diff` reports entries no code uses. The drawing shows it as a `database` link.
- `crete_roads` (and `GET /roads`) gives agents every connection between stations: the data that
  passes, the code and database tables used, and a summary of how modular the project is.
- `crete_map` gives the number of a station's `functions` instead of every signature (`pins`),
  which made it too long to read on a large project; `crete_api` lists them.
- The MCP server scans the code again only when a tracked file or the table changed.
- Agents can see inside a station: `crete_inside` (and `GET /inside`) lists its files, how they
  use each other and other stations, the largest functions, the database tables each touches and
  how often each changed, all read from the code and git. `crete_map` gives each station's size.
- The table can hold the approved shape of the project's data: the fields of each artifact's
  type and of every type inside it (`shapes`), and the columns of each database table a piece
  creates (`database`). `check` fails on any difference from the code, `structure record`
  fills them in from it, and a proposal can plan one. Tables that hold none are checked as before.
- In the view, following a piece of data shows its fields and whether they match the design; a
  part that creates database tables shows them and is drawn as one that keeps data. Agents get
  the same from the MCP tool `crete_data` and `crete_api`.
- The view runs a check with the gate's plain environment instead of its own terminal's, and
  takes in the results a landing stores while it runs.

## 1.4.1 (2026-12-21)

- The Rust reader reads chained `if let` conditions and open-ended ranges in patterns,
  which its grammar rejects. An exception that excused such a file is now stale: delete it.
- A launched path written from the repository's root (`tests/run.ts`, no `cwd`) is read
  from there when the declaring file's folder does not hold it.
- A relative import with a bundler query (`./kit.glb?url`) is an import of the file itself.

## 1.4.0 (2026-12-21)

- Clicking a box in the view, or a part listed in a folder's box, shows its API: every
  function other code can call, with its call and what its author says it does, and
  apart from them the ones only its own files use. Agents get the same from
  `/api?piece=NAME` and the MCP tool `crete_api`. `/page` boxes name their `piece`
  instead of carrying `pins`.
- Pins carry `signature`, `says` and `inner`, and exported JavaScript functions are pins.
  A function several files of one piece export is one pin.
- A page is drawn top to bottom when that is clearly easier to read than left to right,
  and the key moved into the side panel.
- In a governed repository `crete-workspace` keeps a git hook in the checkout that refuses
  every move of `main` but a landing or a pull of what `origin/main` already holds.
- The view unfolds a folder in place: double-clicking it draws a frame around the
  folders one step below it, each a box saying what it does, wired to the rest of
  the page. `/page` and `crete_page` take `expand`; boxes carry `expanded`,
  `parent` and, for a folder of several blocks, `parts`. A key says
  what each fill, outline, shape and line means; a part that keeps data is an
  ellipse and a check a diamond.
- A runtime row may declare its own check, `"check": { "command": "...", "safe": true }`,
  for tests that live beside its code. It guards exactly that row and changes no
  other rule. The view lists it among the box's checks, named by the piece, and
  measures it like a check row's command. The gate runs it when a changed path is
  owned by that piece.
- `crete-workspace land` brings main into the branch itself when main moved on and
  the two sides changed different pieces; the gate checks that merge. Two changes to
  one piece, the table or the rulebook are refused by name. `land` waits its turn
  while another landing holds the gate, and starts again when main moved during its
  checks. The gate exports `touchedPieces`.
- Rust edges inside test-only code have phase `test`: an item carrying `#[cfg(test)]`
  or `#[cfg(all(test, ...))]`, everything nested in it, and `#[test]` functions. A
  crate used only by tests no longer needs a runtime permission. Other `cfg` is not
  evaluated. An out-of-line `#[cfg(test)] mod tests;` file keeps its own phase.
- The Rust reader reads the programs that `std::process::Command::new` and
  `tokio::process::Command::new` start, with the Node reader's program identities.
  An operand it cannot read is `computed`. A project whose Rust code starts
  programs must now declare them in `external.programs`.

## 1.3.0 (2026-12-21)

The kit release: the gate, the workspace CLI (`crete-workspace`), the gate-facing protocol, the agent skill and the method documents are public beside the checker, adoptable from a clone of this repository alone.

- Readers extract public Rust and TypeScript function and method pins. `scan`
  returns `pins` with owning files and pieces, named input and output types, and
  method owners. Unresolved signature types are listed on the pin as
  `unresolved: [type text, ...]`, with no dependency edges or check findings.
  Dependencies remain checked separately. Only resolved input types confirm wires.
- Generic parameters and their projections resolve through their bounds or use
  `generic` when unbounded. Rust `Self` and `Self::X` resolve through the owning type.
- TypeScript platform declarations from `lib.*.d.ts` and a bundled inventory of
  `@types/node` names resolve to markers such as `builtin:AbortSignal` and
  `builtin:NodeJS.ProcessEnv`. Builtin markers have no piece owner.
- `confirmedWires(table, result)` reports whether each declared wire has a
  consumer pin taking a type from its producer or a contracts block.
- Rust crate-root `//! does:` and entry-file JSDoc `@does` markers populate
  `scan.does`. `check` reports a row when its marker disagrees with table `does`.

- `structure draft [ROOT]` prints a first table read from the code (one station per
  Rust crate or named npm package, every link the code makes as a permission); it
  never writes `structure.json`. `structure draft --diff` lists what the code and an
  existing table disagree on, using the same scan as `check`.
- The whole map for agents: `GET /map` on the view, and an MCP server
  (`node view/mcp.mjs [ROOT]`, or `--print TOOL` for one call) with `crete_map`,
  `crete_page`, `crete_check` and `crete_diff`. Every station with its kind, data in
  and out, uses, checks and last measured results.

## 1.2.1

- An import or launch of a path inside the repository that git does not track
  (generated output, installed binaries) is reported as `untracked` instead of
  passing as an ordinary edge; its code is never read. It needs an exception
  with a reason.

## 1.2.0

- The live view ships with the package: `node view/server.mjs [ROOT] [--port N]`
  serves one page per folder, coloured by each check's measured result, with the
  same pages as JSON for agents (`GET /page?folder=`). See `view/README.md`.
- A read from the global object whose key cannot be worked out is reported
  `computed` instead of passing silently.
- A space in the repository's path no longer turns a resolvable launch into
  `computed`; a space in the launched path itself still does.
- The package ships `purity.mjs`; 1.1.0's tarball could not have carried the
  purity check.
- Check rows accept an optional boolean `safe`, declaring that their command may
  be run at any time. `view(table, inventory, options)` returns the folder view
  the drawing renders; its `neighbours` option adds outside pieces connected to a
  focused subtree.
- Rows accept `does`, one line saying what the block turns its inputs into, and
  `pure: true`, a Rust block that touches nothing but its pins: a `#![no_std]`
  library forbidding unsafe code, with no build script, program target,
  procedural macro, `extern crate std`, `env!` or `option_env!`, importing only
  pure rows and nothing outside the repository.

## 1.1.0

- Sensitive dynamic imports remain Promises until awaited. Process re-exports
  are computed. Node globals respect enclosing value declarations and ignore
  type-only declarations. `global.process` and `process.mainModule` are recognized.
- Resolver options are computed, and `import.meta.resolve` returns a string.
  TypeScript wrappers on launch options retain resolved targets. Ordinary
  CommonJS export assignments and non-sensitive import-equals exports are allowed.

- Replaced sensitive-value alias tracing with a reference-site law. Only fully
  parsed callees and plain import/require bindings are understood; other uses
  are computed. TypeScript wrappers unwrap before classification. Finished
  origin results are memoized separately from active cycle detection.
- `exec` and `execSync` check shell options. Unknown options retain independently
  readable argv operands, and shell `+` flags are computed rather than scripts.
- Rust macro paths after `>`, `>>`, and token groups are read without treating
  nested turbofish associated calls as crate references.
- Refreshed the factory diagram and added release checks for incorrect README
  versions, the packed review suite, and exact package exports and scripts.

- JSON and Rust parse failures are `invalid`; `dynamic` never permits them. Rust
  recovery keeps checking resolved use, module, and include edges.
- Launch parsing follows explicit command forms and per-family flag tables.
  Unsupported forms are computed; independent resolved operands remain checked.
  Shell composition and environment prefixes are computed. Fork options, trailing
  Node preloads, and every explicit Node test file count. Bun and Deno model only
  `run <script>`. Whitespace-containing strings never become paths.
- Module bindings cover import-equals, default-as imports, constant dynamic
  imports, nested import types, bracket resolvers, and destructuring reassignments.
  Sensitive references outside the parsed-call and plain-binding forms are
  computed at their source site.
  `process.getBuiltinModule` follows the built-in allowlist.
- Invalid path helper inputs do not abort later imports. Empty dynamic maps fail,
  inherited Rust editions default correctly, and scan shares its validated table
  and tracked-file snapshot with flow checks.
- The public publisher checks the README's package version. Its `--dry-run` mode
  checks the projected version contract and personal data without publishing.

- PATH launches use separate per-phase `external.programs` permissions. Ordinary
  arguments and process options do not hide program dependencies. `/bin` and
  `/usr/bin` executables use program names; other absolute paths remain paths.
- Interpreters record their program, scripts, and static preloads. Inline programs
  and unresolved script or preload paths remain computed.
- Stations can declare phase-specific `dynamic` reasons. Computed inventory stays
  visible as `permitted-dynamic`; unused declarations fail. Drawings distinguish
  runtime dynamism from test dynamism. Resolved forbidden edges still fail.
- JSON command arrays and strings require explicit top-level `launchFiles` globs. The default
  reads no JSON commands as launches.
- `check`, `scan`, `inventory`, and `draw` accept `--table FILE` for alternate policy
  without changing the governed repository.

- The installed bin executes through npm's symlink. Bad commands exit 2 and
  dependency findings exit 1.
- Launches require launch operations. Arbitrary path strings no longer create
  edges. Unresolved arguments, ambiguous or reassigned bindings, unowned targets,
  PATH executables, and module resolver calls can now produce findings.
- All reader-claimed tracked files require one owner. Malformed JSON and Rust
  recovery errors are findings. Cargo target paths and dev/build phases count.
- Runtime rows reject `guards` and `command`. Package aliases are unique across
  pieces. Contracts must be tracked non-symlink files. Exception `from` now matches.
- Readers supply phases and language diagnostics. Both repository tables expose
  the core, readers, and test station separately. Bare Node built-ins are recognized.
- Removed the legacy table adapter, standalone scan/draw/selftest commands,
  exported CLI `main`, `inventory --json`, `/readers/node` export, and broken
  `inventory`, `check`, and `draw` npm scripts. Neither reader has a public subpath.
  All seven existing `node.*` options remain. The new `node.builtins` allowlist
  enforces the reader filesystem/process boundary through parsed loads. Use `structure` or `node cli.mjs` for commands.
