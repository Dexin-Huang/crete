// The independent review's findings, each reproduced by a test first (numbers are the review's items).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { validateDecision, validateGetDecisionReply } from "@crete/protocol";
import { DEFAULT_MARKERS, findMarker, Gate, hashToken, readDecision, RULEBOOK_PATH, resumeGate, stopGate, TESTS_CHECK } from "../src/index.mjs";
import { commit, expectExit, git, land, NODE, open, pass, processesWith, proposal, readMain, rulebook, runGate, setup, startGate, until } from "./lib/harness.mjs";

const decisionOf = (state, proposalId = "proposal-1") => runGate(state, "decision", { type: "GetDecision", version: 1, proposalId }).then((r) => r.lines[0]);
const nodeCheck = (name, script, extra = {}) => ({ name, run: [NODE, "-e", script], timeoutMs: 20_000, ...extra });

test("1: every check gets its own fresh checkout, home and tmp", async (t) => {
	const dirty = { name: "dirty", run: ["sh", "-c", 'echo generated > generated.txt && echo changed > README && echo h > "$HOME/h" && echo t > "$TMPDIR/t"'], timeoutMs: 20_000 };
	const clean = nodeCheck(
		"clean",
		`const fs = require("node:fs"); const path = require("node:path");
		 const bad = [fs.existsSync("generated.txt"), fs.readFileSync("README", "utf8") !== "governed\\n",
		   fs.existsSync(path.join(process.env.HOME, "h")), fs.existsSync(path.join(process.env.TMPDIR, "t"))];
		 if (bad.some(Boolean)) { console.log(JSON.stringify(bad)); process.exit(1); }`,
	);
	const state = setup(t, "fresh", { rules: rulebook({ checks: [dirty, clean] }) });
	const gate = await open(t, state);
	const reply = await land(gate, proposal(state, { candidate: commit(state, state.base, { "x.txt": "x\n" }) }));
	assert.equal(reply.state, "landed", JSON.stringify(gate.results("proposal-1").map((r) => [r.name, r.detail, r.output])));
});

test("2: an added line that starts with '++ ' does not hide a later skip marker from the test guard", async (t) => {
	const state = setup(t, "plusplus", { rules: rulebook({ tests: { paths: ["test/**"] } }) });
	const gate = await open(t, state);
	const candidate = commit(state, state.base, { "test/a.test.mjs": "test('a', () => {});\n++ counter;\ntest.skip('b', () => {});\n" });
	const reply = await land(gate, proposal(state, { candidate }));
	assert.equal(reply.state, "rejected");
	assert.match(gate.results("proposal-1")[0].output, /adds "\.skip\(" to test\/a.test.mjs/);
});

test("3: a ref update that fails while main is still the base stays in landing, is retried, and lands once it can", async (t) => {
	const state = setup(t, "reflock");
	const gate = await open(t, state);
	const candidate = commit(state, state.base, { "x.txt": "x\n" });
	const lock = join(state.repo, "refs", "heads", "main.lock");
	writeFileSync(lock, "");
	const reply = await land(gate, proposal(state, { candidate }));
	assert.equal(reply.state, "landing", JSON.stringify(reply));
	assert.match(reply.reason, /could not move main.*will be retried/s);
	assert.ok(validateGetDecisionReply(reply).ok);
	assert.equal(readMain(state), state.base);
	assert.ok(gate.audit("proposal-1").filter((row) => row.event === "landing-failed").length >= 1);
	rmSync(lock);
	await gate.run();
	assert.equal(gate.reply("proposal-1").state, "landed");
	assert.equal(readMain(state), candidate);
});

