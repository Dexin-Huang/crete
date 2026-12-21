// `gate serve`: one long-lived gate holding the ledger, protocol JSON lines on stdin and stdout; held proposals looked at
// again on a timer with backoff and one audit row per reason; a failing pass reported; a clean exit at the end of stdin.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { resumeGate, serve, stopGate } from "../src/index.mjs";
import { CLI, commit, NODE, open, proposal, readMain, setup, until } from "./lib/harness.mjs";

/** `gate serve` in a child process: `send` a message, `lines` received so far, `next(predicate)` waits for a line. */
function startServe(state, args = []) {
	const child = spawn(NODE, [CLI, "serve", "--dir", state.dir, "--repo", state.repo, ...args], { stdio: ["pipe", "pipe", "pipe"] });
	const lines = [];
	let stderr = "";
	let buffer = "";
	child.stdout.setEncoding("utf8").on("data", (chunk) => {
		buffer += chunk;
		let at;
		while ((at = buffer.indexOf("\n")) >= 0) {
			lines.push(JSON.parse(buffer.slice(0, at)));
			buffer = buffer.slice(at + 1);
		}
	});
	child.stderr.setEncoding("utf8").on("data", (chunk) => (stderr += chunk));
	const done = new Promise((resolve) => child.on("close", (code, signal) => resolve({ code, signal, stderr })));
	return {
		child,
		lines,
		done,
		send: (message) => child.stdin.write(`${JSON.stringify(message)}\n`),
		end: () => child.stdin.end(),
		next: async (predicate, ms = 30_000, what = "a line") => {
			await until(() => lines.some(predicate), ms, what);
			return lines.find(predicate);
		},
	};
}

const decisionOf = (served, proposalId) => {
	const before = served.lines.length;
	served.send({ type: "GetDecision", version: 1, proposalId });
	return served.next((line, index) => index >= before && line.type === "GetDecisionReply" && line.proposalId === proposalId, 10_000, "a GetDecisionReply");
};

test("re-evaluating a held proposal writes one held audit row per reason (in-process, by repeated runs)", async (t) => {
	const state = setup(t, "heldonce");
	const gate = await open(t, state);
	stopGate(state.dir, "the operator holds landings");
	gate.submit(proposal(state, { candidate: commit(state, state.base, { "x.txt": "x\n" }) }));
	for (let pass = 0; pass < 5; pass++) await gate.run();
	assert.equal(gate.reply("proposal-1").state, "passed");
	assert.equal(gate.audit("proposal-1").filter((row) => row.event === "held").length, 1, "one held row for one reason");
	stopGate(state.dir, "another reason");
	await gate.run();
	await gate.run();
	assert.equal(gate.audit("proposal-1").filter((row) => row.event === "held").length, 2, "a new row when the reason changes");
});

test("a ref update that keeps failing writes one landing-failed audit row per reason, however often it is retried", async (t) => {
	const state = setup(t, "landingfailedonce");
	const gate = await open(t, state);
	const lock = join(state.repo, "refs", "heads", "main.lock");
	writeFileSync(lock, "");
	gate.submit(proposal(state, { candidate: commit(state, state.base, { "x.txt": "x\n" }) }));
	for (let pass = 0; pass < 3; pass++) await gate.run();
	assert.equal(gate.reply("proposal-1").state, "landing");
	assert.equal(gate.audit("proposal-1").filter((row) => row.event === "landing-failed").length, 1);
	rmSync(lock);
	await gate.run();
	assert.equal(gate.reply("proposal-1").state, "landed");
});

test("gate serve: a Proposal is answered once recorded, checked at once and landed; GetDecision answers; the end of stdin exits cleanly and frees the ledger", async (t) => {
	const state = setup(t, "serve");
	const served = startServe(state);
	t.after(() => served.child.kill("SIGKILL"));
	await served.next((line) => line.gateServe === "ready", 10_000, "ready");
	const candidate = commit(state, state.base, { "x.txt": "x\n" });
	served.send(proposal(state, { candidate }));
	const received = await served.next((line) => line.type === "GetDecisionReply");
	assert.equal(received.state, "received");
	await served.next((line) => line.gateRun === "ok", 30_000, "a pass");
	const decided = await decisionOf(served, "proposal-1");
	assert.equal(decided.state, "landed");
	assert.equal(decided.decision.main, candidate);
	assert.equal(readMain(state), candidate);
	const unknown = await decisionOf(served, "proposal-none");
	assert.equal(unknown.state, "unknown");
	served.end();
	const { code, stderr } = await served.done;
	assert.equal(code, 0, stderr);
	const gate = await open(t, state);
	assert.equal(gate.reply("proposal-1").state, "landed", "the ledger is free once serve exits");
});

