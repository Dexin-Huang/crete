# The owner's view

```sh
node structure/view/server.mjs [ROOT] [--port 4180] [--run-checks]
```

Serves a live view of one governed repository at `http://127.0.0.1:PORT/`. Each folder of the piece tree is one
page, drawn like the owner's Excalidraw whiteboard: outside inputs on the left, deliverables on the right, one box per
folder filled by its measured checks (a folder of several parts is a frame listing them), and one arrow per pair of
boxes labelled with the artifacts it carries. Clicking a box, or a part listed in a folder's box, shows its data
sheet in the side panel: what it does and its API, every function other code can call with what its author says it
does, then its checks, files and links. Clicking an
input, a deliverable or a wire follows that artifact across the page. Pages are drawn only from
`structure.json` and the scanned code, laid out automatically, and cannot be edited.

Double-clicking a folder unfolds it where it stands: a frame around the folders one step below it, each a box of its
own saying what it does, wired to each other and to the rest of the page. Double-clicking the frame folds it again;
**Unfold all** unfolds every folder until only parts are left, and **Fold all** returns to the page as it opens. The
address keeps what is unfolded (`?open=packages,tools`), so a page can be shared as it is drawn. A box's panel still
offers the folder as a page of its own, and the trail at the top leads back from one.

A page reads left to right, or top to bottom when a long chain of boxes would be too small to read across.

The side panel is the key whenever no box is picked: what each fill, outline, shape and line
means. A part that keeps data (it uses a database library) is an ellipse, a check a diamond, any other part a
rectangle, a folder a frame.

## A page

`GET /page?folder=FOLDER` (default `.`) returns the page as JSON. This is the same data the picture shows, for agents:

- `expand=A,B` unfolds those folders in place. An unfolded folder's box is `expanded` and stands for the pieces
  owning that folder itself (none, often); the folders one step below it are boxes naming it as their `parent`. A
  folder with nothing below it is left as it is.