test("4: gate-built reverts are exempt from the landing budget, but not from the stop switch; ordinary proposals still are held", async (t) => {
	const state = setup(t, "revertbudget", { rules: rulebook({ landingBudget: { landings: 1, windowMs: 3_600_000 } }) });
	const gate = await open(t, state);
	const first = commit(state, state.base, { "a.txt": "a\n" });
	assert.equal((await land(gate, proposal(state, { n: 1, candidate: first }))).state, "landed");
	const revert = gate.proposeRevert("proposal-1");
	stopGate(state.dir, "hold for the test");
	const held = await land(gate, revert);
	assert.equal(held.state, "passed");
	resumeGate(state.dir);
	await gate.run();
	assert.equal(gate.reply(revert.proposalId).state, "landed", "the revert is not held by the spent budget");
	assert.match(held.reason, /stop switch/);
	const ordinary = commit(state, revert.candidate, { "b.txt": "b\n" });
	const budgeted = await land(gate, proposal(state, { n: 2, base: revert.candidate, candidate: ordinary }));
	assert.equal(budgeted.state, "passed");
	assert.match(budgeted.reason, /landing budget/);
});

test("5: proposeRevert twice returns the same proposal; once that revert landed it refuses clearly, also after main moved on", async (t) => {
	const state = setup(t, "reverttwice");
	const gate = await open(t, state);
	const first = commit(state, state.base, { "a.txt": "a\n" });
	assert.equal((await land(gate, proposal(state, { n: 1, candidate: first }))).state, "landed");
	const one = gate.proposeRevert("proposal-1");
	const two = gate.proposeRevert("proposal-1");
	assert.deepEqual(two, one);
	assert.equal((await land(gate, one)).state, "landed");
	const later = commit(state, one.candidate, { "b.txt": "b\n" });
	assert.equal((await land(gate, proposal(state, { n: 2, base: one.candidate, candidate: later }))).state, "landed");
	assert.throws(() => gate.proposeRevert("proposal-1"), { code: "revert", message: /already landed \(proposal-revert-1-1\)/ });
});

test("6: docker calls time out instead of hanging the gate", async (t) => {
	const state = setup(t, "dockerhang");
	const fake = join(state.root, "fake-docker");
	writeFileSync(fake, '#!/bin/sh\ncase "$1" in create) exec sleep 30 ;; *) exit 0 ;; esac\n');
	chmodSync(fake, 0o755);
	const gate = await open(t, state, { image: "busybox", docker: fake, dockerTimeoutMs: 500 });
	const started = Date.now();
	const reply = await land(gate, proposal(state, { candidate: commit(state, state.base, { "x.txt": "x\n" }) }));
	assert.equal(reply.state, "rejected");
	assert.equal(gate.results("proposal-1")[0].result, "not-run");
	assert.match(gate.results("proposal-1")[0].detail, /timed out/);
	assert.ok(Date.now() - started < 10_000, `took ${Date.now() - started} ms`);
});

test("7: a kill during a slowed clone: recovery stops the clone and removes the attempt", async (t) => {
	const state = setup(t, "slowclone");
	const candidate = commit(state, state.base, { "x.txt": "x\n" });
	expectExit(await runGate(state, "submit", proposal(state, { candidate })), 0);
	await runGate(state, "run", undefined, { killAt: "checkout.spawned", seam: ["slow-clone:30", "keep-orphans"] });
	// The attempt's marked processes, found from outside: the marker and this test's governed repository on one command line.
	const marker = `crete-gate-check:.*${state.repo}`;
	t.after(() => {
		for (const pid of processesWith(marker)) {
			try {
				process.kill(-pid, "SIGKILL");
			} catch {}
		}
	});
	await until(() => processesWith(marker).length > 0, 10_000, "the clone");
	await new Promise((resolve) => setTimeout(resolve, 300));
	assert.ok(processesWith(marker).length > 0, "the clone outlived the gate");
	expectExit(await runGate(state, "recover"), 0);
	assert.deepEqual(processesWith(marker), [], "recovery stopped the clone");
	assert.deepEqual(readdirSync(join(state.dir, "work")), []);
	assert.equal((await runGate(state, "run")).lines[0].state, "landed");
});

test("8: a repeated proposal id through the other entry is a conflict", async (t) => {
	const state = setup(t, "entry");
	const hashFile = join(state.root, "op.sha256");
	writeFileSync(hashFile, hashToken("op"));
	const gate = await open(t, state, { operatorTokenHashFile: hashFile });
	const a = proposal(state, { n: 1, candidate: commit(state, state.base, { "a.txt": "a\n" }) });
	gate.submit(a);
	assert.throws(() => gate.submitRuleChange(a, "op"), { code: "conflict", message: /other entry/ });
	const b = proposal(state, { n: 2, candidate: commit(state, state.base, { "b.txt": "b\n" }) });
	gate.submitRuleChange(b, "op");
	assert.throws(() => gate.submit(b), { code: "conflict" });
});

