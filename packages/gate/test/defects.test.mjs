// The earlier gate's defects, each with a test that it is not reproduced here.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { commit, expectExit, git, land, open, proposal, readMain, runGate, setup } from "./lib/harness.mjs";

const SRC = join(dirname(fileURLToPath(import.meta.url)), "..", "src");

/** Everything of a non-bare repository's working state that a gate operation must leave alone. */
function workingState(repo) {
	const gitDir = join(repo, ".git");
	return {
		head: readFileSync(join(gitDir, "HEAD"), "utf8"),
		index: readFileSync(join(gitDir, "index")).toString("base64"),
		files: Object.fromEntries(
			readdirSync(repo, { recursive: true, withFileTypes: true })
				.filter((entry) => entry.isFile() && !join(entry.parentPath, entry.name).startsWith(gitDir))
				.map((entry) => [join(entry.parentPath, entry.name).slice(repo.length + 1), readFileSync(join(entry.parentPath, entry.name), "utf8")]),
		),
		inProgress: ["rebase-merge", "rebase-apply", "MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "BISECT_LOG"].filter((name) => existsSync(join(gitDir, name))),
		worktrees: git(repo, ["worktree", "list", "--porcelain"]).split("\n").filter((line) => line.startsWith("worktree ")).length,
	};
}

test("no rebase, ever: a non-bare governed repository's working directory, index and HEAD are untouched by landing, rejecting, staleness and a revert", async (t) => {
	const state = setup(t, "worktree", { bare: false });
	git(state.repo, ["reset", "--quiet", "--hard", "main"]);
	writeFileSync(join(state.repo, "README"), "an uncommitted edit by the operator\n");
	writeFileSync(join(state.repo, "notes.txt"), "an untracked file\n");
	const before = workingState(state.repo);
	assert.equal(before.head, "ref: refs/heads/main\n");
	const gate = await open(t, state);
	const first = commit(state, state.base, { "a.txt": "a\n" });
	const conflicting = commit(state, state.base, { "b.txt": "b\n" });
	assert.equal((await land(gate, proposal(state, { n: 1, candidate: first }))).state, "landed");
	assert.equal((await land(gate, proposal(state, { n: 2, candidate: conflicting }))).state, "stale");
	assert.equal(gate.submit(proposal(state, { n: 3, base: first, candidate: first })).state, "rejected");
	const revert = gate.proposeRevert("proposal-1");
	assert.equal((await land(gate, revert)).state, "landed");
	assert.equal(readMain(state), revert.candidate);
	assert.deepEqual(workingState(state.repo), before, "the gate wrote nothing of the working state");
	assert.deepEqual(
		git(state.repo, ["for-each-ref", "--format=%(refname)", "refs/heads/"]).split("\n"),
		["refs/heads/main"],
		"no branch was created or rewritten",
	);
	for (const file of readdirSync(SRC)) {
		assert.doesNotMatch(readFileSync(join(SRC, file), "utf8"), /"(rebase|merge|reset|cherry-pick|push|fetch)"/, `${file} runs no rebase, merge, reset, cherry-pick, push or fetch`);
	}
});

test("no record without the lock: a second gate in this process is refused; a move the table forbids writes nothing; the audit table is append-only", async (t) => {
	const state = setup(t, "records");
	const gate = await open(t, state);
	const { Gate } = await import("../src/index.mjs");
	await assert.rejects(Gate.open({ dir: state.dir, repo: state.repo }), { name: "LedgerBusy" });
	const candidate = commit(state, state.base, { "a.txt": "a\n" });
	gate.ledger.insertReceived(proposal(state, { candidate }), "ordinary");
	const audit = gate.audit().length;
	assert.throws(() => gate.ledger.move("proposal-1", "received", "landed", { landed: {} }), { name: "MoveError", code: "not_allowed" });
	assert.throws(() => gate.ledger.move("proposal-1", "checking", "passed"), /is received, not checking/);
	assert.equal(gate.reply("proposal-1").state, "received");
	assert.equal(gate.audit().length, audit, "nothing of a refused move was written");
	assert.throws(() => gate.ledger.db.exec("DELETE FROM audit"), /append-only/);
	assert.throws(() => gate.ledger.db.exec("UPDATE audit SET event = 'x'"), /append-only/);
});

test("re-submitting an already-landed proposal returns its decision and lands nothing twice (command line)", async (t) => {
	const state = setup(t, "relanded");
	const candidate = commit(state, state.base, { "a.txt": "a\n" });
	const message = proposal(state, { candidate });
	expectExit(await runGate(state, "submit", message), 0);
	const ran = await runGate(state, "run");
	assert.equal(ran.lines[0].state, "landed");
	for (let i = 0; i < 2; i++) {
		const again = await runGate(state, "submit", message);
		expectExit(again, 0);
		assert.deepEqual(again.lines[0], ran.lines[0]);
		const rerun = await runGate(state, "run");
		assert.deepEqual(rerun.lines, []);
	}
	assert.equal(readMain(state), candidate);
	const bad = await runGate(state, "submit", { ...message, runId: "run-9" });
	expectExit(bad, 3);
	assert.equal(JSON.parse(bad.stderr).code, "conflict");
});
