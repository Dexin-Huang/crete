// The landing record is a precondition of the move: a landing whose Decision and audit record cannot be built is
// rejected, and `main` does not move.
//
// This is the one case behind the gate's test seam (`unrecordable-landing`): the real `decide` and ledger cannot
// produce an unrecordable Decision, and nothing outside the gate can make them (verify-1 had to break `decide` in a
// scratch copy to see it). The test drives the real command lines; the seam only empties the Decision's checks.
import assert from "node:assert/strict";
import { test } from "node:test";
import { validateDecision } from "@crete/protocol";
import { commit, expectExit, proposal, readMain, runGate, setup } from "./lib/harness.mjs";

test("a landing whose record cannot be built is rejected; main does not move and no landed row is written", async (t) => {
	const state = setup(t, "unrecordable");
	const candidate = commit(state, state.base, { "x.txt": "x\n" });
	expectExit(await runGate(state, "submit", proposal(state, { candidate })), 0);
	const run = await runGate(state, "run", undefined, { seam: ["unrecordable-landing"] });
	assert.equal(readMain(state), state.base, `main moved although the landing could not be recorded (gate run: exit ${run.code}, ${run.stderr.trim()})`);
	expectExit(run, 0);
	const reply = (await runGate(state, "decision", { type: "GetDecision", version: 1, proposalId: "proposal-1" })).lines[0];
	assert.equal(reply.state, "rejected");
	assert.match(reply.decision.reason, /the landing cannot be recorded/);
	assert.ok(validateDecision(reply.decision).ok);
	const audit = (await runGate(state, "audit", undefined)).lines;
	assert.equal(audit.filter((row) => row.event === "landed").length, 0);
	assert.deepEqual(
		audit.filter((row) => row.event === "move").map((row) => `${row.from}->${row.to}`),
		["received->checking", "checking->passed", "passed->landing", "landing->rejected"],
	);
});
