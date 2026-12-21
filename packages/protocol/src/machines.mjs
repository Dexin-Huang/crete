// The four state machines of docs/PROTOCOL.md, as data, and the one check of a move.
//
// Each machine lists its states, the first state, the final states, the successful final state, the states marked
// "May have left something" and the allowed moves. A move may carry:
// - `cleanup: true`: the move out of a "may have left something" state after which nothing is left (see README);
// - `requires`: a condition the page attaches to the move, stated as allowed values of one input. Only conditions on
//   a message or on another machine's state are data here; conditions on facts outside the protocol (where `main`
//   is, whether the rulebook changed, whether an owner is alive) are the owner's to check.
import { MoveError } from "./errors.mjs";

/**
 * The inputs a move's condition can name.
 * - `message`: the message the move is made on (`ResumeRun`, `CancelRun`).
 * - `runState`: the state of the run that owns a tool call.
 * - `proposalState`: the state of the proposal that a job in `proposing` sent.
 * @typedef {"message" | "runState" | "proposalState"} ConditionInput
 * @typedef {Partial<Record<ConditionInput, string>>} MoveContext
 * @typedef {{ readonly from: string, readonly to: string, readonly cleanup?: true,
 *   readonly requires?: Readonly<Partial<Record<ConditionInput, readonly string[]>>> }} Move
 * @typedef {{ readonly name: string, readonly owner: string, readonly initial: string, readonly states: readonly string[],
 *   readonly final: readonly string[], readonly successful: string, readonly mayHaveLeft: readonly string[],
 *   readonly moves: readonly Move[] }} Machine
 */

export const CONDITION_INPUTS = Object.freeze(["message", "runState", "proposalState"]);

function freeze(machine) {
	for (const move of machine.moves) {
		if (move.requires) for (const values of Object.values(move.requires)) Object.freeze(values);
		Object.freeze(move.requires);
		Object.freeze(move);
	}
	for (const key of ["states", "final", "mayHaveLeft", "moves"]) Object.freeze(machine[key]);
	return Object.freeze(machine);
}

/** A tool call (owner: worker). */
export const toolCall = freeze({
	name: "toolCall",
	owner: "worker",
	initial: "requested",
	states: ["requested", "started", "interrupted", "cleaned", "completed", "failed", "refused", "cancelled"],
	final: ["cleaned", "completed", "failed", "refused", "cancelled"],
	successful: "completed",
	mayHaveLeft: ["interrupted"],
	moves: [
		{ from: "requested", to: "started" },
		{ from: "requested", to: "refused" },
		// "The run stopped before this call started"; on crash "cancelled if the run is stopping".
		{ from: "requested", to: "cancelled", requires: { runState: ["stopping"] } },
		{ from: "started", to: "completed" },
		{ from: "started", to: "failed" },
		{ from: "started", to: "interrupted" },
		{ from: "interrupted", to: "cleaned", cleanup: true },
	],
});

/** A run: one unit, one task, one workspace, identified by run id and try number (owner: worker). */
export const run = freeze({
	name: "run",
	owner: "worker",
	initial: "created",
	states: [
		"created",
		"running",
		"stopping",
		"stopped",
		"sealing",
		"done",
		"cancelled",
		"limit",
		"unanswered",
		"blocked",
	],
	final: ["done", "cancelled", "limit", "unanswered", "blocked"],
	successful: "done",
	mayHaveLeft: ["stopping", "sealing"],
	moves: [
		{ from: "created", to: "running" },
		{ from: "created", to: "cancelled" },
		{ from: "running", to: "sealing" },
		{ from: "running", to: "stopping" },
		{ from: "running", to: "unanswered" },
		{ from: "stopping", to: "stopped", cleanup: true },
		{ from: "stopped", to: "running", requires: { message: ["ResumeRun"] } },
		{ from: "stopped", to: "cancelled", requires: { message: ["CancelRun"] } },
		{ from: "stopped", to: "limit" },
		{ from: "stopped", to: "blocked" },
		{ from: "sealing", to: "done", cleanup: true },
		{ from: "sealing", to: "stopping" },
	],
});

