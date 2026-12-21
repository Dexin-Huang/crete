// The four tables, tested against the five rules at the top of docs/PROTOCOL.md, and the move check.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { CONDITION_INPUTS, checkMove, isFinal, MoveError, machines } from "../src/index.mjs";

const all = Object.values(machines);

/** States reachable from `start` along `moves`, never entering a state in `avoid`. Conditions are ignored. */
function reachable(moves, start, avoid = new Set()) {
	const seen = new Set([start]);
	const queue = [start];
	while (queue.length > 0) {
		const state = queue.shift();
		for (const move of moves) {
			if (move.from === state && !seen.has(move.to) && !avoid.has(move.to)) {
				seen.add(move.to);
				queue.push(move.to);
			}
		}
	}
	return seen;
}

for (const machine of all) {
	describe(`${machine.name} machine`, () => {
		const marked = new Set(machine.mayHaveLeft);

		test("the table is well formed", () => {
			const states = new Set(machine.states);
			assert.equal(states.size, machine.states.length, "no state listed twice");
			assert.ok(states.has(machine.initial));
			for (const state of [...machine.final, ...machine.mayHaveLeft, machine.successful]) assert.ok(states.has(state), state);
			assert.ok(machine.final.includes(machine.successful));
			const pairs = new Set();
			for (const move of machine.moves) {
				assert.ok(states.has(move.from) && states.has(move.to), `${move.from} -> ${move.to}`);
				assert.notEqual(move.from, move.to, "no move to the same state");
				const key = `${move.from}->${move.to}`;
				assert.ok(!pairs.has(key), `${key} listed once`);
				pairs.add(key);
				if (move.cleanup) assert.ok(marked.has(move.from), `${key}: cleanup moves leave a "may have left something" state`);
				for (const [input, values] of Object.entries(move.requires ?? {})) {
					assert.ok(CONDITION_INPUTS.includes(input), `${key}: condition on ${input}`);
					assert.ok(values.length > 0);
				}
			}
			assert.ok(Object.isFrozen(machine) && Object.isFrozen(machine.moves) && machine.moves.every(Object.isFrozen));
		});

		test("rule 5: every final state has no moves out, and the check refuses every move out of one", () => {
			for (const state of machine.final) {
				assert.deepEqual(machine.moves.filter((move) => move.from === state), [], state);
				for (const to of machine.states) {
					const result = checkMove(machine, state, to, { message: "ResumeRun" });
					assert.equal(result.ok, false);
					assert.equal(result.error.code, "final", `${state} -> ${to}`);
				}
			}
		});

		test("every state is reachable from the first", () => {
			assert.deepEqual([...reachable(machine.moves, machine.initial)].sort(), [...machine.states].sort());
		});

		test("every state that is not final can still reach a final state", () => {
			for (const state of machine.states) {
				if (isFinal(machine, state)) continue;
				assert.ok([...reachable(machine.moves, state)].some((s) => isFinal(machine, s)), state);
			}
		});

		test("rule 3: every 'may have left something' state has a move to a state that is not so marked", () => {
			assert.ok(machine.mayHaveLeft.length > 0);
			for (const state of machine.mayHaveLeft) {
				assert.ok(machine.moves.some((move) => move.from === state && !marked.has(move.to)), state);
				assert.ok(!isFinal(machine, state), `${state} is not final`);
			}
		});

		test("rule 3: from every 'may have left something' state a cleanup move is reachable", () => {
			for (const state of machine.mayHaveLeft) {
				const ahead = reachable(machine.moves, state);
				assert.ok(machine.moves.some((move) => move.cleanup && ahead.has(move.from)), state);
			}
		});

		test("rule 3: no path from a 'may have left something' state reaches a final state unless its last such state is left by a cleanup move", () => {
			// A move out of a marked state that is not a cleanup and leads to an unmarked state hands what may be left to
			// that state; from there, no final state may be reached without passing another marked state first.
			for (const move of machine.moves) {
				if (!marked.has(move.from) || move.cleanup || marked.has(move.to)) continue;
				const ahead = reachable(machine.moves, move.to, marked);
				assert.ok(![...ahead].some((s) => isFinal(machine, s)), `${move.from} -> ${move.to} reaches a final state without a cleanup`);
			}
		});

		test("rule 3: without its cleanup moves, a 'may have left something' state cannot reach the successful final state", () => {
			for (const state of machine.mayHaveLeft) {
				const cleanups = machine.moves.filter((move) => move.from === state && move.cleanup);
				if (cleanups.length === 0) continue;
				const rest = machine.moves.filter((move) => !cleanups.includes(move));
				assert.ok(!reachable(rest, state).has(machine.successful), `${state} reaches ${machine.successful} without its cleanup`);
			}
		});
	});
}