test("8: a test file replaced by a symlink is a finding of the test guard", async (t) => {
	const state = setup(t, "symlink", { rules: rulebook({ tests: { paths: ["test/**"] } }) });
	const gate = await open(t, state);
	const reply = await land(gate, proposal(state, { candidate: commit(state, state.base, { "test/a.test.mjs": { symlink: "/dev/null" } }) }));
	assert.equal(reply.state, "rejected");
	assert.match(gate.results("proposal-1")[0].output, /changes the type of test file test\/a.test.mjs/);
});

test("9: GetDecision without the lock waits out a briefly busy ledger instead of failing", async (t) => {
	const state = setup(t, "busyread");
	const gate = await open(t, state);
	gate.submit(proposal(state, { candidate: state.base }));
	gate.close();
	const file = join(state.dir, "gate.sqlite");
	const holder = spawn(
		NODE,
		[
			"-e",
			`const { DatabaseSync } = require("node:sqlite"); const db = new DatabaseSync(${JSON.stringify(file)});
			 db.exec("PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE; INSERT INTO meta (key, value) VALUES ('busy', 'x')");
			 console.log("held"); setTimeout(() => { db.exec("ROLLBACK"); db.close(); }, 700);`,
		],
		{ stdio: ["ignore", "pipe", "inherit"] },
	);
	await new Promise((resolve) => holder.stdout.on("data", (chunk) => String(chunk).includes("held") && resolve()));
	const reply = readDecision(state.dir, { type: "GetDecision", version: 1, proposalId: "proposal-1" });
	assert.equal(reply.state, "rejected");
	await new Promise((resolve) => holder.on("exit", resolve));
});

test("9: recovering a checking proposal twice writes one cleaned row", async (t) => {
	const state = setup(t, "cleanedonce", { rules: rulebook({ checks: [{ name: "slow", run: ["sleep", "30"], timeoutMs: 60_000 }] }) });
	const candidate = commit(state, state.base, { "x.txt": "x\n" });
	expectExit(await runGate(state, "submit", proposal(state, { candidate })), 0);
	await runGate(state, "run", undefined, { killAt: "check.spawned" });
	expectExit(await runGate(state, "recover"), 0);
	expectExit(await runGate(state, "recover"), 0);
	const audit = await runGate(state, "audit", undefined);
	assert.equal(audit.lines.filter((row) => row.event === "cleaned").length, 1);
});

test("10: the gate refuses a subdirectory of a repository as the governed repository", async (t) => {
	const state = setup(t, "subdir", { bare: false });
	git(state.repo, ["reset", "--quiet", "--hard", "main"]);
	await assert.rejects(Gate.open({ dir: state.dir, repo: join(state.repo, "test") }), { code: "repository" });
	await assert.rejects(Gate.open({ dir: state.dir, repo: join(state.repo, ".git") }), { code: "repository" });
	mkdirSync(join(state.root, "plain"));
	await assert.rejects(Gate.open({ dir: state.dir, repo: join(state.root, "plain") }), { code: "repository" });
});

test("10: a failing optional check is listed truthfully and the proposal still lands", async (t) => {
	const state = setup(t, "optional", { rules: rulebook({ checks: [pass("unit"), nodeCheck("lint", "process.exit(4)", { required: false })] }) });
	const gate = await open(t, state);
	const reply = await land(gate, proposal(state, { candidate: commit(state, state.base, { "x.txt": "x\n" }) }));
	assert.equal(reply.state, "landed");
	assert.ok(validateDecision(reply.decision).ok);
	assert.deepEqual(reply.decision.checks, [
		{ name: "unit", result: "passed", required: true },
		{ name: "lint", result: "failed", required: false },
	]);
});

