---
name: crete
description: Build inside a repository governed by Crete, one with structure.json and .crete/rulebook.json at its root. Read this before changing anything there, before starting work others may also be doing, and before proposing a new part.
---

# Building in a Crete project

The project's table, `structure.json`, is its map: every part (a folder of code), the data each takes in and gives
out, and what may use what. A checker holds the code to the table, and a gate lands a change on `main` only when the
project's checks pass. A part may keep its own row in its folder, as `part.json`; the table is `structure.json` with
those rows joined in, and "the table" below means all of it. The owner manages the project through the map, so the map must stay true. Your job is to
change the code so the map stays true, never to change the map so the code passes.

`$CRETE` is an absolute path to a clone of the public kit pinned to a release tag, with `npm ci --no-audit --no-fund` completed.
To adopt an existing project, follow [Adopt Crete in a repository](../../README.md#adopt-crete-in-a-repository). Run every
command from the project's own checkout unless it says otherwise. Use the same `CRETE_HOME` for the map and workspace CLI.

## 1. Look at the map first

Crete answers over MCP (server `crete`: `node $CRETE/structure/view/mcp.mjs <project>`), or once from the command
line: `node $CRETE/structure/view/mcp.mjs . --print <tool> [--folder F] [--piece N] [--proposal P]`.

| Tool | Answers |
| --- | --- |
| `crete_brief` | **start here**: the whole project on one short page, every part with what it does, takes, gives, keeps (tables, files, browser storage; who else fills or reads them) and uses, and which branch is changing it now, what does not fit and the left-over files |
| `crete_map` | everything at once, and long; every part: what it does, what it consumes and produces, what it uses, its checks and their last results |
| `crete_roads` | how the parts connect (`piece` for one part's roads): the data that passes, the code and database tables each uses of the other, and `shape`, how modular the whole is; read it to see what a change will reach and before placing a new part |
| `crete_page` | one folder as the owner sees it (with `proposal`: that plan drawn over it) |
| `crete_api` | one part's API (`piece`): every function other parts can call, with its signature and what it does, and `promises`, the rules it must keep; read it before calling or changing a part |
| `crete_inside` | one part from the inside (`piece`, and `file` for every function of one file): its files and how they use each other, the largest functions, the database tables each touches, how often each changed; read it before opening files, and when a part has grown large, to see where it divides |
| `crete_data` | one piece of data (`name`): the fields of its type and the types inside it, and whether the code still matches the approved design |
| `crete_work` | who is changing which parts right now (one workspace per branch), and what the gate did with it |
| `crete_proposals` | every plan in `proposals/`, measured: what is built, what the code contradicts, whether it worked |
| `crete_check` | everywhere the code breaks the table; empty means what the checker could read is true |
| `crete_descriptions` | the parts that changed much since their one-line description was written, with what changed |
| `crete_gaps` | everything that does not fit the map: counts per kind and part, and with `piece` or `kind` the list, each kind with how to clean it up |

Before you start, read `crete_work`. If someone is changing the same part, choose other work or keep your change
away from their files; two changes to one part collide at the gate and one of them must be redone.

Keep to your part's folder: its code, its tests, its README and its `part.json` are all there, so agents in different
parts never meet in a file. A new part is a new folder with a `part.json`: `name`, and the fields of a row in
`structure.json` but for `paths`, which is the folder itself. The data only it produces (`artifacts`, `deliverables`)
is stated there too.

A part is a building with one job: it brings data in, keeps it, turns it into other data, or sends it out. When your work
would give a part a second job, or `crete_inside` shows it dividing into groups that barely touch, propose a new part
(section 4) instead of growing the old one. A part reaches another only by its roads: its functions, the data between
them, and, when the table allows it, its database tables.

## 2. Work in your own workspace, land through the gate

Never edit the project's checkout. It stays on `main`, and only the gate moves `main`.

```sh
"$CRETE/node_modules/.bin/crete-workspace" add <branch>     # prints the path of your clone; work and commit there
# ... edit, commit ...
node $CRETE/structure/cli.mjs check .              # in the clone: the map must still be true
"$CRETE/node_modules/.bin/crete-workspace" land <branch>    # from the project's checkout: the gate checks and lands it
```

Name the branch for the work (`store-crate`, `report-sorting`): it is how the owner sees you on the map.
`land` refuses uncommitted files. When `main` moved on while you worked, `land` merges it into your branch itself, as
long as nobody else changed a part you changed (in a part that only holds tests, a file you changed), and waits its turn
behind other landings. When `main` and you changed the same part, it refuses and names the part: in the clone, `git pull --no-rebase origin main`, settle the two changes,
and land again. When the gate refuses, it prints why and the command that shows each check's full output. Fix the
cause and land again; never weaken a check or a test to get through.

### Gaps: leave no mess

Every file belongs somewhere on the map. `crete_gaps` lists what does not fit: left-over files nothing that belongs uses, code the
checker cannot read or follow, excused breaks, parts with no check, links with no data named, permissions no code uses. The gate refuses a change
that adds any but the last, so delete your scratch files and one-off scripts before you land. One that must stay is the owner's
decision (section 3).

Asked to clean a project up, or new to one, work down the list, one part and one kind per landing. With no
`structure.json` yet, `structure gaps` gives the same list from the code alone. Before deleting a `loose` file, look for
what may still need it: the list goes by what the repository says.

### Descriptions: what the owner reads

The owner knows a part by its one line (`does`), and a folder by its line in the table's `folders`. The checker proves
the links; only a reader can tell that a sentence misleads. When your change gives a part another job, or takes one
away, correct its line in the same change (section 3). Asked to keep the map true, go through `crete_descriptions`:
read each part's code, then judge its line as someone deciding where a new feature goes would. Name its main jobs in plain
words, claim nothing the code does not do, and say so when it runs only in a tool or a test. When a line still holds, end
your commit message with `Described: <part>`.

### Promises: what a part must keep doing

The next agent knows only what the repository says. So when your change makes a rule true that a later change could
break without noticing (what is refused, what is left out, what comes first, what never goes below zero), state it
as the title of the test that proves it:

```ts
test('promise: stock leaves out items it has none of', () => { ... });
```

In Rust, `// promise: ...` on the line above `#[test]`. Take the rules from your task as well as from your code: each
one it states is a promise. One rule per test, in the words the owner would use, in the tests of the part that keeps
it. The gate refuses a change that drops or rewords a promise; moving its test to another part is fine. If a rule itself
must change, that is the owner's decision (section 3). Never empty a promise's test or make it easier to pass.

## 3. Changing the table is the owner's act

A change to `structure.json`, any `part.json`, the rulebook, or another protected file lands only with the owner's approval. Prepare and commit it, then run `crete-workspace land <branch> --owner` from the project checkout: that asks the owner to approve, through whatever the owner set up (on macOS, a Keychain prompt on their screen). You never read, print, store, or set the key or `CRETE_OWNER_KEY_COMMAND` yourself. If `--owner` refuses because no key is available, stop and ask the owner to land the branch.

Never add a part, permission, or exception just to silence the checker. For a test-deletion or marker refusal, restore the test. If the change is intended, ask the owner for a rule change allowing the relevant `tests.allow` operation before retrying. A protected-file refusal also reports cheap structure findings; fix those before requesting the owner landing.

## 4. Proposals: plans on the map

A proposal is a plan drawn over the map, in `proposals/<name>.json`:

```json
{
  "why": "the hypothesis: what this change should make true",
  "checks": ["the check parts that must pass for it to have worked"],
  "table": { "pieces": { "new-part": { "...": "a full row, as in structure.json" }, "old-part": null } }
}
```

`table` is a JSON merge patch of `structure.json` in its own language: objects merge, lists replace, `null`
removes. Anyone may write a proposal and land it like any change. `crete_proposals` then measures it against the
code: each new part is built once it owns files, each new link once the code uses it, and the proposal has
`worked` once its checks pass. `contradicted` lists where the code went another way than the plan.

To build a proposal, write the code in one branch and stage the new files. Run `structure apply-proposal proposals/<name>.json`; it validates the patched table and tracked code before writing it. Commit the code and table, then land with `crete-workspace land <branch> --owner`, which asks the owner to approve (section 3). Keep the proposal file; the owner retires it.

## 5. Done means measured

The approved design includes the fields of the data between parts and the columns of each database table. When your
change needs another field or column, change the code, run `node $CRETE/structure/cli.mjs record`, and land the table
with `--owner`: the owner approves the new shape. Never record to hide a difference you did not intend.

Your change is done when it landed and the parts it touched show their checks passed on the map. Report what you
changed, which parts, the gate's decision and the checks it ran. Say what you did not do.