/** A job: a piece of work that may take several runs (owner: coordinator). */
export const job = freeze({
	name: "job",
	owner: "coordinator",
	initial: "queued",
	states: ["queued", "launching", "active", "proposing", "releasing", "landed", "failed", "cancelled"],
	final: ["landed", "failed", "cancelled"],
	successful: "landed",
	mayHaveLeft: ["launching", "releasing"],
	moves: [
		{ from: "queued", to: "launching" },
		{ from: "queued", to: "cancelled" },
		{ from: "launching", to: "active" },
		{ from: "launching", to: "releasing" },
		{ from: "active", to: "proposing" },
		{ from: "active", to: "releasing" },
		// "It cannot be cancelled until the gate returns a final decision."
		{ from: "proposing", to: "releasing", requires: { proposalState: ["landed", "rejected", "stale"] } },
		{ from: "releasing", to: "queued", cleanup: true },
		{ from: "releasing", to: "landed", cleanup: true, requires: { proposalState: ["landed"] } },
		{ from: "releasing", to: "failed", cleanup: true },
		{ from: "releasing", to: "cancelled", cleanup: true },
	],
});

/** A proposal: a sealed result offered for `main` (owner: gate). */
export const proposal = freeze({
	name: "proposal",
	owner: "gate",
	initial: "received",
	states: ["received", "checking", "passed", "landing", "landed", "rejected", "stale"],
	final: ["landed", "rejected", "stale"],
	successful: "landed",
	mayHaveLeft: ["checking", "landing"],
	moves: [
		{ from: "received", to: "checking" },
		{ from: "received", to: "rejected" },
		{ from: "received", to: "stale" },
		{ from: "checking", to: "passed", cleanup: true },
		{ from: "checking", to: "rejected", cleanup: true },
		{ from: "checking", to: "stale", cleanup: true },
		{ from: "passed", to: "landing" },
		{ from: "passed", to: "stale" },
		{ from: "landing", to: "landed", cleanup: true },
		{ from: "landing", to: "stale", cleanup: true },
		{ from: "landing", to: "rejected", cleanup: true },
	],
});

/** The four machines by name. */
export const machines = Object.freeze({ toolCall, run, job, proposal });

/** @param {Machine | string} machine */
function resolve(machine) {
	const found = typeof machine === "string" ? machines[machine] : machine;
	if (!found || !Object.values(machines).includes(found)) throw new TypeError(`not a protocol machine: ${String(machine?.name ?? machine)}`);
	return found;
}

/** Whether `state` is a final state of `machine`. */
export function isFinal(machine, state) {
	return resolve(machine).final.includes(state);
}

/** The table's move from `from` to `to`, ignoring its condition, or undefined. */
export function findMove(machine, from, to) {
	return resolve(machine).moves.find((move) => move.from === from && move.to === to);
}

/**
 * Whether `machine` may move from `from` to `to`. A move that carries a condition is allowed only when `context` gives
 * the named input one of the allowed values.
 * @param {Machine | string} machine a machine object or its name
 * @param {string} from
 * @param {string} to
 * @param {MoveContext} [context]
 * @returns {{ ok: true, move: Move } | { ok: false, error: MoveError }}
 */
export function checkMove(machine, from, to, context = {}) {
	const m = resolve(machine);
	const refuse = (code, detail) => ({ ok: false, error: new MoveError(code, m.name, String(from), String(to), detail) });
	if (!m.states.includes(from)) return refuse("unknown_state", `${String(from)} is not a ${m.name} state`);
	if (!m.states.includes(to)) return refuse("unknown_state", `${String(to)} is not a ${m.name} state`);
	if (m.final.includes(from)) return refuse("final", `${from} is final`);
	const move = findMove(m, from, to);
	if (!move) return refuse("not_allowed", "no such move");
	for (const [input, allowed] of Object.entries(move.requires ?? {})) {
		if (!allowed.includes(context[input])) return refuse("condition", `requires ${input} ${allowed.join(" or ")}, got ${String(context[input])}`);
	}
	return { ok: true, move };
}
