# Changelog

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