describe("conditions and cleanup the page requires", () => {
	test("tool call: an interrupted call never reaches completed (a cleaned call is never continued)", () => {
		assert.ok(!reachable(machines.toolCall.moves, "interrupted").has("completed"));
		assert.deepEqual([...reachable(machines.toolCall.moves, "interrupted")].sort(), ["cleaned", "interrupted"]);
	});

	test("run: from stopping, done is reached only through stopped and a ResumeRun", () => {
		const { moves } = machines.run;
		assert.ok(reachable(moves, "stopping").has("done"));
		assert.ok(!reachable(moves.filter((m) => !(m.from === "stopping" && m.to === "stopped")), "stopping").has("done"));
		const withoutResume = moves.filter((m) => m.requires?.message?.[0] !== "ResumeRun");
		assert.ok(!reachable(withoutResume, "stopping").has("done"));
		assert.ok(!reachable(withoutResume, "stopped").has("running"));
	});

	test("run: done only from sealing", () => {
		assert.deepEqual(machines.run.moves.filter((m) => m.to === "done").map((m) => m.from), ["sealing"]);
	});

	test("run: the final states are done, cancelled, limit, unanswered and blocked; a stopped run not resumed ends cancelled on CancelRun", () => {
		assert.deepEqual([...machines.run.final].sort(), ["blocked", "cancelled", "done", "limit", "unanswered"]);
		assert.ok(!machines.run.states.includes("interrupted"));
		assert.deepEqual(machines.run.moves.find((m) => m.from === "stopped" && m.to === "cancelled").requires, { message: ["CancelRun"] });
	});

	test("job: landed only through releasing, after the proposal landed", () => {
		const { moves } = machines.job;
		assert.ok(!reachable(moves, "queued", new Set(["releasing"])).has("landed"));
		assert.deepEqual(moves.filter((m) => m.to === "landed").map((m) => [m.from, m.requires]), [["releasing", { proposalState: ["landed"] }]]);
		// A slot returns to free only by the move out of releasing: every final state is entered from releasing (or queued, before any slot).
		for (const move of moves.filter((m) => isFinal(machines.job, m.to))) assert.ok(["releasing", "queued"].includes(move.from), `${move.from} -> ${move.to}`);
	});

	test("job: proposing leaves only on the gate's final decision", () => {
		for (const proposalState of ["received", "checking", "passed", "landing"]) {
			const result = checkMove("job", "proposing", "releasing", { proposalState });
			assert.equal(result.ok, false);
			assert.equal(result.error.code, "condition");
		}
		for (const proposalState of machines.proposal.final) assert.equal(checkMove("job", "proposing", "releasing", { proposalState }).ok, true);
	});

	test("proposal: landed only from landing, and landing only from passed", () => {
		const { moves } = machines.proposal;
		assert.deepEqual(moves.filter((m) => m.to === "landed").map((m) => m.from), ["landing"]);
		assert.deepEqual(moves.filter((m) => m.to === "landing").map((m) => m.from), ["passed"]);
		assert.deepEqual(moves.filter((m) => m.to === "passed").map((m) => m.from), ["checking"]);
	});

	test("proposal: rejected from received, checking, or landing (a landing that cannot be recorded), never from passed", () => {
		const { moves } = machines.proposal;
		assert.deepEqual(moves.filter((m) => m.to === "rejected").map((m) => m.from), ["received", "checking", "landing"]);
		assert.equal(checkMove(machines.proposal, "landing", "rejected").ok, true);
		assert.equal(checkMove(machines.proposal, "passed", "rejected").ok, false);
	});
});

describe("checkMove", () => {
	test("allows a move in the table and returns it", () => {
		const result = checkMove("toolCall", "requested", "started");
		assert.equal(result.ok, true);
		assert.deepEqual(result.move, { from: "requested", to: "started" });
		assert.equal(checkMove(machines.proposal, "landing", "landed").ok, true);
	});

	test("refuses a move not in the table with a typed error naming machine, from and to", () => {
		const result = checkMove("run", "running", "done");
		assert.equal(result.ok, false);
		assert.ok(result.error instanceof MoveError);
		assert.deepEqual(
			{ code: result.error.code, machine: result.error.machine, from: result.error.from, to: result.error.to },
			{ code: "not_allowed", machine: "run", from: "running", to: "done" },
		);
	});

	test("refuses unknown states", () => {
		assert.equal(checkMove("job", "nowhere", "queued").error.code, "unknown_state");
		assert.equal(checkMove("job", "queued", "nowhere").error.code, "unknown_state");
		assert.equal(checkMove("job", "queued", "toString").error.code, "unknown_state");
	});

	test("run: stopped -> running only on ResumeRun", () => {
		assert.equal(checkMove("run", "stopped", "running").error.code, "condition");
		assert.equal(checkMove("run", "stopped", "running", { message: "CancelRun" }).error.code, "condition");
		assert.equal(checkMove("run", "stopped", "running", { message: "ResumeRun" }).ok, true);
	});

	test("run: stopped -> cancelled only on CancelRun", () => {
		assert.equal(checkMove("run", "stopped", "cancelled").error.code, "condition");
		assert.equal(checkMove("run", "stopped", "cancelled", { message: "CancelRun" }).ok, true);
	});

	test("tool call: requested -> cancelled only while the run is stopping", () => {
		assert.equal(checkMove("toolCall", "requested", "cancelled", { runState: "running" }).error.code, "condition");
		assert.equal(checkMove("toolCall", "requested", "cancelled", { runState: "stopping" }).ok, true);
	});

	test("job: releasing -> landed only when the proposal landed", () => {
		assert.equal(checkMove("job", "releasing", "landed", { proposalState: "rejected" }).error.code, "condition");
		assert.equal(checkMove("job", "releasing", "landed", { proposalState: "landed" }).ok, true);
	});

	test("rejects something that is not one of the four machines", () => {
		assert.throws(() => checkMove("workflow", "a", "b"), TypeError);
		assert.throws(() => checkMove({ ...machines.run }, "created", "running"), TypeError);
	});
});
