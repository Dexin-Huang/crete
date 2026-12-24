# @crete/gate

The gate runs the fixed checks on the exact candidate commit. It is the only thing that moves `main` of a governed repository. It follows the proposal machine of [docs/PROTOCOL.md](../../docs/PROTOCOL.md), including the gate's rulings recorded on that page.

It is a library with a small command line. Its runtime dependencies are `@crete/protocol` and Node's built-ins (`node:sqlite` among them), and nothing else. The [repository structure check](../../docs/STRUCTURE-CONTRACT.md), run by root `npm test`, enforces that boundary. It never launches a worker, calls a model, rebases, merges or rewrites. `main` moves only by a compare-and-swap from a proposal's base to its candidate, and the candidate must descend from the base.

## Use

```js
import { Gate } from "@crete/gate";
const gate = await Gate.open({ dir, repo, image, operatorTokenHashFile }); // takes the ledger, recovers
gate.warnings;                         // e.g. a non-bare repository with main checked out
gate.submit(proposal);                 // -> GetDecisionReply (received, or rejected/stale at once)
gate.submitRuleChange(proposal, token); // the same, for a change to the rulebook or a protected path
await gate.run();                      // checks (up to checkConcurrency proposals at once) and lands (one at a time) everything not final; -> GetDecisionReply[]
gate.getDecision(getDecision);         // -> GetDecisionReply ("unknown" when never received; `reason` while held)
gate.proposeRevert(landedProposalId);  // -> a Proposal undoing a landed one
gate.close();
```

