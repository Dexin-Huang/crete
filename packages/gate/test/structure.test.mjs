import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { decide, hashToken, parseRulebook, resumeGate, stopGate } from "../src/index.mjs";
import { deriveStructureChecks } from "../src/structure.mjs";
import { commit, land, open, proposal, readMain, rulebook, setup } from "./lib/harness.mjs";

const table = () => ({ pieces: {
	a: { kind: "runtime", paths: ["a/**"] },
	b: { kind: "runtime", paths: ["b/**"] },
	graph: { kind: "check", paths: ["checks/graph/**"], guards: ["a", "b"], command: "test -f structure.json && echo graph-ran" },
	"a-guard": { kind: "verification", paths: ["checks/a/**"], guards: ["a"], command: "test -f a/value && echo a-ran" },
	"b-guard": { kind: "harness", paths: ["checks/b/**"], guards: ["b"], command: "test -f b/value && echo b-ran" },
	shared: { kind: "check", paths: ["checks/shared/**"], guards: ["a", "b"], command: "echo shared-ran" },
} });
const rules = () => rulebook({ checks: [], structureChecks: { check: "graph", timeoutMs: 20_000 } });
const governed = (t, graph = table()) => setup(t, "structure", { rules: rules(), files: { "structure.json": JSON.stringify(graph), "a/value": "a", "b/value": "b" } });

test('owner landing runs new candidate guards and retains base guards and commands', async t => {
	const original = table();
	original.pieces.root = { kind: "runtime", paths: ["**"] };
	const state = governed(t, original);
	const hash = join(state.root, 'operator-hash');
	writeFileSync(hash, hashToken('token'));
	const gate = await open(t, state, { operatorTokenHashFile: hash });
	const graph = structuredClone(original);
	graph.pieces.cli = { kind: 'runtime', paths: ['packages/cli/**'] };
	graph.pieces['check-cli'] = { kind: 'check', paths: ['checks/cli/**'], guards: ['cli'], command: 'test -f packages/cli/value && echo cli-ran' };
	graph.pieces['a-guard'].command = 'echo new-a-ran';
	delete graph.pieces.shared;
	const candidate = commit(state, state.base, { 'structure.json': JSON.stringify(graph), 'packages/cli/value': 'cli', 'a/value': 'changed' });
	assert.equal(gate.submitRuleChange(proposal(state, { candidate }), 'token').state, 'received');
	await gate.run();
	assert.equal(gate.reply('proposal-1').state, 'landed');
	assert.deepEqual(gate.results('proposal-1').map(r => r.output.trim()), ['graph-ran', 'a-ran', 'shared-ran', 'new-a-ran', 'cli-ran']);
});

test('a changed structure station guarding changed code also runs its candidate command', async t => {
	const state = governed(t);
	const hash = join(state.root, 'operator-hash');
	writeFileSync(hash, hashToken('token'));
	const gate = await open(t, state, { operatorTokenHashFile: hash });
	const graph = table();
	graph.pieces.graph.command = 'echo candidate-graph; exit 9';
	const candidate = commit(state, state.base, { 'structure.json': JSON.stringify(graph), 'a/value': 'changed' });
	assert.equal(gate.submitRuleChange(proposal(state, { candidate }), 'token').state, 'received');
	await gate.run();
	assert.equal(gate.reply('proposal-1').state, 'rejected');
	assert.ok(gate.results('proposal-1').some(r => r.output.includes('candidate-graph') && r.result === 'failed'));
	assert.equal(readMain(state), state.base);
});

for (const [label, files, expected] of [
	["one piece", { "a/value": "changed" }, ["graph-ran", "a-ran", "shared-ran"]],
	["two pieces", { "a/value": "changed", "b/value": "changed" }, ["graph-ran", "a-ran", "b-ran", "shared-ran"]],
	["a check itself", { "checks/a/new": "changed" }, ["graph-ran"]],
]) test(`structure checks run the guard union for ${label}`, async t => {
	const state = governed(t);
	const gate = await open(t, state);
	const candidate = commit(state, state.base, files);
	const reply = await land(gate, proposal(state, { candidate }));
	assert.equal(reply.state, "landed", reply.decision?.reason);
	assert.deepEqual(gate.results("proposal-1").map(r => r.output.trim()), expected);
	assert.ok(reply.decision.checks.every(c => c.required && c.result === "passed"));
});

// Pieces a and b each with their own check, beside the guarding stations.
const owned = () => {
	const graph = table();
	graph.pieces.a.check = { command: "test -f a/value && echo a-own", safe: true };
	graph.pieces.b.check = { command: "test -f b/value && echo b-own" };
	return graph;
};

