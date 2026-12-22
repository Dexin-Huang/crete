// The way back: proposeRevert and the rollback drill.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { rollbackDrill, TESTS_CHECK } from "../src/index.mjs";
import { commit, expectExit, git, land, open, proposal, readMain, rulebook, runGate, setup } from "./lib/harness.mjs";

test("rollback drill: on a generated throwaway repository, a change lands and its revert lands through the same path", async () => {
	const report = await rollbackDrill();
	assert.equal(report.ok, true, JSON.stringify(report));
	assert.deepEqual(
		report.steps.map((step) => [step.proposal.proposalId, step.state]),
		[
			["proposal-drill", "landed"],
			["proposal-revert-drill-1", "landed"],
		],
	);
	assert.equal(report.restored, true);
	assert.equal(report.forwardOnly, true);
});

test("rollback drill from the command line, on a throwaway clone of a given repository, leaves that repository alone", async (t) => {
	const state = setup(t, "drillcli", { bare: false });
	const result = await runGate(state, "rollback-drill");
	expectExit(result, 0);
	assert.equal(result.lines[0].ok, true);
	assert.equal(result.lines[0].source, state.repo);
	assert.equal(readMain(state), state.base, "the given repository's main did not move");
	assert.deepEqual(git(state.repo, ["for-each-ref", "--format=%(refname)", "refs/crete/"]), "");
});

test("proposeRevert: a new commit on top of main undoing one landed proposal, also after later landings; main only moves forward", async (t) => {
	const state = setup(t, "revert");
	const gate = await open(t, state);
	const first = commit(state, state.base, { "a.txt": "a\n" });
	assert.equal((await land(gate, proposal(state, { n: 1, candidate: first }))).state, "landed");
	const second = commit(state, first, { "b.txt": "b\n" });
	assert.equal((await land(gate, proposal(state, { n: 2, base: first, candidate: second }))).state, "landed");
	const revert = gate.proposeRevert("proposal-1");
	assert.equal(revert.base, second);
	assert.equal(git(state.repo, ["rev-parse", `${revert.candidate}^`]), second, "the revert's parent is main");
	assert.deepEqual(git(state.repo, ["ls-tree", "--name-only", revert.candidate]).split("\n"), [".crete", "README", "b.txt", "test"]);
	assert.equal((await land(gate, revert)).state, "landed");
	assert.equal(readMain(state), revert.candidate);
	// The revert landed: asking again is refused, naming it.
	assert.throws(() => gate.proposeRevert("proposal-1"), { code: "revert", message: /already landed \(proposal-revert-1-1\)/ });
	assert.throws(() => gate.proposeRevert("proposal-9"), { code: "not_landed" });
});

test("gate revert builds its commit unsigned, whatever the operator's and the repository's Git configuration ask for", async (t) => {
	const state = setup(t, "revertunsigned");
	const gate = await open(t, state);
	const first = commit(state, state.base, { "a.txt": "a\n" });
	assert.equal((await land(gate, proposal(state, { n: 1, candidate: first }))).state, "landed");
	gate.close();
	// Signing on, with a signing program that always fails.
	const hostile = join(state.root, "hostile.gitconfig");
	writeFileSync(hostile, '[commit]\n\tgpgsign = true\n[tag]\n\tgpgsign = true\n[gpg]\n\tformat = ssh\n[gpg "ssh"]\n\tprogram = /usr/bin/false\n[user]\n\tsigningkey = /nonexistent\n[init]\n\tdefaultBranch = unusual\n');
	// The gate ignores the global configuration; the governed repository's own it reads, so it includes the same.
	git(state.repo, ["config", "--local", "include.path", hostile]);
	const result = await runGate(state, "revert", undefined, { env: { GIT_CONFIG_GLOBAL: hostile }, args: ["--proposal", "proposal-1"] });
	expectExit(result, 0);
	const [revert, reply] = result.lines;
	assert.equal(reply.state, "landed", JSON.stringify(reply));
	assert.equal(readMain(state), revert.candidate);
});

test("a revert and a plain deletion cannot reduce test definitions without delete permission", async (t) => {
	const state = setup(t, "reverttests", { rules: rulebook({ tests: { paths: ["test/**"] } }) });
	const gate = await open(t, state);
	const added = commit(state, state.base, { "test/b.test.mjs": "test('b', () => {});\n", "b.mjs": "export {};\n" });
	assert.equal((await land(gate, proposal(state, { n: 1, candidate: added }))).state, "landed");
	const plainDeletion = commit(state, added, { "test/b.test.mjs": null, "b.mjs": null });
	const plain = await land(gate, proposal(state, { n: 2, base: added, candidate: plainDeletion }));
	assert.equal(plain.state, "rejected");
	assert.deepEqual(plain.decision.checks[0], { name: TESTS_CHECK, result: "failed", required: true });
	const revert = gate.proposeRevert("proposal-1");
	const reply = await land(gate, revert);
	assert.equal(reply.state, "rejected", JSON.stringify(reply));
	assert.match(gate.results(revert.proposalId)[0].output, /test definitions decreased by 1/);
	assert.equal(readMain(state), added);
});
