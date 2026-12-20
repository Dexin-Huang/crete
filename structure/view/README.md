# The owner's view

```sh
node structure/view/server.mjs [ROOT] [--port 4180]
```

Serves a live view of one governed repository at `http://127.0.0.1:PORT/`. Each folder of the piece tree is one
page; double-clicking a box opens that folder's page, and the trail at the top leads back. Pages are drawn only
from `structure.json` and the scanned code, laid out automatically, and cannot be edited.

## A page

`GET /page?folder=FOLDER` (default `.`) returns the page as JSON. This is the same data the picture shows, for agents:

- `boxes`: the folders one step below `FOLDER`; a box for the pieces that own `FOLDER` itself (`self`); and, marked
  `outside`, every folder outside the subtree that one of these pieces is connected to, taken at the level where its
  path splits from `FOLDER` (or the outside piece's own folder when that folder contains `FOLDER`). Each box lists its
  `pieces`, the outside inputs it reads (`ins`) and the deliverables it produces (`outs`). `own` marks a box standing
  only for the pieces that own its folder itself: the `self` box, or an outside folder containing `FOLDER`.
- `everyone`: inputs read by every inside box, removed from their `ins`.
- `arrows`: artifact flows and code use (`import`, `launch`) between boxes on the page. Guards are not arrows: a box's
  `checks` are the check pieces inside it and the check pieces guarding a piece inside it.
- `status`: `failed` when any check's last result is not `passed`; `passed` when every check has passed; `unmeasured`
  when some check has no result; `unwatched` when no check concerns the box; `outside` for outside boxes.

## Measured state

The server runs a check's `command` only when its table row declares `safe: true`, one at a time, from the repository
root, with a 30-minute limit. It runs every safe check with no result, and reruns one when its result becomes stale.
A result is stale when the command changed, or when a commit since the result changed a file owned by the check or
by a piece it guards. Unsafe checks are never run here and stay unmeasured. A failed result is not retried until it
becomes stale.

Each result records `command`, `result` (`passed`, `failed` or `timeout`), `exitCode`, `at` (start, ms), `durationMs`,
`head` (the commit checked out when it started) and the last 8000 characters of output. Results are kept in
`<git common dir>/crete/checks.json`. A check runs on the working tree, so uncommitted edits present when it started
are part of what it measured.

The page needs network access to load Excalidraw, React and ELK from esm.sh.
