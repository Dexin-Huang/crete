// Checks in real containers (busybox, no network). Skipped with a clear message when docker or the image is missing.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { LEDGER_FILE, RULEBOOK_PATH } from "../src/index.mjs";
import { commit, expectExit, git, land, open, proposal, readMain, rulebook, runGate, setup, startGate, until } from "./lib/harness.mjs";

const DOCKER = process.env.CRETE_TEST_DOCKER ?? "docker";
const IMAGE = "busybox";
const docker = (...args) => spawnSync(DOCKER, args, { encoding: "utf8" });
const why = (() => {
	if (docker("info").status !== 0) return `docker is not available (${DOCKER} info failed)`;
	if (docker("image", "inspect", IMAGE).status !== 0) return `the ${IMAGE} image is not present locally (docker pull ${IMAGE})`;
	return undefined;
})();
const skip = why === undefined ? false : `skipped: ${why}`;

/** Containers this ledger labelled. */
function containersOf(ledgerId) {
	return docker("ps", "--all", "--quiet", `--filter=label=crete-gate.ledger=${ledgerId}`).stdout.split("\n").filter(Boolean);
}

const RULES = rulebook({
	checks: [
		{ name: "readme", run: ["sh", "-c", "test -f README && test -f feature.txt"], timeoutMs: 30_000 },
		// --network=none: the loopback interface only.
		{ name: "no-network", run: ["sh", "-c", 'test "$(ls /sys/class/net)" = lo'], timeoutMs: 30_000 },
		// --memory=256m, as configured below (cgroup v2).
		{ name: "memory", run: ["sh", "-c", 'test "$(cat /sys/fs/cgroup/memory.max)" = 268435456'], timeoutMs: 30_000 },
		// Trial 1: a process the check orphans is reaped by the container's init. The check's first process then becomes
		// `sleep`, which reaps nothing, so without an init the orphan's zombie stays and the probe reports it.
		{ name: "reaps", run: ["sh", "-c", "sh -c 'sleep 0.2 &'; (sleep 1; grep -l zombie /proc/[0-9]*/status && echo ZOMBIES-LEFT) & exec sleep 2"], timeoutMs: 30_000 },
	],
});

test("container checks: a busybox container with no network and the memory limit passes and lands; a missing command and a timeout reject; no container is left", { skip }, async (t) => {
	const state = setup(t, "container", { rules: RULES });
	const gate = await open(t, state, { image: IMAGE, docker: DOCKER, containerMemory: "256m" });
	const candidate = commit(state, state.base, { "feature.txt": "yes\n" });
	const landed = await land(gate, proposal(state, { n: 1, candidate }));
	assert.equal(landed.state, "landed", JSON.stringify({ landed, results: gate.results("proposal-1") }));
	assert.deepEqual(
		gate.results("proposal-1").map((r) => [r.name, r.result, r.runner]),
		[
			["readme", "passed", `container:${IMAGE}`],
			["no-network", "passed", `container:${IMAGE}`],
			["memory", "passed", `container:${IMAGE}`],
			["reaps", "passed", `container:${IMAGE}`],
		],
	);
	assert.doesNotMatch(gate.results("proposal-1")[3].output, /ZOMBIES-LEFT/, "the orphaned process was reaped");
	assert.equal(readMain(state), candidate);

	// runAllChecks: the timeout of `slow` is checked although `missing` (required) did not run before it.
	const rules2 = rulebook({
		runAllChecks: true,
		checks: [
			{ name: "missing", run: ["crete-no-such-command"], timeoutMs: 30_000 },
			{ name: "slow", run: ["sleep", "30"], timeoutMs: 1500 },
		],
	});
	const base2 = commit(state, candidate, { [RULEBOOK_PATH]: rules2 }, "rules 2");
	git(state.repo, ["update-ref", "refs/heads/main", base2]);
	const rejected = await land(gate, proposal(state, { n: 2, base: base2, candidate: commit(state, base2, { "y.txt": "y\n" }) }));
	assert.equal(rejected.state, "rejected");
	assert.deepEqual(rejected.decision.checks, [
		{ name: "missing", result: "not-run", required: true },
		{ name: "slow", result: "failed", required: true },
	]);
	assert.match(gate.results("proposal-2")[1].detail, /timed out/);
	assert.deepEqual(containersOf(gate.ledger.id), [], "every check container was removed");
	assert.equal(readMain(state), base2);
});

