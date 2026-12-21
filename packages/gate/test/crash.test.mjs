// Crashes: `gate` in a child process killed with SIGKILL at a named point, then a fresh process reopening the ledger.
// Required tests 7 and 8 of docs/PROTOCOL.md, a kill during `checking`, a kill right after `received`, and the
// single-owner lock.
import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { validateDecision } from "@crete/protocol";
import { Gate, LEDGER_FILE, RULEBOOK_PATH } from "../src/index.mjs";
import { commit, daemonCheck, expectExit, git, pass, processesWith, proposal, readMain, rulebook, runGate, setup, startGate, until } from "./lib/harness.mjs";

const decisionOf = (state, proposalId = "proposal-1") => runGate(state, "decision", { type: "GetDecision", version: 1, proposalId }).then((r) => r.lines[0]);

/** A proposal submitted through the command line, then `gate run` killed at `killAt`. */
async function submitAndKill(state, message, killAt, seam = []) {
	const submitted = await runGate(state, "submit", message);
	expectExit(submitted, 0);
	assert.equal(submitted.lines[0].state, "received");
	return runGate(state, "run", undefined, { killAt, seam });
}

/** The ledger's audit rows, read from the file without opening the gate (so without recovering anything). */
function auditOf(state, proposalId = "proposal-1") {
	const db = new DatabaseSync(join(state.dir, LEDGER_FILE), { readOnly: true });
	try {
		return db
			.prepare("SELECT * FROM audit WHERE proposal_id = ? ORDER BY seq")
			.all(proposalId)
			.map((row) => ({ ...row, detail: JSON.parse(row.detail) }));
	} finally {
		db.close();
	}
}

test("required 7: killed in landing before main moved; main is now a third commit: stale, main untouched", async (t) => {
	const state = setup(t, "req7third");
	const candidate = commit(state, state.base, { "x.txt": "x\n" });
	await submitAndKill(state, proposal(state, { candidate }), "landing.recorded");
	const third = commit(state, state.base, { "other.txt": "someone else\n" });
	git(state.repo, ["update-ref", "refs/heads/main", third]);
	expectExit(await runGate(state, "recover"), 0);
	const reply = await decisionOf(state);
	assert.equal(reply.state, "stale");
	assert.match(reply.decision.reason, /main moved/);
	assert.ok(validateDecision(reply.decision).ok);
	assert.equal(readMain(state), third);
});

test("required 7: killed in landing before main moved; the rulebook changed: stale, and the reason says so", async (t) => {
	const state = setup(t, "req7rules");
	const candidate = commit(state, state.base, { "x.txt": "x\n" });
	await submitAndKill(state, proposal(state, { candidate }), "landing.recorded");
	// With the rulebook on main, a changed rulebook is main at a commit that changes the rulebook (the operator's act).
	const ruleChange = commit(state, state.base, { [RULEBOOK_PATH]: rulebook({ version: 2 }) });
	git(state.repo, ["update-ref", "refs/heads/main", ruleChange]);
	expectExit(await runGate(state, "recover"), 0);
	const reply = await decisionOf(state);
	assert.equal(reply.state, "stale");
	assert.match(reply.decision.reason, /the rulebook changed \(version 1 on the base, 2 on main\)/);
	assert.equal(readMain(state), ruleChange);
});

test("killed during checking: the check's processes and checkout survive the kill, not recovery; re-checked while main is the base", async (t) => {
	const state = setup(t, "checking");
	const rules = rulebook({ checks: [daemonCheck("daemon", state.token, { sleepMs: 100 })] });
	const base = commit(state, state.base, { [RULEBOOK_PATH]: rules }, "rules");
	git(state.repo, ["update-ref", "refs/heads/main", base]);
	const candidate = commit(state, base, { "x.txt": "x\n" });
	// keep-orphans turns off the wrapper's own cleanup on the gate's death, so recovery must do it.
	await submitAndKill(state, proposal(state, { base, candidate }), "check.spawned", ["keep-orphans"]);
	await until(() => processesWith(state.token).length > 0, 10_000, "the check's processes");
	await new Promise((resolve) => setTimeout(resolve, 500));
	assert.ok(processesWith(state.token).length > 0, "the check's processes outlived the gate");
	assert.ok(readdirSync(join(state.dir, "work")).length > 0, "the checkout outlived the gate");
	const recovered = await runGate(state, "recover");
	expectExit(recovered, 0);
	assert.deepEqual(
		recovered.lines.map((r) => r.state),
		["checking"],
	);
	assert.deepEqual(processesWith(state.token), [], "no check process survives recovery");
	assert.equal(readdirSync(join(state.dir, "work")).length, 0, "no checkout survives recovery");
	assert.ok(auditOf(state).some((row) => row.event === "cleaned" && row.detail.attempt === 1));
	const ran = await runGate(state, "run");
	expectExit(ran, 0);
	assert.equal(ran.lines[0].state, "landed", JSON.stringify(ran.lines[0]));
	assert.equal(readMain(state), candidate);
	assert.deepEqual(processesWith(state.token), []);
	const attempts = auditOf(state).filter((row) => row.event === "attempt").map((row) => row.detail.attempt);
	assert.deepEqual(attempts, [1, 2], "checked again as a new attempt");
});