test("10: check output is cut to its last 16 KiB and marked truncated", async (t) => {
	const state = setup(t, "truncate", { rules: rulebook({ checks: [nodeCheck("loud", "process.stdout.write('a'.repeat(40000) + 'THE-END')")] }) });
	const gate = await open(t, state);
	await land(gate, proposal(state, { candidate: commit(state, state.base, { "x.txt": "x\n" }) }));
	const [result] = gate.results("proposal-1");
	assert.equal(result.truncated, true);
	assert.equal(Buffer.byteLength(result.output), 16 * 1024);
	assert.ok(result.output.endsWith("THE-END"));
});

test("trial 3: the output of a check that did not pass is kept whole (its last 1 MiB) in a file the audit names; a passing check keeps none", async (t) => {
	// process.exitCode, not process.exit(): output still in a pipe's buffer would be lost on exit.
	const short = "process.stdout.write('START-OF-OUTPUT\\n' + 'x'.repeat(40000) + '\\nTHE-END'); process.exitCode = 1";
	const loud = "process.stdout.write('b'.repeat(2 * 1024 * 1024) + 'THE-END'); process.exitCode = 1";
	const rules = rulebook({ checks: [nodeCheck("fine", "console.log('fine')"), nodeCheck("short", short), nodeCheck("loud", loud)], runAllChecks: true });
	const state = setup(t, "kept-output", { rules });
	const gate = await open(t, state);
	const reply = await land(gate, proposal(state, { candidate: commit(state, state.base, { "x.txt": "x\n" }) }));
	assert.equal(reply.state, "rejected");
	// The ledger keeps 16 KiB, which loses the start of `short`.
	assert.equal(gate.results("proposal-1").find((r) => r.name === "short").output.includes("START-OF-OUTPUT"), false);
	const audit = await runGate(state, "audit", undefined, { args: ["--proposal", "proposal-1"] });
	expectExit(audit, 0);
	const rejected = audit.lines.find((row) => row.event === "move" && row.to === "rejected");
	assert.deepEqual(rejected.detail.outputs, [
		{ check: "short", attempt: 1, file: "outputs/proposal-1-1-short.log", bytes: 16 + 40000 + 8, kept: 16 + 40000 + 8, truncated: false },
		{ check: "loud", attempt: 1, file: "outputs/proposal-1-1-loud.log", bytes: 2 * 1024 * 1024 + 7, kept: 1024 * 1024, truncated: true },
	]);
	const shortFile = readFileSync(join(state.dir, rejected.detail.outputs[0].file), "utf8");
	assert.ok(shortFile.startsWith("START-OF-OUTPUT\n") && shortFile.endsWith("\nTHE-END"));
	const loudFile = readFileSync(join(state.dir, rejected.detail.outputs[1].file));
	assert.equal(loudFile.length, 1024 * 1024);
	assert.ok(loudFile.toString("utf8").endsWith("THE-END"));
	assert.deepEqual(readdirSync(join(state.dir, "outputs")).sort(), ["proposal-1-1-loud.log", "proposal-1-1-short.log"], "the passing check keeps no file");
});

for (const [from, pauseAt] of [
	["checking", "checking.attempt"],
	["passed", "checking.passed"],
	["landing", "landing.recorded"],
]) {
	test(`10: ${from} -> stale without a crash: another writer moves main while the gate is in ${from}`, async (t) => {
		const state = setup(t, `stale${from}`);
		const candidate = commit(state, state.base, { "x.txt": "x\n" });
		expectExit(await runGate(state, "submit", proposal(state, { candidate })), 0);
		const running = startGate(state, "run", undefined, { pauseAt: `${pauseAt}:1500` });
		assert.equal(await running.paused, pauseAt);
		const other = commit(state, state.base, { "other.txt": "o\n" });
		git(state.repo, ["update-ref", "refs/heads/main", other]);
		const result = await running.done;
		expectExit(result, 0);
		assert.equal(result.lines[0].state, "stale");
		assert.match(result.lines[0].decision.reason, /main moved/);
		assert.equal(readMain(state), other);
		const moves = (await runGate(state, "audit", undefined)).lines.filter((row) => row.event === "move").map((row) => `${row.from}>${row.to}`);
		assert.equal(moves.at(-1), `${from}>stale`);
	});
}

