# Changelog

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