for (const [label, files, expected] of [
	["one piece", { "a/value": "changed" }, ["graph-ran", "a-own", "a-ran", "shared-ran"]],
	["two pieces", { "a/value": "changed", "b/value": "changed" }, ["graph-ran", "a-own", "b-own", "a-ran", "b-ran", "shared-ran"]],
	["no piece", { "checks/a/new": "changed" }, ["graph-ran"]],
]) test(`a touched piece's own check runs for ${label}`, async t => {
	const state = governed(t, owned());
	const gate = await open(t, state);
	const reply = await land(gate, proposal(state, { candidate: commit(state, state.base, files) }));
	assert.equal(reply.state, "landed", reply.decision?.reason);
	assert.deepEqual(gate.results("proposal-1").map(r => r.output.trim()), expected);
	assert.ok(reply.decision.checks.every(c => c.required && c.result === "passed"));
});

test("a failing own check blocks landing", async t => {
	const graph = owned();
	graph.pieces.b.check.command = "echo broken-b; exit 5";
	const state = governed(t, graph);
	const gate = await open(t, state);
	const reply = await land(gate, proposal(state, { candidate: commit(state, state.base, { "b/value": "change" }) }));
	assert.equal(reply.state, "rejected");
	assert.deepEqual(reply.decision.checks.find(c => c.name === "structure-2"), { name: "structure-2", result: "failed", required: true });
	assert.equal(readMain(state), state.base);
});

test("deletion and a rename between owners run both pieces' own checks", async t => {
	const state = governed(t, owned());
	const gate = await open(t, state);
	const reply = await land(gate, proposal(state, { candidate: commit(state, state.base, { "a/value": null, "b/moved": "a" }) }));
	assert.equal(reply.state, "rejected", "A's own check detects the removed required file");
	assert.deepEqual(reply.decision.checks.map(c => c.name), ["structure", "structure-1", "structure-2", "structure-4", "structure-5", "structure-6"]);
	assert.equal(reply.decision.checks.find(c => c.name === "structure-1").result, "failed");
});

for (const [label, mutate, expected] of [
	["edits", graph => { graph.pieces.a.check.command = "echo candidate-own"; }, ["graph-ran", "a-own", "a-ran", "shared-ran", "candidate-own"]],
	["removes", graph => { delete graph.pieces.a.check; }, ["graph-ran", "a-own", "a-ran", "shared-ran"]],
]) test(`a candidate that ${label} its own check is still judged by the base's`, async t => {
	const state = governed(t, owned());
	const hash = join(state.root, "operator-hash");
	writeFileSync(hash, hashToken("token"));
	const gate = await open(t, state, { operatorTokenHashFile: hash });
	const graph = owned();
	mutate(graph);
	const candidate = commit(state, state.base, { "structure.json": JSON.stringify(graph), "a/value": "changed" });
	assert.match(gate.submit(proposal(state, { candidate })).decision.reason, /this changes the rules/);
	assert.equal(gate.submitRuleChange(proposal(state, { n: 2, candidate }), "token").state, "received");
	await gate.run();
	assert.equal(gate.reply("proposal-2").state, "landed");
	assert.deepEqual(gate.results("proposal-2").map(r => r.output.trim()), expected);
});

test("structureChecks.kinds does not switch own checks off", () => {
	const parsed = parseRulebook(JSON.stringify({ version: 1, checks: [], structureChecks: { check: "graph", timeoutMs: 20_000, kinds: ["check"] } }));
	const derived = deriveStructureChecks(parsed.value, JSON.stringify(owned()), [{ path: "a/value" }]);
	assert.ok(derived.ok, derived.error);
	assert.deepEqual(derived.value.checks.map(c => [c.name, c.run[2]]), [
		["structure", "test -f structure.json && echo graph-ran"],
		["structure-1", "test -f a/value && echo a-own"],
		["structure-6", "echo shared-ran"],
	]);
});

test("structureChecks.kinds limits the derived stations to those kinds", () => {
	const parsed = parseRulebook(JSON.stringify({ version: 1, checks: [], structureChecks: { check: "graph", timeoutMs: 20_000, kinds: ["check"] } }));
	assert.ok(parsed.ok, parsed.error);
	const derived = deriveStructureChecks(parsed.value, JSON.stringify(table()), [{ path: "a/value" }]);
	assert.ok(derived.ok, derived.error);
	assert.deepEqual(derived.value.checks.map(c => c.run[2]), ["test -f structure.json && echo graph-ran", "echo shared-ran"]);
	assert.equal(parseRulebook(JSON.stringify({ version: 1, checks: [], structureChecks: { check: "graph", timeoutMs: 1, kinds: ["runtime"] } })).ok, false);
});