test("killed during checking; main moved meanwhile: recovery cleans up and the proposal is stale", async (t) => {
	const state = setup(t, "checkstale");
	const rules = rulebook({ checks: [daemonCheck("daemon", state.token)] });
	const base = commit(state, state.base, { [RULEBOOK_PATH]: rules }, "rules");
	git(state.repo, ["update-ref", "refs/heads/main", base]);
	const candidate = commit(state, base, { "x.txt": "x\n" });
	await submitAndKill(state, proposal(state, { base, candidate }), "check.spawned", ["keep-orphans"]);
	await until(() => processesWith(state.token).length > 0, 10_000, "the check's processes");
	git(state.repo, ["update-ref", "refs/heads/main", commit(state, base, { "y.txt": "y\n" })]);
	const recovered = await runGate(state, "recover");
	expectExit(recovered, 0);
	assert.deepEqual(recovered.lines, []);
	assert.deepEqual(processesWith(state.token), []);
	assert.equal(readdirSync(join(state.dir, "work")).length, 0);
	assert.equal((await decisionOf(state)).state, "stale");
});

test("killed after checks were cleaned up, before passed was recorded: re-checked, then lands", async (t) => {
	const state = setup(t, "cleaned");
	const candidate = commit(state, state.base, { "x.txt": "x\n" });
	await submitAndKill(state, proposal(state, { candidate }), "checking.cleaned");
	assert.equal((await decisionOf(state)).state, "checking");
	const ran = await runGate(state, "run");
	assert.equal(ran.lines[0].state, "landed");
	assert.equal(readMain(state), candidate);
});

test("killed right after received was recorded: the next run screens and checks it", async (t) => {
	const state = setup(t, "received");
	const candidate = commit(state, state.base, { "x.txt": "x\n" });
	await runGate(state, "submit", proposal(state, { candidate }), { killAt: "submit.received" });
	assert.equal((await decisionOf(state)).state, "received");
	const again = await runGate(state, "submit", proposal(state, { candidate }));
	assert.equal(again.lines[0].state, "received", "a repeated submit returns the recorded state");
	const ran = await runGate(state, "run");
	assert.equal(ran.lines[0].state, "landed");
});

test("one live owner: a second process cannot open the ledger while the first lives; it can once the first is killed", async (t) => {
	const state = setup(t, "lock");
	const rules = rulebook({ checks: [daemonCheck("daemon", state.token)] });
	const base = commit(state, state.base, { [RULEBOOK_PATH]: rules }, "rules");
	git(state.repo, ["update-ref", "refs/heads/main", base]);
	const candidate = commit(state, base, { "x.txt": "x\n" });
	expectExit(await runGate(state, "submit", proposal(state, { base, candidate })), 0);
	const owner = startGate(state, "run", undefined, { killAt: "check.spawned" });
	t.after(() => owner.kill());
	assert.equal(await owner.point, "check.spawned");
	for (const command of ["recover", "run"]) {
		const second = await runGate(state, command);
		expectExit(second, 3);
		assert.equal(JSON.parse(second.stderr).code, "busy");
	}
	await assert.rejects(Gate.open({ dir: state.dir, repo: state.repo }), { name: "LedgerBusy" });
	assert.equal((await decisionOf(state)).state, "checking", "GetDecision reads the record while the owner lives");
	owner.kill();
	await owner.done;
	const third = await runGate(state, "recover");
	expectExit(third, 0);
	assert.deepEqual(processesWith(state.token), []);
	assert.ok(!existsSync(join(state.dir, "work")) || readdirSync(join(state.dir, "work")).length === 0);
});
