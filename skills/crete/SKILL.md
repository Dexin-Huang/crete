---
name: crete
description: Build inside a repository governed by Crete, one with structure.json and .crete/rulebook.json at its root. Read this before changing anything there, before starting work others may also be doing, and before proposing a new part.
---

# Building in a Crete project

The project's table, `structure.json`, is its map: every part (a folder of code), the data each takes in and gives
out, and what may use what. A checker holds the code to the table, and a gate lands a change on `main` only when the
project's checks pass. The owner manages the project through the map, so the map must stay true. Your job is to
change the code so the map stays true, never to change the map so the code passes.

`$CRETE` is an absolute path to a clone of the public kit pinned to a release tag, with `npm ci --no-audit --no-fund` completed.
To adopt an existing project, follow [Adopt Crete in a repository](../../README.md#adopt-crete-in-a-repository). Run every
command from the project's own checkout unless it says otherwise. Use the same `CRETE_HOME` for the map and workspace CLI.

## 1. Look at the map first

Crete answers over MCP (server `crete`: `node $CRETE/structure/view/mcp.mjs <project>`), or once from the command
line: `node $CRETE/structure/view/mcp.mjs . --print <tool> [--folder F] [--piece N] [--proposal P]`.

| Tool | Answers |
| --- | --- |
| `crete_map` | every part: what it does, what it consumes and produces, what it uses, its checks and their last results |
| `crete_page` | one folder as the owner sees it (with `proposal`: that plan drawn over it) |
| `crete_api` | one part's API (`piece`): every function other parts can call, with its signature and what it does; read it before calling a part |
| `crete_work` | who is changing which parts right now (one workspace per branch), and what the gate did with it |
| `crete_proposals` | every plan in `proposals/`, measured: what is built, what the code contradicts, whether it worked |
| `crete_check` | everywhere the code breaks the table; empty means the map is true |

Before you start, read `crete_work`. If someone is changing the same part, choose other work or keep your change
away from their files; two changes to one part collide at the gate and one of them must be redone.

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
long as nobody else changed a part you changed, and waits its turn behind other landings. When `main` and you changed
the same part, it refuses and names the part: in the clone, `git pull --no-rebase origin main`, settle the two changes,
and land again. When the gate refuses, it prints why and the command that shows each check's full output. Fix the
cause and land again; never weaken a check or a test to get through.

## 3. Changing the table is the owner's act

A change to `structure.json`, the rulebook, or another protected file lands only with the owner's approval. Prepare and commit it, then run `crete-workspace land <branch> --owner` from the project checkout: that asks the owner to approve, through whatever the owner set up (on macOS, a Keychain prompt on their screen). You never read, print, store, or set the key or `CRETE_OWNER_KEY_COMMAND` yourself. If `--owner` refuses because no key is available, stop and ask the owner to land the branch.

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

To build a proposal, write the code in one branch and stage the new files. Run `structure apply-proposal proposals/<name>.json`; it validates the patched table and tracked code before writing `structure.json`. Commit the code and table, then land with `crete-workspace land <branch> --owner`, which asks the owner to approve (section 3). Keep the proposal file; the owner retires it.

## 5. Done means measured

Your change is done when it landed and the parts it touched show their checks passed on the map. Report what you
changed, which parts, the gate's decision and the checks it ran. Say what you did not do.