- `boxes`: the folders one step below `FOLDER`; a box for the pieces that own `FOLDER` itself (`self`); and, marked
  `outside`, every folder outside the subtree that one of these pieces is connected to, taken at the level where its
  path splits from `FOLDER` (or the outside piece's own folder when that folder contains `FOLDER`). Each box lists its
  `pieces`, the outside inputs it reads (`ins`) and the deliverables it produces (`outs`). `own` marks a box standing
  only for the pieces that own its folder itself: the `self` box, or an outside folder containing `FOLDER`.
- `everyone`: inputs read by every inside box, removed from their `ins`.
- `arrows`: artifact flows and code use (`import`, `launch`) between boxes on the page. Guards are not arrows: a box's
  `checks` are the check pieces inside it, the check pieces guarding a piece inside it, and the own `check` of a
  piece inside it, named by that piece. Each arrow lists in `confirmed` the artifacts the code confirms
  (`confirmedWires` of `@crete/structure`: a public function of a consuming piece takes the artifact's own `type`, and
  the producing piece defines or returns it). The page draws an arrow solid when the code confirms every artifact it
  carries, dashed otherwise.
- `about`: what the table's `folders` says this folder is.
- `parts`: for a folder of several blocks, each block's `name` and what it `does`.
- `does`: what a box of one block does, from its table row, else from the marker its code states; for a folder of
  several blocks, its line in the table's `folders`. `piece`: that
  block's name, for its API.
- `kind`: what the box is, from what the checker measured its pieces use. `module` when it holds more than one
  non-check piece; otherwise `screen`, `model` or `service` when a runtime library on a fixed list in `state.mjs` says
  so (in that order), `programs` when it launches pieces or programs, `logic` when every piece is proven pure, `check`
  when it holds only checks, else `part`. Files, ports and databases are not recorded by the readers, so no kind
  claims them. Each box also lists its `paths`, the non-check pieces inside it (`blocks`), the outside libraries it
  `uses`, the `programs` it runs and the pieces it `launches`.
- `status`: `failed` when any check's last result is not `passed`; `passed` when every check has passed; `unmeasured`
  when some check has no result; `unwatched` when no check concerns the box; `outside` for outside boxes.

## One chip's API

`GET /data?name=NAME`, and `crete_data` over MCP, return one piece of data: the artifact's `meaning`, `from` and `to`, its `type`, and
the `shapes` of that type and every type inside it, each `approved`, `differs` or `not approved yet` with its fields. An
artifact whose `type` the table does not name has no shapes.

`GET /api?piece=NAME`, and `crete_api` over MCP, return one piece's data sheet read from its code: `name`, `folder`,
`kind`, `does`, the artifacts it `consumes` and `produces`, `functions` (what other pieces can call: `fn`,
`signature`, `says`, the named types it `takes` and `gives`, its `file`) and `inner`, the functions only its own files
use. An agent reads this before calling a piece, instead of opening its files.

```sh
node structure/view/mcp.mjs [ROOT] --print crete_api --piece gate
```

## The whole map, for agents

`GET /map` returns every station at once, and so does the MCP server, which needs no running view:

```sh
node structure/view/mcp.mjs [ROOT]                                     # MCP over stdio
node structure/view/mcp.mjs [ROOT] --print crete_map                   # one call, printed as JSON
node structure/view/mcp.mjs [ROOT] --print crete_page --folder packages
```

The map lists `artifacts`, `inputs`, `deliverables`, the checker's `problems`, and `stations`: for each piece its
`name`, `folder`, `kind` (as for a box, or `check`), `does`, `pure`, the artifacts it `consumes` and `produces`, its
`size` (source `files` and `lines`, `testLines`, and the `commits` that changed its source), the pieces it `uses` and `launches`, the outside `libraries` and `programs` it uses at runtime, a check's `guards` and
`command`, its `checks` (itself when it is a check or declares its own, and every check guarding it) with their last
`result`, `at` and `stale`, a `status` as for a box, its `work`, how many `functions` other stations can call (`crete_api`
lists them), `unseen` when it declares computed loads,
and `excused` when a dead-station exception covers it. `wires` lists every declared producer-to-consumer wire with
whether the code confirms it.

The MCP tools are `crete_map`, `crete_roads` (`piece`, optional), `crete_api` (`piece`), `crete_inside` (`piece`, and `file`), `crete_data` (`name`, an artifact or a type), `crete_page` (`folder`, `proposal` to lay a plan over it, and `expand`), `crete_proposals`,
`crete_work`, `crete_check` (the checker's findings) and `crete_diff` (what `structure draft --diff` prints). Each call
reads the table and the stored results afresh, and scans the code again when a tracked file or the table changed. Nothing here changes the repository: code changes go through
the gate and table changes need the owner.

## Roads

`GET /roads[?piece=NAME]`, and `crete_roads` over MCP, return how the stations connect, checks and `testOnly` pieces
apart. Each of the `roads` is a pair of stations (`between`) with the `data` the table says passes between them, each
`confirmed` or not by the code, and how the code of one `uses` the other: the number of `files` that import, launch or
query it (their names when `piece` is given), whether it `launches` it, and the `tables` of its database it touches and
how. `parts` gives each station's lines, what it `uses` and what it is `usedBy`. `shape` sums up the whole map: `parts`,
`roads`, the `largest` station and its share of the code, roads the code uses with no data named on them (`unnamed`),
data declared between stations whose code never meets (`unused`: it may pass through a file or a third station), and
`loops`, groups of stations that each depend on all the others.

## Inside a station

`GET /inside?piece=NAME[&file=FILE]`, and `crete_inside` over MCP, return what one station looks like inside. All of it
is read from the code and git and none is declared, so it is true however the code is arranged: `size`, `unread` (files
no reader sees into) and `files`, largest first. Each file has its `lines`, the `commits` that changed it and when the
`last` one was; the station's own files it `uses` and is `usedBy`; the other stations it uses (`parts`) and those whose
code imports it (`usedByParts`); its `libraries` and `programs`; and its `tables`, each with `how` its SQL touches it
(`creates`, `alters`, `writes`, `reads`) and `part` when another station creates it, which is a dependency the map does
not show. `declares` lists its largest five functions, methods, classes and multi-line values with their `line`,
`lines` and tables; with `file`, all of them (`declared` is how many there are).

Tests are counted in `testLines` and not listed. SQL is seen when one string holds the whole statement; a table named
by a computed value is not. In Rust, a file uses another when its code names an item of it, and a path inside a macro's
arguments is not seen. Commits are counted under a file's present name.

## Work under way

Each station and box lists its `work`: the workspaces (`packages/workspace/workspace.mjs`, under
`$CRETE_WORKSPACES/<repository>/`, default `$CRETE_HOME/workspaces`) whose branch changes a file it owns, measured
from git, never claimed. Each entry has `name` (the branch), `files` (the station's files it changed against `main`,
committed or not), `at` (when one last changed) and, when the gate's ledger in `<workspaces>/<repository>/.gate`
holds a proposal for the branch's tip, `gate`: `state`, `reason` and `waiting` (not yet decided). `crete_work` lists
every workspace with the stations it touches. The page draws it in purple above the box: ⚒ changing, ⏳ at the gate,
✗ refused, ↻ `main` moved before it could land.

## Proposals

A proposal is a plan in `proposals/<name>.json` at the repository's root: `why` (the hypothesis), `checks` (check
pieces, or pieces with their own check, that must pass for it to have worked) and `table`, a JSON merge patch
(RFC 7386) of `structure.json` in its own schema: objects merge, lists replace, `null` removes. The patched table is
validated and scanned like the table.

`GET /proposals` and `crete_proposals` measure each one against the code: `items` (each new piece, built once a
tracked file is its; each removal, done once none is; each newly linked pair of pieces, built once code in one uses the
other), `checks` with their last results (`not measured` when absent or stale), and `problems`: the checker's findings
against the patched table that it does not have against the table, apart from a new piece owning no files yet. Status
is `invalid`, `not started`, `building`, `contradicted` (there are problems), `built`, `failed` (a named check did
not pass) or `worked` (every named check passed on the current code).

`GET /page?proposal=NAME` (and `crete_page` with `proposal`) is the page of the patched table: boxes it adds are
`proposed` (with status `planned` while none of their files exist), boxes of pieces it removes are kept and marked
`removed`, and each arrow lists in `proposed` the data names it adds. The page draws these in teal and red and lists
the proposals in the side panel. Turning a proposal into the table is the owner's act, through the gate.

## Measured state

Running a check runs the repository's own code, so the server runs none unless it was started with `--run-checks`;
without it, pages show stored results only and every other check as not measured. The MCP server never runs a check.
With `--run-checks`, the server runs a check's `command` only when its table row declares `safe: true`, one at a time,
from the repository root, with a 30-minute limit and, like the gate, only `PATH`, `HOME`, `TMPDIR`, `LANG` and the Rust
folders of the environment it was started in. A piece's own check is measured the same way, by its
`check.command` when `check.safe` is true, and its result is kept under the piece's name. It runs every safe check
with no result, and reruns one when its result becomes stale.
A result is stale when the command changed, or when a commit since the result changed a file owned by the check or
by a piece it guards; for a piece's own check, a file the piece owns. Unsafe checks are never run here and stay
unmeasured. A failed result is not retried until it becomes stale.

Each result records `command`, `result` (`passed`, `failed` or `timeout`), `exitCode`, `at` (start, ms), `durationMs`,
`head` (the commit checked out when it started) and the last 8000 characters of output. Results are kept in
`<git common dir>/crete/checks.json`. A landing writes the results of the checks its gate ran there
too, and a running view takes them in: the later result of a check counts. A check runs on the working tree, so uncommitted edits present when it started
are part of what it measured.

The page needs network access to load Excalidraw, React and ELK from esm.sh.