// Trial 5: under the operator's umask 077, `docker cp` kept the host's owner and 0700 modes, the container's user
// (root without capabilities) could not enter /work/test, `node --test` found nothing and exited 0. The copy now has
// owner root, directories 0755 and files 0644 whatever the umask; the umask's own modes never reach the container.
test("container checks: the copy's owner and modes do not depend on the gate's umask (077, 022, 000)", { skip }, async (t) => {
	const probe = 'cat sub/deep/f.txt && test "$(stat -c %a:%u sub sub/deep sub/deep/f.txt run.sh)" = "$(printf "755:0\\n755:0\\n644:0\\n755:0")" && ./run.sh';
	const state = setup(t, "containerumask", { rules: rulebook({ checks: [{ name: "read", run: ["sh", "-c", probe], timeoutMs: 30_000 }] }) });
	const gate = await open(t, state, { image: IMAGE, docker: DOCKER, containerMemory: "256m" });
	let previous;
	t.after(() => process.umask(previous));
	let base = state.base;
	for (const [n, mask] of [0o077, 0o022, 0o000].entries()) {
		const was = process.umask(mask);
		previous ??= was;
		const candidate = commit(state, base, { "sub/deep/f.txt": `umask ${mask.toString(8)}\n`, "run.sh": { executable: "#!/bin/sh\necho ran\n" } });
		const reply = await land(gate, proposal(state, { n: n + 1, base, candidate }));
		const [result] = gate.results(`proposal-${n + 1}`);
		assert.equal(reply.state, "landed", `umask ${mask.toString(8)}: ${JSON.stringify(result)}`);
		assert.match(result.output, /umask \d+\nran\n/);
		base = candidate;
	}
	assert.deepEqual(containersOf(gate.ledger.id), [], "every check and preflight container was removed");
});

// busybox has no git; any local image with git and sh will do.
const GIT_IMAGE = process.env.CRETE_TEST_GIT_IMAGE ?? "docker:dind";
const gitSkip = skip || (docker("image", "inspect", GIT_IMAGE).status !== 0 ? `skipped: the ${GIT_IMAGE} image (with git) is not present locally; set CRETE_TEST_GIT_IMAGE` : false);

test("container checks: the checkout is self-contained, so git works inside the container", { skip: gitSkip }, async (t) => {
	const state = setup(t, "containergit", {
		rules: rulebook({ checks: [{ name: "git", run: ["sh", "-c", 'git log -1 && test -z "$(git status --porcelain)"'], timeoutMs: 60_000 }] }),
	});
	const gate = await open(t, state, { image: GIT_IMAGE, docker: DOCKER });
	const candidate = commit(state, state.base, { "x.txt": "x\n" }, "the candidate commit");
	const reply = await land(gate, proposal(state, { candidate }));
	const [result] = gate.results("proposal-1");
	assert.equal(reply.state, "landed", JSON.stringify(result));
	assert.match(result.output, new RegExp(`commit ${candidate}`));
	assert.match(result.output, /the candidate commit/);
});

test("container checks: killed while a check container runs; recovery removes the container by its label", { skip }, async (t) => {
	const state = setup(t, "containerkill", { rules: rulebook({ checks: [{ name: "slow", run: ["sleep", "60"], timeoutMs: 120_000 }] }) });
	const candidate = commit(state, state.base, { "x.txt": "x\n" });
	expectExit(await runGate(state, "submit", proposal(state, { candidate })), 0);
	const { DatabaseSync } = await import("node:sqlite");
	const db = new DatabaseSync(`${state.dir}/${LEDGER_FILE}`, { readOnly: true });
	const ledgerId = db.prepare("SELECT value FROM meta WHERE key = 'ledger_id'").get().value;
	db.close();
	t.after(() => {
		const left = containersOf(ledgerId);
		if (left.length > 0) docker("rm", "--force", ...left);
	});
	// The gate is killed from outside once docker lists its check container as running.
	const owner = startGate(state, "run", undefined, { args: ["--image", IMAGE] });
	t.after(() => owner.kill());
	const running = () => docker("ps", "--quiet", `--filter=label=crete-gate.ledger=${ledgerId}`, "--filter=status=running").stdout.trim() !== "";
	await until(running, 30_000, "the check container to run");
	owner.kill();
	await owner.done;
	assert.ok(containersOf(ledgerId).length > 0, "the check container outlived the gate");
	expectExit(await runGate(state, "recover"), 0);
	assert.deepEqual(containersOf(ledgerId), [], "recovery removed the container");
	const decided = await runGate(state, "decision", { type: "GetDecision", version: 1, proposalId: "proposal-1" });
	assert.equal(decided.lines[0].state, "checking", "cleaned, and left to be checked again by the next run");
});
