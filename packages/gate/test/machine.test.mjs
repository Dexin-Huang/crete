// The proposal machine in one process: landing, rejection by checks, the received-state refusals (required test 9),
// two proposals on one base, fast-forward only, and what the gate leaves behind.
import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { checkMove, proposal as machine, validateDecision, validateGetDecisionReply } from "@crete/protocol";
import { RULEBOOK_PATH, TESTS_CHECK } from "../src/index.mjs";
import { commit, daemonCheck, expectExit, failing, git, land, needsFile, open, pass, processesWith, proposal, readMain, rulebook, runGate, setup } from "./lib/harness.mjs";

/** Every audit move of a proposal replays as legal moves of the protocol's table from `received`. */
function checkAuditMoves(gate, proposalId) {
	let state = machine.initial;
	for (const row of gate.audit(proposalId)) {
		if (row.event === "received") assert.equal(row.to_state, machine.initial);
		if (row.event !== "move" && row.event !== "landed") continue;
		assert.equal(row.from_state, state, `audit move from ${row.from_state} starts where the proposal was (${state})`);
		assert.ok(checkMove(machine, row.from_state, row.to_state).ok, `${row.from_state} -> ${row.to_state}`);
		state = row.to_state;
	}
	return state;
}

test("a passing proposal lands: main is the candidate; the audit row is complete; the Decision validates", async (t) => {
	const state = setup(t, "lands", { rules: rulebook({ checks: [pass("unit"), needsFile("has-feature", "feature.txt"), pass("lint", { required: false })], tests: { paths: ["test/**"] } }) });
	const candidate = commit(state, state.base, { "feature.txt": "new\n" });
	const gate = await open(t, state);
	const submitted = gate.submit(proposal(state, { candidate }));
	assert.equal(submitted.state, "received");
	assert.ok(validateGetDecisionReply(submitted).ok);
	const replies = await gate.run();
	assert.equal(replies.length, 1);
	const reply = gate.reply("proposal-1");
	assert.ok(validateGetDecisionReply(reply).ok, JSON.stringify(reply));
	assert.equal(reply.state, "landed", JSON.stringify(reply));
	assert.ok(validateDecision(reply.decision).ok);
	assert.equal(reply.decision.main, candidate);
	assert.deepEqual(
		reply.decision.checks.map((c) => [c.name, c.result, c.required]),
		[
			[TESTS_CHECK, "passed", true],
			["unit", "passed", true],
			["has-feature", "passed", true],
			["lint", "passed", false],
		],
		"the Decision lists every check and whether it is required",
	);
	assert.equal(readMain(state), candidate);
	assert.equal(checkAuditMoves(gate, "proposal-1"), "landed");
	const landed = gate.audit("proposal-1").filter((row) => row.event === "landed");
	assert.equal(landed.length, 1);
	const record = landed[0].detail;
	assert.equal(record.proposalId, "proposal-1");
	assert.equal(record.jobId, "job-1");
	assert.equal(record.runId, "run-1");
	assert.equal(record.try, 1);
	assert.equal(record.base, state.base);
	assert.equal(record.candidate, candidate);
	assert.equal(record.rulebookVersion, 1);
	assert.deepEqual(
		record.checks.map((c) => [c.name, c.result, c.required]),
		[
			[TESTS_CHECK, "passed", true],
			["unit", "passed", true],
			["has-feature", "passed", true],
			["lint", "passed", false],
		],
	);
	for (const check of record.checks.slice(1)) {
		assert.equal(check.exitCode, 0);
		assert.equal(typeof check.durationMs, "number");
		assert.equal(check.runner, "host");
	}
	assert.equal(gate.getDecision({ type: "GetDecision", version: 1, proposalId: "proposal-1" }).state, "landed");
});

for (const [name, check, result, why] of [
	["a failing check", failing("unit", 3), "failed", /unit exit 3/],
	["a timed-out check", { name: "unit", run: ["sh", "-c", "sleep 30"], timeoutMs: 300 }, "failed", /timed out after 300 ms/],
	["a check command that does not exist", { name: "unit", run: ["crete-no-such-command"], timeoutMs: 5000 }, "not-run", /command not found/],
]) {
	test(`${name}: rejected, main unmoved, full result recorded`, async (t) => {
		const state = setup(t, "reject", { rules: rulebook({ checks: [check] }) });
		const candidate = commit(state, state.base, { "x.txt": "x\n" });
		const gate = await open(t, state);
		const started = Date.now();
		const reply = await land(gate, proposal(state, { candidate }));
		assert.equal(reply.state, "rejected");
		assert.ok(validateDecision(reply.decision).ok);
		assert.deepEqual(reply.decision.checks, [{ name: "unit", result, required: true }]);
		assert.match(reply.decision.reason, why);
		assert.equal(readMain(state), state.base);
		const [recorded] = gate.results("proposal-1");
		assert.equal(recorded.result, result);
		assert.ok(Date.now() - started < 15_000);
		assert.equal(checkAuditMoves(gate, "proposal-1"), "rejected");
	});
}