test("a failing derived guard blocks landing through decide", async t => {
	const graph = table();
	graph.pieces["a-guard"].command = "echo broken-a; exit 7";
	const state = governed(t, graph);
	const gate = await open(t, state);
	const reply = await land(gate, proposal(state, { candidate: commit(state, state.base, { "a/value": "change" }) }));
	assert.equal(reply.state, "rejected");
	assert.ok(reply.decision.checks.some(c => c.required && c.result === "failed"));
	assert.equal(readMain(state), state.base);
	assert.equal(gate.results("proposal-1")[1].exitCode, 7);
	assert.equal(reply.decision.reason, 'required checks did not pass: a-guard exit 7; shared not run: a-guard did not pass');
});

for (const [files, pattern] of [
	[{ "unowned.txt": "new" }, /unowned.txt: expected one owner, found 0/],
	[{ "a/value": null, "unowned.txt": "a" }, /unowned.txt: expected one owner, found 0/],
]) test("unowned changes fail including rename destinations", async t => {
	const state = governed(t);
	const gate = await open(t, state);
	const reply = await land(gate, proposal(state, { candidate: commit(state, state.base, files) }));
	assert.equal(reply.state, "rejected");
	assert.match(reply.decision.reason, pattern);
	assert.equal(readMain(state), state.base);
});

test("deletion and a rename between owners select both sides", async t => {
	const state = governed(t);
	const gate = await open(t, state);
	const reply = await land(gate, proposal(state, { candidate: commit(state, state.base, { "a/value": null, "b/moved": "a" }) }));
	assert.equal(reply.state, "rejected", "A's guard detects the removed required file");
	assert.deepEqual(reply.decision.checks.map(c => c.name), ["structure", "structure-4", "structure-5", "structure-6"]);
});

test("table changes require the rule-change entry and still use base commands", async t => {
	const state = governed(t);
	const hash = join(state.root, "operator-hash");
	writeFileSync(hash, hashToken("token"));
	const gate = await open(t, state, { operatorTokenHashFile: hash });
	const graph = table();
	graph.pieces.graph.command = "exit 9";
	const candidate = commit(state, state.base, { "structure.json": JSON.stringify(graph) });
	assert.match(gate.submit(proposal(state, { candidate })).decision.reason, /this changes the rules/);
	assert.equal(gate.submitRuleChange(proposal(state, { n: 2, candidate }), "token").state, "received");
	await gate.run();
	assert.equal(gate.reply("proposal-2").state, "landed");
	assert.deepEqual(gate.results("proposal-2").map(r => r.output.trim()), ["graph-ran"]);
});

test("derived checks survive reopening a passed proposal", async t => {
	const state = governed(t);
	let gate = await open(t, state);
	stopGate(state.dir);
	const candidate = commit(state, state.base, { "b/value": "change" });
	assert.equal((await land(gate, proposal(state, { candidate }))).state, "passed");
	gate.close();
	gate = await open(t, state);
	resumeGate(state.dir);
	await gate.run();
	assert.equal(gate.reply("proposal-1").state, "landed");
	assert.equal(gate.reply("proposal-1").decision.checks.length, 3);
});

test("structureChecks validates its option", () => {
	assert.equal(parseRulebook(rules()).ok, true);
	for (const option of [true, {}, { check: "", timeoutMs: 1 }, { check: "graph", timeoutMs: 0 }, { check: "graph", timeoutMs: 1, extra: true }]) {
		const result = parseRulebook(rulebook({ structureChecks: option }));
		assert.equal(result.ok, false);
		assert.match(result.error, /structureChecks/);
	}
});

for (const [mutate, expected] of [
	[graph => { graph.pieces.graph.command = " "; }, /non-empty command/],
	[graph => { graph.pieces.graph.guards = ["a-guard"]; }, /guards must name runtime/],
	[graph => { graph.pieces.graph.guards = ["missing"]; }, /invalid guards/],
	[graph => { graph.pieces.b.paths = ["a/**"]; }, /found 2/],
	[graph => { delete graph.pieces.graph; }, /expected the structure-check station/],
	[graph => { graph.pieces.a.check = { command: " " }; }, /non-empty check command/],
	[graph => { graph.pieces["a-guard"].check = { command: "exit 0" }; }, /only runtime pieces that are not testOnly/],
]) test("invalid base structure blocks a proposal", async t => {
	const graph = table();
	mutate(graph);
	const state = governed(t, graph);
	const gate = await open(t, state);
	const reply = await land(gate, proposal(state, { candidate: commit(state, state.base, { "a/value": "new" }) }));
	assert.equal(reply.state, "rejected");
	assert.match(reply.decision.reason, expected);
	assert.equal(readMain(state), state.base);
});

