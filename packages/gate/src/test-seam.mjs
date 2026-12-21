// The gate's only test seam. Off unless GATE_TEST_SEAM is set; nothing else in the gate reads a test switch.
//
// It is used only by the package's own tests, for moments too short to hit from outside or paired with conditions no
// journey sets up (main moved by another writer while checking): the points `submit.received`, `checking.attempt`,
// `checkout.spawned` (the attempt's clone), `check.spawned`, `checking.cleaned`, `checking.passed` and
// `landing.recorded`. The verification journeys never set it; they kill the real gate from outside (the moment after
// `main` moves is one of theirs: journey 7 holds it open with a busy ledger and kills the gate there, so it has no point here).
//
// GATE_TEST_SEAM is a comma-separated list of entries:
// - `kill:<point>`, or `kill:<point>@n` for its n-th pass in this process: at that point the process writes one line
//   `{"gateKill":"<point>"}` to stderr, synchronously, and freezes its event loop until the test's SIGKILL lands (60 s
//   at most, then it exits with code 70). Child processes it already started keep running.
// - `pause:<point>:<ms>`: at that point the process writes `{"gatePause":"<point>"}` and blocks for `ms`, so a test can
//   act (move `main`, set the stop switch) in that window; then it carries on.
// - `keep-orphans`: a check's wrapper does not kill its group when the gate dies, so a test can show recovery does.
// - `slow-clone:<seconds>`: the attempt's clone is held that long, so a test can kill the gate while it runs.
// - `unrecordable-landing`: the landed Decision is built with no checks (as from a ledger that lost the attempt's
//   results), so it cannot be validated: the one way to show that a landing whose record cannot be built never moves
//   `main`. The real `decide` and ledger cannot produce such a Decision, and nothing outside the gate can.
import { writeSync } from "node:fs";

const entries = (process.env.GATE_TEST_SEAM ?? "").split(",").filter(Boolean);
let kill;
const pauses = new Map();
let orphans = false;
let slowClone;
let unrecordable = false;
for (const entry of entries) {
	const [kind, ...rest] = entry.split(":");
	if (kind === "kill") kill = parseKill(rest.join(":"));
	else if (kind === "pause") pauses.set(rest[0], Number(rest[1]));
	else if (kind === "keep-orphans") orphans = true;
	else if (kind === "slow-clone") slowClone = rest[0];
	else if (kind === "unrecordable-landing") unrecordable = true;
	else throw new Error(`GATE_TEST_SEAM: unknown entry ${entry}`);
}
const seen = new Map();
const freezer = new Int32Array(new SharedArrayBuffer(4));

function parseKill(value) {
	const at = value.lastIndexOf("@");
	if (at > 0 && /^[1-9][0-9]*$/.test(value.slice(at + 1))) return { name: value.slice(0, at), nth: Number(value.slice(at + 1)) };
	return { name: value, nth: 1 };
}

/** Pass the named point. */
export function point(name) {
	const ms = pauses.get(name);
	if (ms > 0) {
		writeSync(2, `${JSON.stringify({ gatePause: name })}\n`);
		Atomics.wait(freezer, 0, 0, ms);
	}
	if (kill === undefined || kill.name !== name) return;
	const count = (seen.get(name) ?? 0) + 1;
	seen.set(name, count);
	if (count !== kill.nth) return;
	writeSync(2, `${JSON.stringify({ gateKill: name })}\n`);
	Atomics.wait(freezer, 0, 0, 60_000);
	writeSync(2, `${JSON.stringify({ gateKillMissed: name })}\n`);
	process.exit(70);
}

/** Whether a check's wrapper keeps its group alive when the gate dies. */
export const keepOrphans = () => orphans;

/** Seconds to hold the attempt's clone, or undefined. */
export const slowCloneSeconds = () => slowClone;

/** Whether the landed Decision is to be built without checks (unrecordable). */
export const unrecordableLanding = () => unrecordable;