- `dir`: the ledger directory, given by the host. It holds `gate.sqlite` (the ledger), `gate.lock` (the owner's lock), `work/` (check attempts while they run) and, when set, `STOP`.
- `repo`: the governed repository, given by path. It must be the top of a repository: a bare repository's own directory, or a work tree's root, never a subdirectory.
- `image`: optional. With it, each check runs in a new container of that image. The container has no network, a memory limit (`containerMemory`, default `2g`), and its entrypoint reset. Every docker call has a time limit (`dockerTimeoutMs`, default 120 s); the check's own run has the check's timeout. Without `image`, each check runs as a host process group.
- `operatorTokenHashFile`: a file outside the governed repository holding the SHA-256 (hex) of the operator token, for `submitRuleChange`.
- `checkConcurrency`: optional, default 2. How many proposals `run` checks at once, in the order received; a proposal submitted while a pass runs is taken in it. Landing stays one at a time, and every landing still needs `main` at that proposal's base: of two proposals on one base checked together, one lands and the other is `stale`. The command line takes it as `--check-concurrency` (`run`, `serve`, `revert`).
- Also exported:
  - `readDecision(dir, getDecision)` reads the ledger without owning it, waiting up to 5 s for a busy ledger;
  - `serve({ gate, input, write, recheckMs, recheckMaxMs })`, the loop behind `gate serve` (below);
  - `stopGate(dir, reason)`, `resumeGate(dir)` and `stopReason(dir)`;
  - `hashToken` and `rollbackDrill()`;
  - the pure `decide`, `parseRulebook`, `testGuard`, `findMarker` and `protectedChanges`.

**Govern a bare repository.** If the governed repository is not bare and has `main` checked out, a landing moves `main` but leaves that working directory and index behind. A `git commit` made there afterwards would undo the landing. `Gate.open` adds a warning to `gate.warnings`, and the command line prints it to stderr as `{"warning": ...}`.

## The rulebook

The rulebook is one JSON file at the fixed path `.crete/rulebook.json` in the governed repository. The gate reads it from the proposal's **base** commit, never from the candidate. While the proposal is current, the base is `main`. Unknown fields are refused.

```json
{
  "version": 3,
  "checks": [
    { "name": "unit", "run": ["npm", "test"], "timeoutMs": 600000, "required": true, "expect": { "output": "^# pass [1-9]" } },
    { "name": "lint", "run": ["npm", "run", "lint"], "timeoutMs": 120000, "required": false }
  ],
  "tests": { "paths": ["test/**", "**/*.test.mjs"], "allow": [] },
  "protected": ["package.json", "package-lock.json", ".node-version", "eslint.config.mjs", "Makefile", "docs/THREAT-MODEL.md"],
  "landingBudget": { "landings": 20, "windowMs": 3600000 }
}
```

- `version`: an integer from 1. Every `Proposal` names it.
- `checks`: at least one, and at least one of them required. `required` defaults to `true`.
  - `name` uses the protocol's check-name form.
  - `run` is an argument vector executed without a shell. Use `["sh", "-c", "..."]` when a shell is needed.
  - `timeoutMs` runs from 1 ms to 24 h.
  - `expect` (optional): what the output of a real run shows. Below.
- **List what the checks depend on under `protected`.** A check command runs code from the candidate: the `package.json` scripts behind `npm test`, runner and linter configs, a `Makefile`. Unless those files are protected, a candidate can change what its own check does. Protected paths change only through `submitRuleChange`, like the rulebook.
- `tests` (optional) turns on the built-in check `tests-intact`. It fails a candidate that does any of these to a file matching `paths`:
  - deletes it;
  - renames it;
  - changes its type (to a symlink, say);
  - adds a line with one of the `markers`.

  It also refuses a net decrease in test-definition lines across **all changed files**, including inline tests outside `paths`. `tests.definitions` is an optional array of JavaScript regular expressions, tested on each line. A line matching more than one pattern counts once. The defaults match Rust `#[test]`, `#[tokio::test]` (including options), and `#[rstest]`, and Node `test(`, `it(`, or `describe(` at the start of a statement line, with optional leading whitespace. Custom patterns replace those defaults; `[]` disables definition counting.

  Moving definitions between files does not reduce the total. The separate path rules still apply to deleting or renaming a test file. A reduction reports the count and removed matching lines with file names and line numbers. `tests.allow: ["delete"]` permits reductions. Gate-built reverts also need that permission when they reduce definitions.

  `allow` may list `delete`, `rename` and `marker` to let those through. A type change is always a finding.
- **Markers** apply to declared test paths and all Rust and JavaScript/TypeScript source files, including inline tests. `tests.markers` extends the defaults: `#[ignore` `#[cfg(any())]` `{ skip` `{ todo` `.skip(` `.only(` `.todo(` `skip:` `only:` `{skip}` `{skip,` `,skip}` `,skip,` `{only}` `{only,` `,only}` `,only,` `xit(` `xtest(` `xdescribe(` `xcontext(` `fit(` `ftest(` `fdescribe(` `fcontext(`.
  - Whitespace may stand around punctuation (`{ skip }`, `skip :`, `t.skip (`).
  - A marker starting with a letter must start a word, so `xit(` is not found in `process.exit(`.
  - In JavaScript and TypeScript files (`.js` `.mjs` `.cjs` `.jsx` `.ts` `.mts` `.cts` `.tsx`) a marker counts only in code. A small scanner (`src/js-scan.mjs`, no dependency) blanks out the text of strings, template literals, regular expressions and comments, and keeps the code inside a template literal's `${...}`: `".skip("` written as data is not a marker, `it.skip(` in code or inside `${...}` is. Its known limits are in its header; the one that can miss a marker: a regular expression right after `)` (`if (c) /re/.test(s)`) is read as a division, and if it holds a backtick, text up to the next backtick is read as a template literal. A script the scanner cannot read to its end (an unclosed comment or template literal) is matched as plain text.
  - Other files are matched as plain text, line by line.
- **What the test guard cannot see:**
  - tests commented out, or emptied of their assertions;
  - a test made to pass by changing the code under test;
  - skips decided at runtime through a variable whose name is not a marker;
  - file deletion and renaming outside `paths` (definition counts still apply);
  - other languages' skip forms, unless they are added to `markers`.

  The checks themselves must still fail on wrong code.
- `protected` (optional): globs. In globs, `**` matches whole segments, and `*` and `?` match within one segment.
- `landingBudget` (optional): at most `landings` landings in any `windowMs`. Gate-built reverts are exempt: they are never held by the budget and never counted in it. They still pass every check and stop at the stop switch.
- `runAllChecks` (optional, default `false`): with `true`, every check runs even after a required one did not pass. By default the checks after the first required check that did not pass (the test guard included) are recorded `not-run`, and the proposal is rejected without running them.

### A check must show it ran

Exit status 0 alone is not proof a check measured anything: a test glob that matches nothing, or a checkout the check cannot read, makes most test runners report zero tests and exit 0 (trial 5, [docs/findings/trial-5.md](../../docs/findings/trial-5.md#2026-11-22-a-check-that-could-not-read-its-checkout-passed)). A check that exits 0 is therefore recorded `not-run`, and the proposal rejected, when its output (the last 1 MiB of stdout and stderr together) shows it ran nothing:

- **The built-in "ran nothing" signals** (`DEFAULT_RAN_NOTHING` in `src/rulebook.mjs`), JavaScript regular expressions with the `m` flag: `^(?:#|ℹ) tests 0$` (node:test's summary, TAP and spec reporters), `^1\.\.0(?:\s|$)` (a TAP plan of no tests), `(?<![\w.,])0 passed\b` (pytest, vitest, Playwright), `[Nn]o tests ran` (pytest), `[Nn]o tests found` (jest). The detail names the line and the pattern.
- **`expect.output`**: a regular expression (`m` flag) the output must match, the rulebook's statement of what a real run prints. For node:test's TAP output, `"^# pass [1-9]"` asks for at least one passing test; `"^# pass ([2-9]|\\d{2,})$"` for at least two. Not matched: `not-run`, "its output does not match expect.output".
- **`expect.ranNothing`**: replaces the built-in list for this check; `[]` turns it off.

The output of a check found to have run nothing is kept like a failing check's (`outputs/`, named in the audit). **False positives**: a check whose real run also prints one of those lines is refused. A workspace runner (`npm test --workspaces`) where one package has no tests prints `# tests 0` for that package while the others ran. Such a check, or one that legitimately runs no test, opts out with `"expect": { "ranNothing": [] }` (and should then say what its real run shows with `expect.output`). A check that prints nothing at all (a linter, `sh -c true`) matches no signal and needs no opt-out. Only exit-0 runs are judged: a check that failed is already rejected.

## The ledger (`gate.sqlite`, schema 2)

| Table | Holds |
| --- | --- |
| `meta` | the schema version and the ledger's random id (part of every check attempt's key) |
| `proposals` | one row per proposal id, with: the message as received; its kind (`ordinary`, `rule-change`); state and reason; the check attempt number and that attempt's runner; the rulebook blob id on the base; times |
| `checks` | every result of every attempt: name, required, outcome (`passed`, `failed`, `timeout`, `not-run`, `error`), protocol result, exit code, duration, the last 16 KiB of output and whether it was cut, runner, detail |
| `decisions` | the `Decision` of each final proposal, validated against `@crete/protocol` and written in the transaction of the final move |
| `reverts` | each revert commit the gate built, the Proposal it was given as, and the landed proposal it undoes |
| `audit` | append-only. It holds every move, each check attempt, `cleaned` (once per attempt), `held` (with the reason a proposal waits), `landing-failed` (a ref update that kept failing) and, for a landing, one `landed` row. That row holds proposal, kind, job, run, try, base, candidate, rulebook version and blob, attempt, every check result in full, the new `main`, and whether recovery wrote it. The move out of `checking` names, in `detail.outputs`, the output file of every check of that attempt that did not pass (below) |

**The output of a check that did not pass** (`failed`, `timeout`, `error`) is kept whole, up to its last 1 MiB of stdout and stderr combined, as `<dir>/outputs/<proposal>-<attempt>-<check>.log` (mode 600), written before the move that names it. The move's audit row lists each as `{ check, attempt, file, bytes, kept, truncated }`: `file` relative to the ledger directory, `bytes` what the check wrote in all, `kept` what the file holds. The `checks` row keeps only the last 16 KiB, which can lose the failing case of a long test suite (trial 3: the gate suite's failure was hidden this way). A passing check keeps no file.

**What the database itself refuses.** These are enforced by triggers and unique indexes, whatever code runs against the file:

- any change to `audit`;
- any change to `decisions` and `checks` rows;
- any update of a proposal row once its state is final;
- any deletion of a proposal;
- a second `landed` row for the same job id or the same candidate (partial unique indexes).

Every move is checked with the protocol's `checkMove` against the state read inside the same `BEGIN IMMEDIATE` transaction. It is written in that transaction, with its audit row, its check results and (when final) its Decision, before anything relies on it.

**One live owner.** The owner holds an exclusive SQLite transaction on `gate.lock`, an operating-system lock that the kernel releases when the process dies, SIGKILL included. There is no pid file. A second owner in the same process is refused too. A second process gets `LedgerBusy` (CLI exit 3, code `busy`). `readDecision` and `gate decision` only read, so they work while another process owns the ledger.

**Or many, one proposal each.** `Gate.open({ owns: proposalId, beforeLanding })` shares the ledger: it holds a read transaction on `gate.lock`, which keeps a whole-ledger owner out and other sharers in, and its own exclusive lock at `owners/<proposalId>`. It looks at that proposal only. `beforeLanding` is awaited once the checks passed, before `main` is read again. On opening, it takes the lock of each proposal whose owner died, cleans up its checks and records it `stale`; a live owner's lock cannot be taken. `crete-workspace land` uses this to check landings side by side. A proposal left `received` by `gate submit` has no live owner, so do not mix that with sharing one ledger.

## The machine

1. **`submit`** validates the message, then records `received` in one transaction. Then it screens the proposal in this order:
   - candidate equal to base: `rejected`;
   - job id already landed, or candidate already landed: `rejected` as a duplicate;
   - candidate not a commit in the repository: `rejected`;
   - `main` not at the base: `stale`;
   - rulebook on the base missing or invalid: `rejected`;
   - another rulebook version: `stale`;
   - candidate not descended from the base (not a fast-forward): `rejected`;
   - the candidate changes the rulebook or a protected path, and the proposal did not come through `submitRuleChange`: `rejected`;
   - the candidate drops or rewords a promise (a test titled `promise: <rule>`), and the proposal did not come through `submitRuleChange`: `rejected`. A promise that moves to another changed file is kept, and a gate-built revert may undo the promises of what it reverts. The gate does not judge a promise's test: `promiseChanges` tells which ones a change rewrote, and `land` prints them;
   - the rulebook has `structureChecks` and the candidate has more gaps of some kind than its base (`structure gaps`: a file that belongs to nothing, code no reader reads, a load the checker cannot follow, ...), and the proposal did not come through `submitRuleChange`: `rejected`, naming them. A gap that moved is not a new one, and a gate-built revert may bring back what its landing closed. Both commits are read from their own checkouts and never run;
   - a rule change whose new rulebook is invalid or does not raise the version: `rejected`.

   A repeated proposal id with the same content, through the same entry, returns the recorded state or decision and checks nothing again. Different content, or the other entry, is refused (`conflict`).
2. **`run`** advances each non-final proposal in the order received.
   - **`received`:** screened again, then moves to `checking`. The attempt number and its runner are recorded in the same transaction, before anything exists on disk.
   - **The attempt's copy of the candidate:** a bare `git clone --shared` of the governed repository, with HEAD detached at the candidate. It is repacked, and the borrowed objects are cut loose, so the copy needs nothing outside itself.
   - **Each check** gets its own fresh clone of that copy, with the candidate checked out and verified, and its own `HOME` and `TMPDIR`. Nothing one check writes is seen by the next.
   - **Order:** `tests-intact`, then every check in rulebook order, all of them. Then everything the attempt made is removed.
   - **The decision:** only then, with `decide(rulebook on the base, results)`. The result is `passed` with the full results, or `rejected` with them. If `main` moved meanwhile, it is `stale`.
   - A check that cannot run, times out, or whose runner fails is never a pass.
3. **Landing**, from `passed`:
   - The proposal waits in `passed`, with a `reason`, if the stop switch is on or the budget is spent. Gate-built reverts skip the budget.
   - It is `stale` if `main` moved.
   - Otherwise `landing` is recorded. Then, right before the move, the gate reads `main` and the stop switch again; that is the last check before the move.
   - The move is `git update-ref refs/heads/main <candidate> <base>`. Then the `landed` audit record and `landed` are written in one transaction.
   - If the ref update fails, `main` is read again. If it moved, the result is `stale` with that reason. If it is still the base (a ref lock held by someone else, say), the move is tried up to three times, 200 ms apart. After that the proposal stays `landing`, with a `landing-failed` audit row (one per reason: a retry that fails the same way adds none) and the reason in its reply, and the next `run` or recovery tries again.

**Running a check.** Each attempt has a key, recorded before anything starts: `<ledger id>-<proposal id>-<attempt>`. Everything the attempt makes is found again from that key alone. That includes the checks and every git command that builds the attempt's checkouts.

- Host mode runs each of those processes under a one-line `/bin/sh` wrapper that leads a new process group. Its arguments carry `crete-gate-check:<key>`.
- Beside the process runs a watcher, a subshell of the wrapper that also carries the marker. The watcher reads a pipe from the gate and kills the whole group when the pipe closes, so a gate killed with SIGKILL takes its checks and clones with it. When a check exits, the gate kills its group.
- A host check gets `/dev/null` as stdin and a minimal environment: `PATH` and `LANG` (copied from the gate, `LANG` falling back to `C`), plus its own `HOME` and `TMPDIR`.
- Container mode runs `docker create --init --pull=never --network=none --cap-drop=ALL --security-opt=no-new-privileges --pids-limit=512 --memory=<limit> --entrypoint=`, labelled `crete-gate.key=<key>` and `crete-gate.ledger=<id>`.
  - `--init` makes docker's init (tini) the container's first process, so a process the check orphans is reaped. Without it, a check whose first process reaps nothing (`node --test`, say) left its orphans as zombies, and the gate's own tests hung or failed in such a container (found by trial 1, [docs/findings/trial-1.md](../../docs/findings/trial-1.md)). A command the init cannot start (`[FATAL tini ...] exec ... failed`) is `not-run`, like one the daemon refuses.
  - Git inside is told that `/work` is safe (`GIT_CONFIG_*`, command-line scope): `/work` belongs to root, not to the check's user when the image names another.
  - The copy of the checkout is a tar archive the gate writes itself (`src/tar.mjs`): every entry owned by root (uid and gid 0), directories 0755, files 0644, or 0755 when executable, symbolic links kept. `docker cp -` streams it to `/work` (no host mount needed). So what the container's user can read does not depend on the operator's umask or user id. `docker cp` of a directory keeps the host's owner and modes: under trial 5's `umask 077`, `/work/test` was 0700 and owned by 501, root without capabilities could not enter it, `node --test` found no test and exited 0, and the gate landed a failing change ([docs/findings/trial-5.md](../../docs/findings/trial-5.md#2026-11-22-a-check-that-could-not-read-its-checkout-passed)). The host's files are not changed: the attempt's directory `work/<key>/` (and `work/`) is set to 0700 whatever the umask, so a permissive umask does not open the candidate's copy to other users.
  - **Preflight**, before every check: a container of the same image, user and flags (named `<check container>-preflight`, labelled the same) receives the same archive and lists `/work` outside `.git` (`find`, then `test -r` on each file). Unless it lists exactly the candidate commit's file count (`git ls-tree -r`, submodules excepted) with every file readable, the check is `not-run` with a `could not run: ...` detail, and the proposal is rejected. A host check gets the same preflight as the gate's own user. The preflight needs `sh` and `find` in the image; a case-insensitive host file system that folds two of the candidate's paths into one also fails it (the check could not see the candidate).
  - Then the check's container is created and receives the archive, `docker start --attach` runs it under the same wrapper, then `docker rm --force`. Each docker call has a time limit.
- Cleanup by key: kill every process group whose wrapper or watcher shows the marker (`ps`), remove the labelled containers (only for an attempt recorded as a container attempt), and remove `work/<key>`. Cleanup fails loudly when it cannot confirm.

## Recovery

`Gate.open` reads the ledger only and applies each non-final proposal's recovery move:

- `checking`: clean up the recorded attempt by its key, with the recorded runner. Write `cleaned` to the audit once per attempt. Then the proposal is `stale` if `main` is not its base. Otherwise it stays `checking`, and the next `run` cleans again (safe to repeat) and checks it again as a new attempt.
- `landing`: read `main`.
  - At the candidate: the `landed` audit record, built from the results recorded at `passed`, is written together with `landed` in one transaction.
  - At the base: the move is tried again as above. The rulebook is then unchanged, because it lives on `main`. While the stop switch is on, the move is not tried, and the proposal stays `landing`.
  - Anything else: `stale`, and the reason says whether the rulebook changed.
- `received`, `passed`: these left nothing behind, so `run` continues from them.

## Rollback

`proposeRevert(landedProposalId)` builds a new commit whose parent is the current `main`, kept on `refs/crete/reverts/<id>`. Its tree is the landed proposal's base tree. If `main` moved on since, the tree comes from a three-way `git merge-tree` that undoes only that proposal; a conflict is refused. `main` never moves backward. The commit is unsigned: `git commit-tree` signs only when asked, and the gate never asks, so a revert never fails on, or waits for, the operator's signing set-up.

The revert is returned as a `Proposal` (`proposal-revert-<id>-<n>`, job `job-revert-<id>`) and goes through `submit` and `run` like anything else.

- Asked again while its last revert is open (not submitted, or not final) on the same `main`, it returns that same Proposal.
- Once a revert of that proposal has landed, it refuses, naming the revert. Each revert commit carries its number, so two are never identical.
- A revert of a rule change is refused: the operator makes a new rule change instead.
- The path rules in `tests-intact` let a gate-built revert delete test files the undone proposal added, or restore their earlier content. A net loss of definition lines still requires `tests.allow: ["delete"]`.

`gate rollback-drill [--repo R]` works on a throwaway bare clone of `R` (or of a generated repository) with a throwaway ledger. It lands a small change, proposes its revert, lands that, and checks two things: `main`'s tree equals the original, and `main` only moved forward.

## Stop switch

`gate stop` writes `<dir>/STOP`; `gate resume` removes it. It needs no lock, so it works while another process owns the ledger. While it is set:

- proposals are still checked, and wait in `passed` with the reason;
- a proposal already in `landing` is not moved;
- recovery does not retry a `landing`.

The gate reads the file just before recording `landing`, and again just before the ref update, on the first try and on every retry. **What remains:** a stop written after that last read, while the same process is already running `git update-ref` (a few milliseconds), does not stop that one move.

## Command line

```sh
gate submit   --dir DIR --repo REPO [--rule-change --operator-hash FILE] < proposal.json   # token in GATE_OPERATOR_TOKEN
gate decision --dir DIR < get-decision.json
gate audit    --dir DIR [--proposal ID]
gate run      --dir DIR --repo REPO [--image IMAGE [--memory 2g]]
gate serve    --dir DIR --repo REPO [--image IMAGE [--memory 2g]] [--recheck-ms 1000] [--recheck-max-ms 30000]
gate recover  --dir DIR --repo REPO
gate revert   --dir DIR --repo REPO --proposal ID [--image IMAGE [--memory 2g]]
gate stop     --dir DIR [--reason TEXT]
gate resume   --dir DIR
gate rollback-drill [--repo REPO] [--image IMAGE]
```

- stdout is protocol JSON, one message per line: a `GetDecisionReply` per proposal, with `reason` while held. `run` writes one for each proposal that was not final after the open's recovery. `recover` writes one for each proposal still not final. The drill writes one report object.
- **`gate audit`** reads the audit record without owning the ledger (so it works while `gate serve` runs), one row per line in order: `{ seq, at, proposalId, event, from, to, detail }`; a `landed` row's `detail` is the complete landing record (job, run, try, base, candidate, rulebook, every check result, and `recovered`: whether recovery wrote it); a move out of `checking` lists in `detail.outputs` the files holding the whole output of each check that did not pass (read them under `--dir`). With `--proposal`, only that proposal's rows. This is how an operator traces a change on `main` to its job.
- **`gate revert`** is the operator's rollback: it builds the revert of a landed proposal (`proposeRevert`), writes that `Proposal`, submits it and runs the gate, then writes its `GetDecisionReply`. The revert passes the same checks and stops at the stop switch like anything else, and the landing budget does not hold it. It owns the ledger, so it cannot run while a `gate serve` (a running service's) does.
- stderr carries `{"warning"}` lines. On Node 22, node:sqlite's `ExperimentalWarning` is dropped (`src/warnings.mjs`) so that it does not break the JSON lines; other Node warnings are printed as Node prints them.
- Exit codes: 0 when done; 1 when the drill failed; 3 for a usage, input, credential, conflict or ledger error (`{"error", "code"}` on stderr).

**`gate serve`** (`src/serve.mjs`) is the one long-lived gate for a host that submits while checks run: it takes the ledger (one live owner, as `run` does) and holds it until its stdin ends.

- stdin: protocol JSON lines, a `Proposal` or a `GetDecision`.
- stdout, one JSON object per line: `{"gateServe":"ready"}` once the ledger is taken and recovered; then a `GetDecisionReply` for each message in the order received, or `{"error", "code", "proposalId"}` in its place for a refused one (invalid, a conflict).
- A pass over the proposals that are not final (checks, landing) starts as soon as a proposal arrives, one pass at a time; a proposal that arrives during a pass is checked in it, beside the others up to `--check-concurrency`. After each pass it writes `{"gateRun":"ok"}`, or `{"error", "code":"run_failed"}` when the pass failed, so the host can see a gate that cannot run.
- While proposals are left that are not final (held by the stop switch or the budget, a failing ref update, a failed pass), they are looked at again on a timer. The timer starts at `--recheck-ms` and doubles up to `--recheck-max-ms` while nothing changes; a new proposal or a change resets it. A held proposal still writes one `held` row per reason.
- At the end of stdin it finishes the pass it is in, closes the ledger and exits 0.

**Test seam** (`src/test-seam.mjs`, the gate's only one). Off unless `GATE_TEST_SEAM` is set, a comma-separated list of entries. It exists only for the package's tests, for windows too short to hit from outside or paired with conditions no journey sets up; the verification journeys (`gate-killed`) kill the real gate from outside while it is checking, in landing before `main` moves and the moment after it moves, and never set it.

- `kill:<point>[@n]`: the process writes `{"gateKill":"<point>"}` to stderr and freezes until killed (60 s at most, then exit 70). The points are `submit.received`, `checking.attempt`, `checkout.spawned` (the attempt's clone), `check.spawned`, `checking.cleaned`, `checking.passed` and `landing.recorded`.
- `pause:<point>:<ms>`: holds the process at a point, and writes `{"gatePause":"<point>"}`.
- `keep-orphans`: turns off the watcher's own cleanup, so a test can show that recovery does the cleanup.
- `slow-clone:<s>`: holds the attempt's clone for that many seconds.
- `unrecordable-landing`: the landed `Decision` is built with no checks, so it cannot be validated (`test/landing.test.mjs`): the only way to show that a landing whose record cannot be built is `rejected` before `main` moves. The real `decide` and ledger cannot produce such a Decision, and nothing outside the gate can.

## Choices where the page is silent

1. **Rulebook location and format:** `.crete/rulebook.json` on the base, as above. A rulebook that is missing or invalid rejects the proposal; this is now on the page.
2. **Screening happens in `submit`.** `submit` records `received`, then screens at once. `run` screens `received` again before checking.
3. **Duplicates** are a landed proposal with the same job id or candidate. A proposal still in flight for the same job is not a duplicate.
4. **Checks stop at the first required check that does not pass:** the checks after it are recorded `not-run` with the detail `not run: <station name> did not pass`, and the proposal is rejected (it would be either way). The rulebook's `runAllChecks: true` runs every check after a failure, for a complete record. (Until verify-2 every check always ran; trial 1 found a proposal holding its job's slot about 7 minutes behind a decided rejection.)
5. **The rulebook-change guard covers `protected` globs too.** The token check is a PLACEHOLDER for a real credential: the token's SHA-256 is compared in constant time with the hash in a file outside the governed repository. A refused token records nothing. The token is read from `GATE_OPERATOR_TOKEN`, never from argv.
6. **The test-weakening guard is a check** (`tests-intact`), listed in the Decision as required. It is configured by the rulebook's `tests`.
7. **The stop switch is a file** (see above). The budget holds in `passed`.
8. **The image is the host's choice** (`image` / `--image`), not the rulebook's. Each result records its runner.
9. **Recovery of `checking` does not run checks during `open`.** It cleans up, decides between `stale` and staying `checking`, and leaves the re-check to `run`.
10. **The process kill is SIGKILL at once:** on timeout, after the check exits, and on recovery. Checks get no grace period.
11. **Output:** the last 16 KiB of stdout and stderr combined in the ledger; for a check that did not pass, the last 1 MiB in a file the audit names.
12. **A ref update that keeps failing** while `main` is the base is retried three times within one run, then waits for the next run or recovery. It is never `stale` while `main` is the base.
13. **Proposals are checked concurrently, landed one at a time** (`checkConcurrency`, default 2). A landing waits for no check, and no check waits for a landing; a proposal whose checks end after `main` moved is `stale`.

## Defects of the earlier gate, and the test for each

- **Unchecked `git rebase --abort`.** The gate never rebases. `defects.test.mjs` shows that landing, staleness, rejection and a revert leave a non-bare governed repository's HEAD file, index, working files and untracked files byte-for-byte unchanged, with no rebase or merge in progress.
- **A record written without a lock.** The single-owner lock is tested across processes and in-process. Every write is one transaction, and the database refuses changes to what is final.
- **Re-submission of a landed proposal.** It returns the landed decision. Nothing is checked or landed again, and different content or the other entry is a clear `conflict`.
- **An acceptance that depends on an agent.** There is none. `decide(rulebook, results)` is the only way to `passed`.
- **A check that could not read its checkout passed (trial 5).** Under the operator's `umask 077`, `docker cp` kept the checkout's 0700 modes and host owner, the check ran no test and exited 0, and a failing change landed. `container.test.mjs` lands a check that reads and executes files under umask 077, 022 and 000 and asserts the copy's modes and owner; `ran-nothing.test.mjs` shows a zero-test run and an unmet `expect.output` are `not-run` and rejected, and the opt-out lands; journeys 2 (`--umask 077`), 20 and 21 drive it through the command lines.

## Tests

`npm test` runs `test/*.test.mjs`. The tests use temporary repositories and ledgers under the system temp directory, removed afterwards. Crash tests run `gate` in child processes, killed with SIGKILL at test-seam points or paused at them (or, for a running check container, killed from outside once docker lists it), then reopen the ledger in a fresh process.

`review.test.mjs` reproduces each finding of the independent review. Container tests use the local `busybox` image (no network, the memory limit, a missing command, a timeout, removal after a kill) and an image with git (`CRETE_TEST_GIT_IMAGE`, default `docker:dind`, for `git log` inside a check). Each is skipped, with the reason, when docker or its image is absent.

`serve.test.mjs` covers `gate serve`: Proposal and GetDecision over stdin and stdout, checks as proposals arrive, the clean exit at the end of stdin; a held proposal looked at again with backoff and landed when the hold lifts, with one `held` row; a refused message answered in its place; a second `serve` refused with code `busy`; a failing pass reported as `run_failed`; and one `landing-failed` row per reason (a lifecycle review found it written at every retry).

## Not done / not tested

- **Escaping processes.** A check process that starts its own session or process group, and so leaves the wrapper's group, is not found or stopped on the host (in a container it ends with the container). The same goes for a process that kills its own wrapper and watcher.
- **Single owner and the CLI.** `gate submit` cannot run while `gate run` owns the ledger. A host that submits while checks run uses `gate serve` (or holds one `Gate` in its own process). Only `gate decision` reads alongside an owner.
- **Recovery failure blocks the open.** If recovery cannot clean up a container attempt (Docker down beyond the time limits), `Gate.open` fails and the ledger stays as recorded until it can.
- **Container mode** has no read-only root (`docker cp` needs a writable one) and no user switch.
- **Disk:** each attempt repacks the repository's history once, and each check's clone hardlinks it where the filesystem allows. A very large repository costs disk and time per attempt.
- **The stop switch window** described above remains.
- **Not tested:** power loss or a host crash (only process SIGKILL); Linux (the `ps` and process-group code is written for both but ran only on macOS); Node 22.19 (the tests ran on Node 26.7.0); concurrent `run()` calls in one process.
- **Not done:** worker scheduling; the operator credential beyond the placeholder hash; pinned image digests; remote pushes.
- **`proposeRevert` writes a commit and a private ref** into the governed repository's object store. If the revert never lands, the ref stays.

## Derive checks from a project's structure

Crete uses this option for its own landing. A governed project can add it to its `.crete/rulebook.json` through the operator's rule-change entry:

```json
{
  "version": 2,
  "checks": [],
  "structureChecks": { "check": "check-layout", "timeoutMs": 600000 }
}
```

`structureChecks.check` names the project's structure-check station in its root `structure.json`. That station has kind `check`, `harness`, or `verification`, a `guards` list and a nonempty `command` that checks the table against the repository. The gate does not assume a checker path or a project-specific station name. `timeoutMs` is required, from 1 ms to 24 hours, and applies to every derived command. Install the commands' prerequisites in the check environment. Each check gets a fresh checkout, so a dependency installation by a preceding check is not shared.

The gate reads the rulebook from the proposal's **base commit** and selects the union of guards assigned by the base and candidate tables. Base commands remain required even if the candidate removes or changes them. New candidate guards run in that same landing. It assigns every changed path, including deleted files and both sides of renames, to the nearest declared piece folder above it. Each row declares exactly one `folder/**` subtree, or `**` for the repository root. A parent owns only files that no deeper piece claims. Multiple folders, partial globs, and duplicate folder declarations fail. Every changed path needs an owner, including non-code files. The two policy files, `structure.json` and `.crete/rulebook.json`, are exempt from ownership matching because they govern the whole graph. Both always require `submitRuleChange`; changing the rulebook still requires a higher rulebook version.

Checks run in this order: the existing test-weakening guard when configured, the structure station, explicit rulebook checks, then every check-kind station guarding a touched piece together with the own check of every touched piece, in the order of the base table's `pieces` map. A runtime piece declares its own check as `"check": { "command": "..." }` on its row; it runs only when a changed path is owned by that piece. Own checks join the same union as stations: a check with the same command in both tables runs once, and a changed command runs in addition to its base command, so a candidate that edits or removes an own check is still judged by the base's command. `structureChecks.kinds` (optional, a non-empty subset of `check`, `harness`, `verification`; default all three) limits the derived stations to those kinds: `["check"]` lands on each block's own tests and leaves end-to-end journeys (verification, harness) to run out of band. It filters check-kind stations only: a touched piece's own check always runs. Selection is direct, not a transitive dependency closure. Changing a check's own files runs the structure station and explicit checks; guards may not target other checks. Configure `tests` and `protected` for check implementations and the files their commands depend on.

Derived commands run as `sh -c COMMAND` from the candidate repository root, through the existing host or container runner. All derived checks are required. Exit 0 is a pass subject to the existing empty-run detection; a failure, timeout, missing command, or missing result blocks landing through `decide`. `checks` may be empty only with this option. Existing explicit checks remain in force. `runAllChecks` retains its existing behavior.

The structure station is recorded as `structure`. Other derived checks are recorded as `structure-N`, where N is the one-based position of that station, or of the piece whose own check it is, in the base table's `pieces` map. Additional candidate guards and own checks use `candidate-structure-N`, with N from the candidate table. A changed command for the structure station itself uses `candidate-structure` when that station guards touched code. The workspace CLI and refusal reasons, including `crete_work`'s `gate.reason`, display station names, with derived ids only to distinguish duplicate names. Explicit rulebook checks retain their check names. These ids support arbitrary piece names, including paths. A collision with an explicit check name rejects the proposal. Selection is recomputed from the same immutable base and diff on recovery, so the landing Decision includes the same required checks. Internally `deriveStructureChecks` produces an ordinary rulebook with fixed checks; `decide` refuses an option that has not been expanded.

Validation: `node --test packages/gate/test/structure.test.mjs` from the repository root. Failure signal: nonzero exit or failed tests; the report must show a positive test count. Fixtures cover one-piece and two-piece selections, shared guards, own checks of touched pieces, deletions, renames, unowned paths, root and nested pieces, duplicate folders, invalid tables, structure-check, guard and own-check failures, rule changes using base commands, and reopening a passed proposal.