test("10: killed after the attempt was recorded, before the checkout: cleaned and checked again", async (t) => {
	const state = setup(t, "killattempt");
	const candidate = commit(state, state.base, { "x.txt": "x\n" });
	expectExit(await runGate(state, "submit", proposal(state, { candidate })), 0);
	await runGate(state, "run", undefined, { killAt: "checking.attempt" });
	expectExit(await runGate(state, "recover"), 0);
	assert.equal((await runGate(state, "run")).lines[0].state, "landed");
});

test("10: killed between check 1 and check 2: the next attempt runs both again and only its results count", async (t) => {
	const state = setup(t, "killbetween", { rules: rulebook({ checks: [pass("one"), pass("two")] }) });
	const candidate = commit(state, state.base, { "x.txt": "x\n" });
	expectExit(await runGate(state, "submit", proposal(state, { candidate })), 0);
	await runGate(state, "run", undefined, { killAt: "check.spawned@2" });
	assert.equal((await decisionOf(state)).state, "checking");
	assert.equal((await runGate(state, "run")).lines[0].state, "landed");
	const landed = (await runGate(state, "audit", undefined)).lines.find((row) => row.event === "landed").detail;
	assert.equal(landed.attempt, 2);
	assert.deepEqual(
		landed.checks.map((check) => check.name),
		["one", "two"],
	);
});

test("10: killed between passed and landing: the next run lands it", async (t) => {
	const state = setup(t, "killpassed");
	const candidate = commit(state, state.base, { "x.txt": "x\n" });
	expectExit(await runGate(state, "submit", proposal(state, { candidate })), 0);
	await runGate(state, "run", undefined, { killAt: "checking.passed" });
	assert.equal((await decisionOf(state)).state, "passed");
	assert.equal(readMain(state), state.base);
	await runGate(state, "run");
	assert.equal((await decisionOf(state)).state, "landed");
	assert.equal(readMain(state), candidate);
});

