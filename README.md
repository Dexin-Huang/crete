# Crete

Crete governs agent work with one checked graph (`structure.json`), fixed checks (`.crete/rulebook.json`), owner-only rule changes, and a gate that lands commits on `main`. Read [the method](docs/METHOD.md), [the threat model](docs/THREAT-MODEL.md), and [the agent skill](skills/crete/SKILL.md).

The kit contains `@crete/structure`, `@crete/protocol`, `@crete/gate`, and `@crete/workspace`. The [workspace CLI reference](packages/workspace/README.md) lists every subcommand and flag. Install from a pinned clone; no registry publication is required. Node >=22.19, npm, Git, and a POSIX shell are required. Rust checks require an installed Cargo toolchain. The kit's own `npm test` needs Rust nightly as the default toolchain: one test holds the Rust reader to the compiler's rustdoc JSON. With `env -i` or a different `HOME`, set `RUSTUP_HOME` and `CARGO_HOME` to the real toolchain homes before running checks, or put the installed toolchain's direct `bin` directory on `PATH`. The gate forwards those two variables when set. Host checks run trusted commands; this CLI does not confine agents in containers.

## See your code as a chip

```sh
node "$CRETE/structure/view/server.mjs" "$PROJECT"    # then open http://127.0.0.1:4180/
```

The map is read from the table and the code, never drawn by hand, and follows `main` live. Each box is a folder: data comes in, the box transforms it, data goes out. Click a box for its API, every function other code can call and what its author says it does. Double-click a folder to see inside it. Green passed its checks, red failed one, grey is not measured yet. It needs a `structure.json`, which the next section drafts for you, and network access for the drawing libraries. Agents read the same map over MCP (`node "$CRETE/structure/view/mcp.mjs" "$PROJECT"`); see [the view](structure/view/README.md).

Two commands work on any Rust, TypeScript, JavaScript or Python repository, before it has a `structure.json`:

```sh
node "$CRETE/structure/view/mcp.mjs" "$PROJECT" --print crete_brief    # the whole project on one short page, for an agent
node "$CRETE/structure/cli.mjs" gaps "$PROJECT"                         # what does not fit or looks left over, in the order to clean up
```

## Adopt Crete in a repository

Inputs: `CRETE_TAG` is a published tag containing this README, `CRETE` is an absolute path for its clone, and `PROJECT` is an absolute path to your existing project clone. Configure your Git commit identity first. Earlier tags that contain only the checker cannot run this workflow.

<!-- kit:install -->
```sh
: "${CRETE_TAG:?Set CRETE_TAG to the kit release tag}"
: "${CRETE:?Set CRETE to an absolute kit clone path outside PROJECT}"
: "${PROJECT:?Set PROJECT to an absolute project clone path}"
git clone --branch "$CRETE_TAG" --depth 1 https://github.com/Dexin-Huang/crete.git "$CRETE"
(cd "$CRETE" && npm ci --no-audit --no-fund)
export PATH="$CRETE/node_modules/.bin:$PATH"
export CRETE_HOME="${CRETE_HOME:-$HOME/.local/state/crete}"
cd "$PROJECT"
git switch main
test -z "$(git status --porcelain)"
```

Start with your existing code and tests committed on `main`, with a clean working tree. The example below assumes Node packages at `packages/core` and `packages/util`, each with `src/index.mjs` and `test/index.mjs`, and a Cargo workspace at `rust/Cargo.toml` with `core-rust` and `util-rust` crates. Adapt the check commands and artifact flows to the packages already in your repository. Do not replace existing source or manifests to match the example.

Create a setup workspace and draft its table from the tracked files:

<!-- kit:setup -->
```sh
SETUP=$(crete-workspace add adopt)
cd "$SETUP"
structure draft . > structure.json
```

Draft creates a root part owning `**` for files outside more specific package or crate parts, including repository metadata and shared files. This starting boundary is meant to be narrowed: split meaningful folders into their own parts and reduce the root part's responsibilities and permissions. More specific parts take ownership of their files. The root is a runtime part and needs its own input-to-deliverable path; a check guarding it is not enough. Below it turns project configuration into the build configuration consumed by each package. Review that flow for your project rather than adding a dead-station exception.