test("the structure check always runs and its failure blocks landing", async t => {
	const graph = table();
	graph.pieces.graph.command = "echo invalid-graph; exit 8";
	const state = governed(t, graph);
	const gate = await open(t, state);
	const reply = await land(gate, proposal(state, { candidate: commit(state, state.base, { "checks/a/new": "new" }) }));
	assert.equal(reply.state, "rejected");
	assert.deepEqual(reply.decision.checks, [{ name: "structure", result: "failed", required: true }]);
	assert.equal(readMain(state), state.base);
});

test("selection retains explicit checks and rejects name collisions or missing results", () => {
	const base = parseRulebook(rulebook({ structureChecks: { check: "graph", timeoutMs: 1000 } })).value;
	assert.throws(() => decide(base, []), /derive structure checks/);
	const expanded = deriveStructureChecks(base, JSON.stringify(table()), [{ path: "a/value" }]);
	assert.equal(expanded.ok, true);
	assert.deepEqual(expanded.value.checks.map(c => c.name), ["structure", "unit", "structure-4", "structure-6"]);
	assert.equal(decide(expanded.value, [{ name: "unit", result: "passed" }]).state, "rejected");
	base.checks[0].name = "structure";
	assert.match(deriveStructureChecks(base, JSON.stringify(table()), []).error, /collide/);
	assert.equal(deriveStructureChecks(base, null, []).ok, false);
	assert.equal(deriveStructureChecks(base, "{", []).ok, false);
});

for (const parent of ['**', 'a/**']) test(`nearest folder selects child guards under ${parent}`, () => {
	const graph = table();
	graph.pieces.a.paths = [parent];
	graph.pieces.b.paths = ['a/child/**'];
	const select = path => deriveStructureChecks(parseRulebook(rules()).value, JSON.stringify(graph), [{ path }]);
	assert.equal(select('a/child/value').ok, true);
	assert.deepEqual(select('a/child/value').value.checks.map(c => c.run[2]), [graph.pieces.graph.command, graph.pieces['b-guard'].command, graph.pieces.shared.command]);
	assert.deepEqual(select('a/loose').value.checks.map(c => c.run[2]), [graph.pieces.graph.command, graph.pieces['a-guard'].command, graph.pieces.shared.command]);
});

test('gate refuses multi-folder and partial ownership paths', () => {
	for (const paths of [['a/**', 'b/**'], ['a/*.mjs'], ['../a/**']]) {
		const graph = table();
		graph.pieces.a.paths = paths;
		assert.match(deriveStructureChecks(parseRulebook(rules()).value, JSON.stringify(graph), []).error, /paths must name exactly one whole folder subtree/);
	}
});

test('refusal names distinguish base and candidate commands for the same station', () => {
	const graph = table();
	const candidate = table();
	candidate.pieces['a-guard'].command = 'echo changed';
	const derived = deriveStructureChecks(parseRulebook(rules()).value, JSON.stringify(graph), [{ path: 'a/value' }], JSON.stringify(candidate));
	assert.ok(derived.ok, derived.error);
	const guards = derived.value.checks.filter(check => check.station === 'a-guard');
	assert.equal(guards.length, 2);
	const results = derived.value.checks.map(check => ({ name: check.name, result: check.station === 'a-guard' ? 'failed' : 'passed', detail: 'exit 1' }));
	assert.equal(decide(derived.value, results).reason, `required checks did not pass: a-guard (${guards[0].name}) exit 1; a-guard (${guards[1].name}) exit 1`);
});

test("promise: a folder's own row is the owner's to change, and its checks run from the landing that brings it", async t => {
	const state = governed(t);
	const hash = join(state.root, "operator-hash");
	writeFileSync(hash, hashToken("token"));
	const gate = await open(t, state, { operatorTokenHashFile: hash });
	const row = { name: "c", kind: "runtime", check: { command: "test -f c/value && echo c-own" } };
	const candidate = commit(state, state.base, { "c/part.json": JSON.stringify(row), "c/value": "c" });
	assert.match(gate.submit(proposal(state, { candidate })).decision.reason, /changes c\/part\.json; this changes the rules/);
	assert.equal(gate.submitRuleChange(proposal(state, { n: 2, candidate }), "token").state, "received");
	await gate.run();
	assert.equal(gate.reply("proposal-2").state, "landed");
	assert.ok(gate.results("proposal-2").some(r => r.output.trim() === "c-own"));

	const removed = commit(state, candidate, { "c/part.json": null });
	assert.match(gate.submit(proposal(state, { n: 3, base: candidate, candidate: removed })).decision.reason, /this changes the rules/);
	const twice = commit(state, candidate, { "d/part.json": JSON.stringify(row) });
	gate.submitRuleChange(proposal(state, { n: 4, base: candidate, candidate: twice }), "token");
	await gate.run();
	assert.equal(gate.reply("proposal-4").state, "rejected");
	assert.match(gate.reply("proposal-4").decision.reason, /d\/part\.json: c already has a row/);
	assert.equal(readMain(state), candidate);
});