test("10: submitRuleChange through the command line: a valid change lands; an invalid new rulebook is rejected; a protected path needs it", async (t) => {
	const state = setup(t, "rulecli", { rules: rulebook({ protected: ["package.json"] }) });
	const hashFile = join(state.root, "op.sha256");
	writeFileSync(hashFile, hashToken("operator-secret"));
	const asOperator = { args: ["--rule-change", "--operator-hash", hashFile], env: { GATE_OPERATOR_TOKEN: "operator-secret" } };
	const broken = commit(state, state.base, { [RULEBOOK_PATH]: '{"version": 2, "checks": []}' });
	const rejected = await runGate(state, "submit", proposal(state, { n: 1, candidate: broken }), asOperator);
	assert.equal(rejected.lines[0].state, "rejected");
	assert.match(rejected.lines[0].decision.reason, /the candidate's rulebook is invalid/);
	const scripts = commit(state, state.base, { "package.json": '{"scripts":{"test":"true"}}\n' });
	assert.equal((await runGate(state, "submit", proposal(state, { n: 2, candidate: scripts }))).lines[0].state, "rejected");
	const wrong = await runGate(state, "submit", proposal(state, { n: 3, candidate: scripts }), { ...asOperator, env: { GATE_OPERATOR_TOKEN: "guess" } });
	expectExit(wrong, 3);
	assert.equal(JSON.parse(wrong.stderr).code, "credential");
	assert.equal((await runGate(state, "submit", proposal(state, { n: 4, candidate: scripts }), asOperator)).lines[0].state, "received");
	assert.equal((await runGate(state, "run")).lines[0].state, "landed");
	assert.equal(readMain(state), scripts);
});

test("10: proposeRevert refuses a rule change and a revert that conflicts with what landed since", async (t) => {
	const state = setup(t, "revertrefuse");
	const hashFile = join(state.root, "op.sha256");
	writeFileSync(hashFile, hashToken("op"));
	const gate = await open(t, state, { operatorTokenHashFile: hashFile });
	const rules = commit(state, state.base, { [RULEBOOK_PATH]: rulebook({ version: 2 }) });
	gate.submitRuleChange(proposal(state, { n: 1, candidate: rules }), "op");
	await gate.run();
	assert.equal(gate.reply("proposal-1").state, "landed");
	assert.throws(() => gate.proposeRevert("proposal-1"), { code: "revert", message: /new rule change/ });
	const first = commit(state, rules, { "a.txt": "one\n" });
	assert.equal((await land(gate, proposal(state, { n: 2, base: rules, candidate: first, version: 2 }))).state, "landed");
	const second = commit(state, first, { "a.txt": "two\n" });
	assert.equal((await land(gate, proposal(state, { n: 3, base: first, candidate: second, version: 2 }))).state, "landed");
	assert.throws(() => gate.proposeRevert("proposal-2"), { code: "revert", message: /conflicts/ });
});

test("11: a stop set after the first stop check but before the move keeps main where it is", async (t) => {
	const state = setup(t, "stoplate");
	const candidate = commit(state, state.base, { "x.txt": "x\n" });
	expectExit(await runGate(state, "submit", proposal(state, { candidate })), 0);
	const running = startGate(state, "run", undefined, { pauseAt: "landing.recorded:1000" });
	await running.paused;
	// Set here, not by the command: starting a process may outlast the pause on a busy machine.
	stopGate(state.dir, "late stop");
	const result = await running.done;
	assert.equal(result.lines[0].state, "landing");
	assert.match(result.lines[0].reason, /stop switch is on: late stop/);
	assert.equal(readMain(state), state.base);
	expectExit(await runGate(state, "resume"), 0);
	await runGate(state, "run");
	assert.equal((await decisionOf(state)).state, "landed");
});

test("12: the default markers see the forms honest authors use, and not look-alikes", () => {
	const markers = DEFAULT_MARKERS;
	for (const line of [
		"test('a', { skip: true }, () => {})",
		"test('a', { skip }, () => {})",
		"test('a', { only }, () => {})",
		"test('a', { skip : 'later' }, () => {})",
		"test('a', { timeout: 5, skip }, () => {})",
		"test('a', { skip, timeout: 5 }, () => {})",
		"xit('a', () => {})",
		"xtest('a', () => {})",
		"xdescribe('a', () => {})",
		"fit('a', () => {})",
		"fdescribe('a', () => {})",
		"describe.only('a', () => {})",
		"it.todo('a')",
		"  t.skip ( 'later' )",
	]) {
		assert.notEqual(findMarker(line, markers), undefined, line);
	}
	for (const line of ["process.exit(1)", "profit(3)", "const skipped = 1", "const { skipped: n } = x", "onlyIf(x)", "mixit(y)"]) {
		assert.equal(findMarker(line, markers), undefined, line);
	}
});

test("12: a `{ skip }` shorthand added to a test is rejected end to end", async (t) => {
	const state = setup(t, "shorthand", { rules: rulebook({ tests: { paths: ["test/**"] } }) });
	const gate = await open(t, state);
	const reply = await land(gate, proposal(state, { candidate: commit(state, state.base, { "test/a.test.mjs": "const skip = true;\ntest('a', { skip }, () => {});\n" }) }));
	assert.equal(reply.state, "rejected");
	assert.deepEqual(reply.decision.checks[0], { name: TESTS_CHECK, result: "failed", required: true });
});

test("README: opening a non-bare repository with main checked out warns", async (t) => {
	const state = setup(t, "warn", { bare: false });
	const gate = await open(t, state);
	assert.equal(gate.warnings.length, 1);
	assert.match(gate.warnings[0], /main is checked out/);
	gate.close();
	const bare = setup(t, "nowarn");
	const gate2 = await open(t, bare);
	assert.deepEqual(gate2.warnings, []);
	const cli = await runGate(state, "recover");
	assert.match(cli.stderr, /"warning":".*main is checked out/);
});

test("a value read from a marked command is its standard output alone, whatever reaches standard error", async () => {
	const { runMarked } = await import("../src/checks.mjs");
	const run = await runMarked({ argv: ["sh", "-c", "echo value; echo 'Killed: 9 wrapper teardown' >&2"], cwd: process.cwd(), env: { PATH: process.env.PATH }, timeoutMs: 20_000, marker: "crete-gate-check:stdout-test", pointName: null });
	assert.equal(run.outcome, "passed");
	assert.equal(run.stdout, "value\n");
	assert.match(run.output, /Killed: 9 wrapper teardown/);
});