test("gate serve looks at a held proposal again on a timer with backoff, writes one held row, and lands it when the hold lifts without another message", async (t) => {
	const state = setup(t, "servehold");
	stopGate(state.dir, "held for the test");
	const served = startServe(state, ["--recheck-ms", "50", "--recheck-max-ms", "400"]);
	t.after(() => served.child.kill("SIGKILL"));
	await served.next((line) => line.gateServe === "ready", 10_000, "ready");
	const candidate = commit(state, state.base, { "x.txt": "x\n" });
	served.send(proposal(state, { candidate }));
	await until(() => served.lines.filter((line) => line.gateRun === "ok").length >= 5, 30_000, "five passes");
	const held = await decisionOf(served, "proposal-1");
	assert.equal(held.state, "passed");
	assert.match(held.reason, /stop switch/);
	// Backoff: the passes slow down while nothing changes (50, 100, 200, 400, 400 ... ms).
	const passes = served.lines.filter((line) => line.gateRun === "ok").length;
	await new Promise((resolve) => setTimeout(resolve, 1_000));
	const later = served.lines.filter((line) => line.gateRun === "ok").length;
	assert.ok(later - passes <= 4, `at most four passes in a second once backed off (saw ${later - passes})`);
	resumeGate(state.dir);
	await until(() => readMain(state) === candidate, 10_000, "the landing after the hold lifted");
	served.end();
	assert.equal((await served.done).code, 0);
	const gate = await open(t, state);
	assert.equal(gate.audit("proposal-1").filter((row) => row.event === "held").length, 1, "one held row however often it was looked at");
});

test("gate serve: a refused message is answered in its place with an error naming the proposal; a second serve on the ledger exits 3 with code busy", async (t) => {
	const state = setup(t, "serverefuse");
	const served = startServe(state);
	t.after(() => served.child.kill("SIGKILL"));
	await served.next((line) => line.gateServe === "ready", 10_000, "ready");
	const message = proposal(state, { candidate: commit(state, state.base, { "x.txt": "x\n" }) });
	served.send(message);
	served.send({ ...message, candidate: commit(state, state.base, { "y.txt": "y\n" }) });
	const refused = await served.next((line) => line.error !== undefined && line.proposalId === "proposal-1");
	assert.equal(refused.code, "conflict");
	const second = startServe(state);
	const { code, stderr } = await second.done;
	assert.equal(code, 3);
	assert.equal(JSON.parse(stderr.trim().split("\n").at(-1)).code, "busy");
	served.end();
	await served.done;
});

test("serve reports a pass that fails as run_failed and keeps looking, with backoff; it returns at the end of input", async () => {
	const input = new PassThrough();
	const written = [];
	let passes = 0;
	const gate = {
		submit: (message) => ({ type: "GetDecisionReply", version: 1, proposalId: message.proposalId, state: "received" }),
		getDecision: (message) => ({ type: "GetDecisionReply", version: 1, proposalId: message.proposalId, state: "received" }),
		run: async () => {
			passes++;
			throw new Error("docker is down");
		},
		ledger: { nonFinal: () => [{ proposal_id: "proposal-1", state: "received" }] },
	};
	const serving = serve({ gate, input, write: (value) => written.push(value), recheckMs: 20, recheckMaxMs: 80 });
	await until(() => written.filter((line) => line.code === "run_failed").length >= 3, 5_000, "three failed passes");
	assert.match(written.find((line) => line.code === "run_failed").error, /docker is down/);
	input.end();
	await serving;
	const after = passes;
	await new Promise((resolve) => setTimeout(resolve, 200));
	assert.equal(passes, after, "no pass after the end of input");
});