Draft discovers ownership and observed dependencies. Review its permissions and supply the intended artifact flows. Here the Node packages `core` and `util` and Rust crates `core-rust` and `util-rust` take requests and produce answers. Adapt these names, paths, and commands to your project.

Each check is a station with `guards` naming the parts it checks. The rulebook's `structureChecks` selects the structure check and the guards of touched parts. Use one test command per package or crate: a workspace-wide positive total can hide a package with no tests. Each command below requires a positive passing-test count as well as exit zero. The gate also refuses Node's empty-run output.

<!-- kit:rules -->
```sh
node --input-type=module <<'JS'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
const table = JSON.parse(readFileSync('structure.json', 'utf8'));
table.artifacts = {
  project: { meaning: 'The owner supplies project configuration', contract: 'structure.json' },
  build: { meaning: 'Root manifests configure the packages', contract: 'structure.json' },
  request: { meaning: 'A request for the example answer', contract: 'structure.json' },
  answer: { meaning: 'The answer computed by either implementation', contract: 'structure.json' }
};
table.inputs = ['request', 'project'];
table.deliverables = ['answer'];
const parts = Object.keys(table.pieces);
for (const piece of Object.values(table.pieces)) {
  const root = piece.paths[0] === '**';
  piece.consumes = root ? ['project'] : ['request', 'build'];
  piece.produces = root ? ['build'] : ['answer'];
}
function check(name, guards, command) {
  mkdirSync(`checks/${name}`, { recursive: true });
  writeFileSync(`checks/${name}/run.sh`, command + "\n");
  table.pieces[name] = {
    paths: [`checks/${name}/**`], kind: 'check', guards, command: `sh checks/${name}/run.sh`,
    consumes: [], produces: [], imports: { runtime: [], test: [] }, launches: [],
    external: { runtime: [], test: [] }, readers: []
  };
}
check('check-layout', parts, 'structure check .');
for (const name of ['core', 'util']) {
  check(`check-${name}`, [name],
    `output=$(node --test --test-reporter=tap packages/${name}/test/*.mjs 2>&1); status=$?; printf '%s\\n' "$output"; test "$status" -eq 0 && printf '%s\\n' "$output" | grep -Eq '^# pass [1-9][0-9]*$'`);
  check(`check-${name}-rust`, [`${name}-rust`],
    `output=$(cargo test --offline --manifest-path rust/Cargo.toml --package ${name}-rust --lib 2>&1); status=$?; printf '%s\\n' "$output"; test "$status" -eq 0 && printf '%s\\n' "$output" | grep -Eq '^test result: ok[.] [1-9][0-9]* passed'`);
}
writeFileSync('structure.json', JSON.stringify(table, null, 2) + '\n');
JS
mkdir -p .crete
cat > .crete/rulebook.json <<'JSON'
{
  "version": 1,
  "checks": [],
  "structureChecks": { "check": "check-layout", "timeoutMs": 60000 },
  "tests": { "paths": ["**/test/**", "**/*.test.mjs"] },
  "protected": ["**/package.json", "**/Cargo.toml", "**/Cargo.lock", "checks/**"]
}
JSON
git add -- structure.json .crete/rulebook.json checks
structure check .
git commit -m "Adopt owner-approved graph and rules"
crete-workspace owner init --key-file "$CRETE_HOME/gate/owner.key"
```

The `tests` guard also counts definition lines across every changed file, including inline Rust tests. A net decrease is refused unless the owner's rulebook allows `delete`; moving definitions between files does not reduce the total. `tests.definitions` can replace the default Rust and Node patterns. See the [rulebook format](packages/gate/README.md#the-rulebook).

This first owner landing adds only governance files: the table, rulebook, and check scripts. It leaves the existing implementation and tests in place. Each check station owns its script under `checks/`; those scripts are protected along with package manifests.

`CRETE_OWNER_KEY_COMMAND` works on every platform, including macOS, and takes precedence over Keychain. Set it to a trusted shell command whose stdout is the key. The key is any non-empty string; `openssl rand -hex 32` is recommended when generating one yourself. Command output is trimmed, so a trailing newline is fine. A set-but-empty command, failed command, or empty key refuses without reading Keychain.

`owner init` writes owner state under `CRETE_HOME` and does not depend on the current directory.

For agents and CI on every platform, the owner uses `crete-workspace owner init --key-file <path>`. It creates a new key file with mode `0600`, refuses to overwrite a file, registers the key hash, and prints the exact `export CRETE_OWNER_KEY_COMMAND=...` line. Copy that line into the owner or trusted CI session. The setup above uses `$CRETE_HOME/gate/owner.key`, so its owner session can use:

```sh
export CRETE_OWNER_KEY_COMMAND='cat "$CRETE_HOME/gate/owner.key"'
```

For a person on macOS, `owner init` without options defaults to Keychain when no key command is configured. A configured key command registers its existing key instead. Initializing again refuses; use the existing key. Job agents never read, print, store, or set the key or its command. When a change needs the owner, the agent runs `land <branch> --owner`, which asks the owner to approve through the source the owner configured; with none available it refuses, and the agent asks the owner. The following owner act runs the first rulebook on the setup candidate before landing:

<!-- kit:owner-land -->
```sh
cd "$PROJECT"
crete-workspace land adopt --owner
```

After adoption, the existing package and crate parts in this example stay `unmeasured` on the map until a landing first touches them.

Make an ordinary change in a fresh workspace:

<!-- kit:ordinary -->
```sh
cd "$PROJECT"
WORK=$(crete-workspace add first-change)
cd "$WORK"
printf 'export const answer = () => 6 * 7;\n' > packages/core/src/index.mjs
cat > rust/core/src/lib.rs <<'RS'
pub fn answer() -> u32 { 6 * 7 }
#[test]
fn gives_answer() { assert_eq!(answer(), 42); }
RS
git add -- packages/core/src/index.mjs rust/core/src/lib.rs
git commit -m "Compute the answer"
structure check .
cd "$PROJECT"
crete-workspace land first-change
node "$CRETE/structure/view/mcp.mjs" . --print crete_map
```

The gate runs the required checks, removes the landed workspace, and saves the executed guards for the map. The touched parts `core` and `core-rust` must each show their layout check and test check as `passed`, with `stale: false`.

To add a package, the job agent prepares its code and a proposal without the owner key. This example adds `cli` using the existing `util` package:

<!-- kit:proposal -->
```sh
cd "$PROJECT"
WORK=$(crete-workspace add add-cli)
cd "$WORK"
node --input-type=module <<'JS'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
for (const dir of ['packages/cli/src', 'packages/cli/test', 'checks/check-cli', 'proposals']) mkdirSync(dir, { recursive: true });
writeFileSync('packages/cli/package.json', JSON.stringify({ name: 'cli', private: true, type: 'module' }) + '\n');
writeFileSync('packages/cli/src/index.mjs', "export { answer } from '../../util/src/index.mjs';\n");
writeFileSync('packages/cli/test/index.mjs', "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\nimport { answer } from '../src/index.mjs';\ntest('cli answer', () => assert.equal(answer(), 42));\n");
writeFileSync('checks/check-cli/run.sh', `output=$(node --test --test-reporter=tap packages/cli/test/*.mjs 2>&1); status=$?; printf '%s\\n' "$output"; test "$status" -eq 0 && printf '%s\\n' "$output" | grep -Eq '^# pass [1-9][0-9]*$'\n`);
const table = JSON.parse(readFileSync('structure.json', 'utf8'));
const row = { imports: { runtime: [], test: [] }, launches: [], external: { runtime: [], test: [] }, readers: [] };
const proposal = {
  why: 'Expose the existing util answer through a CLI package', checks: ['check-cli'],
  table: { pieces: {
    cli: { ...row, paths: ['packages/cli/**'], kind: 'runtime', consumes: ['request', 'build'], produces: ['answer'], imports: { runtime: ['util'], test: [] }, readers: ['node'], node: { names: ['cli'] } },
    'check-cli': { ...row, paths: ['checks/check-cli/**'], kind: 'check', guards: ['cli'], command: 'sh checks/check-cli/run.sh', consumes: [], produces: [] },
    'check-layout': { guards: [...table.pieces['check-layout'].guards, 'cli'] }
  } }
};
writeFileSync('proposals/cli.json', JSON.stringify(proposal, null, 2) + '\n');
JS
git add -- packages/cli checks/check-cli proposals/cli.json
structure apply-proposal proposals/cli.json
git add -- structure.json
git commit -m "Add CLI package through its proposal"
```

For a Rust variant, add `rust/cli/Cargo.toml` and `rust/cli/src/lib.rs` with an inline test. Add `"cli"` to `members` in the workspace-root `Cargo.toml` (`rust/Cargo.toml` here) and regenerate `rust/Cargo.lock` with `cargo generate-lockfile --offline --manifest-path rust/Cargo.toml`. Commit the workspace-root `Cargo.toml` and `Cargo.lock` changes with the new crate. In the proposal, use `paths: ["rust/cli/**"]`, `readers: ["rust"]`, and the crate's declared imports. Give it a `check-cli-rust` station guarding the new part, add the part to `check-layout.guards`, and use this `checks/check-cli-rust/run.sh` for a crate named `cli-rust`:

```sh
output=$(cargo test --offline --manifest-path rust/Cargo.toml --package cli-rust --lib 2>&1); status=$?
printf '%s\n' "$output"
test "$status" -eq 0 && printf '%s\n' "$output" | grep -Eq '^test result: ok[.] [1-9][0-9]* passed'
```

Stage the manifests, lockfile, crate source, check script, and proposal before `structure apply-proposal`: `git add -- rust/Cargo.toml rust/Cargo.lock rust/cli checks/check-cli-rust proposals/cli-rust.json`. Apply `proposals/cli-rust.json`, stage `structure.json`, and commit as above. The owner landing must run `check-cli-rust` in that same landing.

The agent asks the owner to run this from the owner's session:

<!-- kit:proposal-land -->
```sh
cd "$PROJECT"
crete-workspace land add-cli --owner
```

The Node variant must print `check-cli: passed (1 test)`; the Rust variant must print `check-cli-rust: passed (1 test)`. Guard selection uses both the base and candidate tables, so the new part is tested immediately. Keep the proposal file for the owner to retire. To preserve and drop unfinished work:

<!-- kit:drop -->
```sh
cd "$PROJECT"
WORK=$(crete-workspace add parked)
cd "$WORK"
printf 'An unfinished idea\n' > idea.txt
git add -- idea.txt
git commit -m "Keep an unfinished idea"
cd "$PROJECT"
crete-workspace drop parked
git show --stat kept/parked
```

Every command must exit zero. `structure check` prints findings and exits nonzero for a graph violation. "Tracked files outside dependency coverage" means no enabled language reader checks those files' imports or launches; `structure inventory .` lists their paths. `land` prints each check station's name, result and count, the landed commit, and an audit command. When main moved on and the two sides changed different parts, `land` merges main into the branch before the gate checks it; when both changed one part, it refuses, names the part, and leaves `git pull --no-rebase origin main` and the settling to you. Refusal summaries also use station names. `drop` prints the kept tag and its commit, or confirms the commit is already on main. A check without a recognized count says `count not reported`. For a failed check, read its output, fix the finding, commit, and retry. Protected-file refusals also report cheap structure findings. Job agents ask the owner to run `crete-workspace land <branch> --owner`; they never hold the key. For test-deletion or weakening-marker refusals, restore the test or ask the owner to allow the intended operation in `tests.allow` through a rule change. Dirty workspaces must be committed before land or drop. Rulebook edits require a higher version.

## Verify the kit

From the kit clone:

```sh
npm test
node structure/cli.mjs check .
node structure/cli.mjs selftest
```

Tests must report a positive count, zero failures, and only documented environment skips. Docker tests skip when Docker or the local test image is absent. The checker commands must exit zero. The [MIT licence](LICENSE) covers the public tree.