test("checks run on the exact candidate, in a clean checkout, and nothing they start outlives them", async (t) => {
	const state = setup(t, "exact", { rules: rulebook({ checks: [needsFile("feature", "feature.txt")] }) });
	// The daemon check names this test's token, so the rulebook is written after setup, as a commit `main` moves to.
	// runAllChecks: the daemon check runs although `feature` failed before it, so its leftover process can be looked for.
	const rules = rulebook({ runAllChecks: true, checks: [needsFile("feature", "feature.txt"), daemonCheck("daemon", state.token, { sleepMs: 10 })] });
	const base = commit(state, state.base, { [RULEBOOK_PATH]: rules }, "rules");
	git(state.repo, ["update-ref", "refs/heads/main", base]);
	const withFile = commit(state, base, { "feature.txt": "yes\n" });
	const without = commit(state, base, { "other.txt": "no\n" });
	const gate = await open(t, state);
	const rejected = await land(gate, proposal(state, { n: 1, base, candidate: without }));
	assert.equal(rejected.state, "rejected");
	assert.deepEqual(rejected.decision.checks, [
		{ name: "feature", result: "failed", required: true },
		{ name: "daemon", result: "passed", required: true },
	]);
	assert.deepEqual(processesWith(state.token), [], "the background process a check left is gone");
	const landed = await land(gate, proposal(state, { n: 2, base, candidate: withFile }));
	assert.equal(landed.state, "landed", JSON.stringify(landed));
	assert.deepEqual(processesWith(state.token), []);
	assert.ok(!existsSync(join(state.dir, "work")) || readdirSync(join(state.dir, "work")).length === 0, "no checkout is left");
});

test("required 9: a repeated proposal id returns the first decision without checking again", async (t) => {
	const state = setup(t, "repeat");
	const candidate = commit(state, state.base, { "x.txt": "x\n" });
	const gate = await open(t, state);
	const first = await land(gate, proposal(state, { candidate }));
	assert.equal(first.state, "landed");
	const audit = gate.audit().length;
	const again = gate.submit(proposal(state, { candidate }));
	assert.deepEqual(again, first);
	assert.deepEqual(await gate.run(), []);
	assert.equal(gate.audit().length, audit, "nothing was recorded or checked again");
	assert.equal(readMain(state), candidate);
	assert.throws(() => gate.submit({ ...proposal(state, { candidate }), runId: "run-other" }), { name: "GateError", code: "conflict" });
});

test("required 9: a new proposal for a landed job, and for a landed candidate, is rejected as a duplicate", async (t) => {
	const state = setup(t, "dup");
	const candidate = commit(state, state.base, { "x.txt": "x\n" });
	const gate = await open(t, state);
	assert.equal((await land(gate, proposal(state, { n: 1, candidate }))).state, "landed");
	const next = commit(state, candidate, { "y.txt": "y\n" });
	const sameJob = gate.submit(proposal(state, { n: 2, base: candidate, candidate: next, jobId: "job-1" }));
	assert.equal(sameJob.state, "rejected");
	assert.match(sameJob.decision.reason, /duplicate: job job-1 already landed \(proposal-1\)/);
	const sameCandidate = gate.submit(proposal(state, { n: 3, candidate }));
	assert.equal(sameCandidate.state, "rejected");
	assert.match(sameCandidate.decision.reason, /duplicate: candidate .* already landed \(proposal-1\)/);
	assert.deepEqual(sameCandidate.decision.checks, []);
	assert.ok(validateDecision(sameCandidate.decision).ok);
	assert.equal(readMain(state), candidate);
});

test("required 9: a candidate equal to its base is rejected at received", async (t) => {
	const state = setup(t, "empty");
	const gate = await open(t, state);
	const reply = gate.submit(proposal(state, { candidate: state.base }));
	assert.equal(reply.state, "rejected");
	assert.match(reply.decision.reason, /empty change/);
	assert.deepEqual(
		gate.audit("proposal-1").map((row) => [row.event, row.to_state]),
		[
			["received", "received"],
			["move", "rejected"],
		],
	);
});

test("a new commit whose tree is its base's (an empty commit) is rejected at received: the change is empty", async (t) => {
	const state = setup(t, "emptytree");
	const gate = await open(t, state);
	const candidate = commit(state, state.base, {}, "a commit that changes nothing");
	const reply = gate.submit(proposal(state, { candidate }));
	assert.equal(reply.state, "rejected");
	assert.match(reply.decision.reason, /the change is empty/);
	assert.deepEqual(reply.decision.checks, []);
	assert.equal(readMain(state), state.base);
});

// Two proposals on one base are checked together (checkConcurrency 2): whichever passes its checks first lands, and the
// other is stale. Until trial 3 this test asserted that the first received lands, which held only while its checks
// happened to finish first; in a check container the second's often finished first and the gate's own suite failed (3
// runs in 10 on an idle machine, on a candidate that did not touch the gate). Each order is now made on purpose: the
// check sleeps for the candidate that is to finish last.
for (const [slow, lands] of [
	["b.txt", "first"],
	["a.txt", "second"],
]) {
	test(`two proposals on the same base checked together: the one whose checks finish first (the ${lands}) lands, the other is stale, main is the one that landed`, async (t) => {
		const rules = rulebook({ checks: [{ name: "unit", run: ["sh", "-c", `if [ -f ${slow} ]; then sleep 1; fi`], timeoutMs: 20_000 }] });
		const state = setup(t, `two-${lands}`, { rules });
		const first = commit(state, state.base, { "a.txt": "a\n" });
		const second = commit(state, state.base, { "b.txt": "b\n" });
		const gate = await open(t, state);
		gate.submit(proposal(state, { n: 1, candidate: first }));
		gate.submit(proposal(state, { n: 2, candidate: second }));
		const replies = await gate.run();
		assert.deepEqual(
			replies.map((r) => r.state),
			lands === "first" ? ["landed", "stale"] : ["stale", "landed"],
		);
		assert.match(replies[lands === "first" ? 1 : 0].decision.reason, /main moved/);
		assert.equal(readMain(state), lands === "first" ? first : second);
	});
}

test("a non-fast-forward candidate is rejected; main is not at the base: stale; another rulebook version: stale", async (t) => {
	const state = setup(t, "nonff");
	const side = commit(state, null, { README: "unrelated history\n" }, "orphan");
	const gate = await open(t, state);
	const nonff = gate.submit(proposal(state, { n: 1, candidate: side }));
	assert.equal(nonff.state, "rejected");
	assert.match(nonff.decision.reason, /not a fast-forward/);
	const other = commit(state, state.base, { "x.txt": "x\n" });
	const wrongVersion = gate.submit(proposal(state, { n: 2, candidate: other, version: 2 }));
	assert.equal(wrongVersion.state, "stale");
	assert.match(wrongVersion.decision.reason, /current rulebook is version 1; the proposal names 2/);
	const oldBase = commit(state, state.base, { "y.txt": "y\n" });
	const fromElsewhere = gate.submit(proposal(state, { n: 3, base: oldBase, candidate: commit(state, oldBase, { "z.txt": "z\n" }) }));
	assert.equal(fromElsewhere.state, "stale");
	assert.equal(readMain(state), state.base);
});

test("GetDecision: unknown for a proposal never received; invalid messages are refused before anything is recorded", async (t) => {
	const state = setup(t, "unknown");
	const gate = await open(t, state);
	const reply = gate.getDecision({ type: "GetDecision", version: 1, proposalId: "proposal-nope" });
	assert.deepEqual(reply, { type: "GetDecisionReply", version: 1, proposalId: "proposal-nope", state: "unknown" });
	assert.ok(validateGetDecisionReply(reply).ok);
	const candidate = commit(state, state.base, { "x.txt": "x\n" });
	assert.throws(() => gate.submit({ ...proposal(state, { candidate }), verdict: "approve" }), { name: "GateError", code: "invalid_message" });
	assert.throws(() => gate.getDecision({ type: "GetDecision", version: 1 }), { code: "invalid_message" });
	assert.deepEqual(gate.audit(), []);
});

test("a candidate that is not in the governed repository is rejected; an absent or invalid rulebook on the base rejects", async (t) => {
	const state = setup(t, "missing");
	const gate = await open(t, state);
	const reply = gate.submit(proposal(state, { candidate: "f".repeat(40) }));
	assert.equal(reply.state, "rejected");
	assert.match(reply.decision.reason, /not a commit/);
	gate.close();
	for (const [name, rules, why] of [
		["norules", null, /rulebook on the base cannot be used: \.crete\/rulebook\.json is missing/],
		["badrules", "not json", /rulebook on the base cannot be used: rulebook: is not JSON/],
	]) {
		const other = setup(t, name, { rules });
		const gate2 = await open(t, other);
		const r2 = gate2.submit(proposal(other, { candidate: commit(other, other.base, { "x.txt": "x\n" }) }));
		assert.equal(r2.state, "rejected");
		assert.match(r2.decision.reason, why);
		gate2.close();
	}
});

test("a gate that cannot list processes refuses to open instead of leaving a proposal checking forever", async (t) => {
	const state = setup(t, "no-ps");
	const path = process.env.PATH;
	process.env.PATH = "/nonexistent";
	try {
		await assert.rejects(open(t, state), { name: "GateError", code: "environment", message: /cannot list processes/ });
	} finally {
		process.env.PATH = path;
	}
	assert.equal(existsSync(join(state.dir, "work")), false);
});
test("checkConcurrency must be an integer from 1 (the gate's command line takes it as --check-concurrency)", async (t) => {
	const state = setup(t, "concurrency");
	for (const checkConcurrency of [0, 1.5, "2"]) await assert.rejects(open(t, state, { checkConcurrency }), { name: "GateError", code: "usage" });
	const run = await runGate(state, "run", undefined, { args: ["--check-concurrency", "0"] });
	expectExit(run, 3);
	assert.equal(JSON.parse(run.stderr.trim().split("\n").at(-1)).code, "usage");
});
