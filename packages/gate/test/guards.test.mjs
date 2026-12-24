// The guards: test weakening, rule changes (operator credential), protected paths, the stop switch, the landing budget.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { validateDecision } from "@crete/protocol";
import { gapChanges, hashToken, promiseChanges, RULEBOOK_PATH, resumeGate, stopGate, TESTS_CHECK } from "../src/index.mjs";
import { fixtureTable } from "./lib/table.mjs";
import { commit, expectExit, land, open, pass, proposal, readMain, rulebook, runGate, setup } from "./lib/harness.mjs";

const TESTS = { paths: ["test/**", "**/*.test.mjs"] };

for (const [file, marker, source] of [
	['src/lib.rs', '#[ignore', '#[test]\n#[ignore]\nfn inline() {}\n'],
	['src/lib.rs', '#[cfg(any())]', '#[test]\n#[cfg(any())]\nfn inline() {}\n'],
	...['.skip(', '.only(', '.todo('].map(marker => ['src/inline.mjs', marker, `test${marker}'inline', () => {});\n`]),
	...['skip', 'todo'].map(option => ['src/inline.mjs', `{ ${option}`, `test('inline', { ${option}: true }, () => {});\n`]),
	['src/lib.rs', '#[disabled', '#[test]\n#[disabled]\nfn inline() {}\n'],
]) test(`inline marker guard refuses ${marker} with extended defaults`, async t => {
	const state = setup(t, 'inlinemarker', { rules: rulebook({ tests: { ...TESTS, markers: ['#[disabled'] } }) });
	const gate = await open(t, state);
	const reply = await land(gate, proposal(state, { candidate: commit(state, state.base, { [file]: source }) }));
	assert.equal(reply.state, 'rejected');
	assert.equal(readMain(state), state.base);
	assert.match(gate.results('proposal-1')[0].output, /adds .+ to src\//);
});

for (const [name, files, finding] of [
	["deletes a test file", { "test/a.test.mjs": null }, /deletes test file test\/a.test.mjs/],
	["renames a test file", { "test/a.test.mjs": null, "attic/a.mjs": "test('a', () => {});\n" }, /renames test file test\/a.test.mjs to attic\/a.mjs/],
	["adds a skip marker", { "test/a.test.mjs": "test.skip('a', () => {});\n" }, /adds "\.skip\(" to test\/a.test.mjs/],
	["adds an only marker in a new test file", { "src/b.test.mjs": "test.only('b', () => {});\n" }, /adds "\.only\(" to src\/b.test.mjs/],
]) {
	test(`test-weakening guard: a candidate that ${name} is rejected`, async (t) => {
		const state = setup(t, "weaken", { rules: rulebook({ tests: TESTS }) });
		const gate = await open(t, state);
		const reply = await land(gate, proposal(state, { candidate: commit(state, state.base, files) }));
		assert.equal(reply.state, "rejected");
		assert.deepEqual(reply.decision.checks, [
			{ name: TESTS_CHECK, result: "failed", required: true },
			// The required guard failed first, so `unit` is not run (the rulebook does not ask for runAllChecks).
			{ name: "unit", result: "not-run", required: true },
		]);
		assert.match(gate.results("proposal-1")[0].output, finding);
		assert.match(gate.results("proposal-1")[0].output, /Restore the test[\s\S]*owner[\s\S]*tests.allow[\s\S]*rule change/);
		assert.equal(readMain(state), state.base);
	});
}

test("test-weakening guard: adding tests and code passes; the rulebook's allow list lets a deletion through", async (t) => {
	const state = setup(t, "allow", { rules: rulebook({ tests: TESTS }) });
	const gate = await open(t, state);
	const more = commit(state, state.base, { "test/b.test.mjs": "test('b', () => {});\n", "src/x.mjs": "export const skip = 1;\n" });
	assert.equal((await land(gate, proposal(state, { n: 1, candidate: more }))).state, "landed");
	gate.close();
	const allowing = setup(t, "allow2", { rules: rulebook({ tests: { ...TESTS, allow: ["delete"] } }) });
	const gate2 = await open(t, allowing);
	const reply = await land(gate2, proposal(allowing, { candidate: commit(allowing, allowing.base, { "test/a.test.mjs": null }) }));
	assert.equal(reply.state, "landed");
});

// The scan of JavaScript and TypeScript test files reads markers in code only (journey 13 drives the common forms end
// to end); these are the edges: lines that span, division against a regular expression, other file types, and a file
// the scanner cannot read to its end.
for (const [name, file, text, rejected] of [
	["a skip inside a template expression that spans lines", "test/t.test.mjs", "const s = `a ${\n  it.skip('x')\n} b`;\n", true],
	["a marker inside a multi-line template literal's text", "test/t.test.ts", "const s = `\nit.skip(\n`;\n", false],
	["a marker inside a multi-line block comment", "test/t.test.cjs", "/*\n * describe.only(\n */\n", false],
	["a skip after a division on the same line", "test/t.test.mjs", "const r = a / b; it.skip('x', f) / c;\n", true],
	["a skip after a regular expression on the same line", "test/t.test.mjs", "const r = /'/.test(s); it.skip('x', f);\n", true],
	["a quoted marker in a file that is not a script (plain text)", "test/notes.md", "Never use `it.skip(` here.\n", true],
	["a quoted marker in a script the scanner cannot read to its end (plain text)", "test/t.test.mjs", "const s = `never closed '.skip(';\n", true],
]) {
	test(`test-weakening guard: ${name} is ${rejected ? "rejected" : "not a marker"}`, async (t) => {
		const state = setup(t, "scan", { rules: rulebook({ tests: TESTS }) });
		const gate = await open(t, state);
		const reply = await land(gate, proposal(state, { candidate: commit(state, state.base, { [file]: text }) }));
		assert.equal(reply.state, rejected ? "rejected" : "landed", gate.results("proposal-1")[0].output);
	});
}

test("rule-change guard: a candidate that changes the rulebook is rejected by submit; through submitRuleChange it needs the operator token", async (t) => {
	const state = setup(t, "rules");
	const hashFile = join(state.root, "operator-token.sha256");
	writeFileSync(hashFile, `${hashToken("let-me-change-the-rules")}\n`);
	const gate = await open(t, state, { operatorTokenHashFile: hashFile });
	const change = commit(state, state.base, { [RULEBOOK_PATH]: rulebook({ version: 2, checks: [pass("unit"), pass("more")] }) });
	const plain = gate.submit(proposal(state, { n: 1, candidate: change }));
	assert.equal(plain.state, "rejected");
	assert.match(plain.decision.reason, /changes \.crete\/rulebook\.json; this changes the rules[\s\S]*crete-workspace land <branch> --owner/);
	assert.throws(() => gate.submitRuleChange(proposal(state, { n: 2, candidate: change }), "wrong"), { name: "GateError", code: "credential" });
	assert.throws(() => gate.submitRuleChange(proposal(state, { n: 2, candidate: change }), undefined), { code: "credential" });
	assert.equal(gate.reply("proposal-2").state, "unknown", "a refused credential records nothing");
	const lowered = commit(state, state.base, { [RULEBOOK_PATH]: rulebook({ version: 1, checks: [pass("other")] }) });
	assert.equal(gate.submitRuleChange(proposal(state, { n: 3, candidate: lowered }), "let-me-change-the-rules").state, "rejected", "a rule change must raise the version");
	assert.equal(gate.submitRuleChange(proposal(state, { n: 4, candidate: change }), "let-me-change-the-rules").state, "received");
	await gate.run();
	assert.equal(gate.reply("proposal-4").state, "landed");
	assert.equal(readMain(state), change);
	// The checks that judged it were the base's rulebook ("unit" only), never the candidate's.
	assert.deepEqual(
		gate.results("proposal-4").map((r) => r.name),
		["unit"],
	);
	// Proposals now name version 2.
	const next = commit(state, change, { "x.txt": "x\n" });
	assert.equal(gate.submit(proposal(state, { n: 5, base: change, candidate: next, version: 1 })).state, "stale");
	assert.equal((await land(gate, proposal(state, { n: 6, base: change, candidate: next, version: 2 }))).state, "landed");
	assert.deepEqual(
		gate.results("proposal-6").map((r) => r.name),
		["unit", "more"],
	);
});

test("rule-change guard: without a configured credential, or with the hash file inside the governed repository, nothing is accepted", async (t) => {
	const state = setup(t, "nocred", { bare: false });
	const change = commit(state, state.base, { [RULEBOOK_PATH]: rulebook({ version: 2 }) });
	const gate = await open(t, state);
	assert.throws(() => gate.submitRuleChange(proposal(state, { candidate: change }), "x"), { code: "credential" });
	gate.close();
	const inside = join(state.repo, "token.sha256");
	writeFileSync(inside, hashToken("x"));
	const gate2 = await open(t, state, { operatorTokenHashFile: inside });
	assert.throws(() => gate2.submitRuleChange(proposal(state, { candidate: change }), "x"), { code: "credential", message: /outside the governed repository/ });
});

test("protected paths in the rulebook are guarded like the rulebook itself", async (t) => {
	const state = setup(t, "protected", { rules: rulebook({ protected: ["docs/THREAT-MODEL.md", "ci/**"] }) });
	const gate = await open(t, state);
	const reply = gate.submit(proposal(state, { candidate: commit(state, state.base, { "ci/run.sh": "exit 0\n" }) }));
	assert.equal(reply.state, "rejected");
	assert.match(reply.decision.reason, /changes ci\/run.sh/);
});

test("stop switch: while set, passing proposals wait in passed and main does not move; after resume they land", async (t) => {
	const state = setup(t, "stop");
	const gate = await open(t, state);
	stopGate(state.dir, "operator drill");
	const candidate = commit(state, state.base, { "x.txt": "x\n" });
	const reply = await land(gate, proposal(state, { candidate }));
	assert.equal(reply.state, "passed");
	assert.equal(readMain(state), state.base);
	await gate.run();
	const held = gate.audit("proposal-1").filter((row) => row.event === "held");
	assert.equal(held.length, 1, "one hold note per reason");
	assert.match(held[0].detail.reason, /stop switch is on: operator drill/);
	resumeGate(state.dir);
	await gate.run();
	assert.equal(gate.reply("proposal-1").state, "landed");
	assert.equal(readMain(state), candidate);
});

test("stop switch from the command line, also over a proposal recovered in landing", async (t) => {
	const state = setup(t, "stopcli");
	const candidate = commit(state, state.base, { "x.txt": "x\n" });
	expectExit(await runGate(state, "submit", proposal(state, { candidate })), 0);
	await runGate(state, "run", undefined, { killAt: "landing.recorded" });
	expectExit(await runGate(state, "stop", undefined, { args: ["--reason", "hold everything"] }), 0);
	const recovered = await runGate(state, "recover");
	assert.deepEqual(
		recovered.lines.map((r) => r.state),
		["landing"],
		"recovery does not retry the move while stopped",
	);
	assert.equal(readMain(state), state.base);
	expectExit(await runGate(state, "resume"), 0);
	// Opening the ledger again recovers `landing`: the stop switch is off, so the move is retried.
	expectExit(await runGate(state, "run"), 0);
	const decided = await runGate(state, "decision", { type: "GetDecision", version: 1, proposalId: "proposal-1" });
	assert.equal(decided.lines[0].state, "landed");
	assert.equal(readMain(state), candidate);
});

test("landing budget: at most N landings per window; the next waits in passed until the window moves on", async (t) => {
	const state = setup(t, "budget", { rules: rulebook({ landingBudget: { landings: 1, windowMs: 60_000 } }) });
	let clock = 1_000_000;
	const gate = await open(t, state, { now: () => clock });
	const first = commit(state, state.base, { "a.txt": "a\n" });
	assert.equal((await land(gate, proposal(state, { n: 1, candidate: first }))).state, "landed");
	clock += 1000;
	const second = commit(state, first, { "b.txt": "b\n" });
	assert.equal((await land(gate, proposal(state, { n: 2, base: first, candidate: second }))).state, "passed");
	assert.match(gate.audit("proposal-2").at(-1).detail.reason, /landing budget is spent: 1 of 1 landings/);
	assert.equal(readMain(state), first);
	clock += 60_000;
	await gate.run();
	const reply = gate.reply("proposal-2");
	assert.equal(reply.state, "landed");
	assert.ok(validateDecision(reply.decision).ok);
	assert.equal(readMain(state), second);
});

for (const definition of ['#[test]', '#[tokio::test]', '#[tokio::test(flavor = "multi_thread")]', '#[rstest]', "test('inline', () => {});", "  it('inline', () => {});", "describe('inline', () => {});"]) {
	test(`definition guard refuses removing ${definition} from an ordinary source file`, async t => {
		const file = definition.trim().startsWith('#') ? 'src/lib.rs' : 'src/lib.mjs';
		const state = setup(t, 'inline', { rules: rulebook({ tests: TESTS }), files: { [file]: `// implementation\n${definition}\n` } });
		const gate = await open(t, state);
		const reply = await land(gate, proposal(state, { candidate: commit(state, state.base, { [file]: '// implementation\n' }) }));
		assert.equal(reply.state, 'rejected');
		assert.equal(readMain(state), state.base);
		const output = gate.results('proposal-1')[0].output;
		assert.match(output, /test definitions decreased by 1/);
		assert.ok(output.includes(`${file}:2: ${definition.trim()}`), output);
	});
}

test('definition guard counts across files, permits moves and additions, and honors delete', async t => {
	const original = 'pub fn value() {}\n#[test]\nfn inline() {}\n';
	for (const [name, changes, allow, expected] of [
		['move', { 'src/lib.rs': 'pub fn value() {}\n', 'src/other.rs': '#[test]\nfn moved() {}\n' }, [], 'landed'],
		['add', { 'src/other.rs': '#[rstest]\nfn added() {}\n' }, [], 'landed'],
		['allow', { 'src/lib.rs': 'pub fn value() {}\n' }, ['delete'], 'landed'],
		['net-loss', { 'src/lib.rs': 'pub fn value() {}\n', 'src/other.rs': '#[test]\nfn added() {}\n', 'src/second.rs': '' }, [], 'rejected'],
	]) {
		const state = setup(t, name, { rules: rulebook({ tests: { ...TESTS, allow } }), files: { 'src/lib.rs': original, 'src/second.rs': '#[test]\nfn second() {}\n' } });
		const gate = await open(t, state);
		const reply = await land(gate, proposal(state, { candidate: commit(state, state.base, changes) }));
		assert.equal(reply.state, expected, name);
		if (name === 'move') assert.match(gate.results('proposal-1')[0].output, /test definitions in changed files: 1 \(was 1\)/);
	}
});

test('custom definition patterns replace defaults and match each line once', async t => {
	const state = setup(t, 'customdefs', { rules: rulebook({ tests: { ...TESTS, definitions: ['^case ', '^case important'] } }), files: { 'src/spec.txt': 'case important one\ncase two\n#[test]\n' } });
	const gate = await open(t, state);
	const candidate = commit(state, state.base, { 'src/spec.txt': 'case important one\ncase two\n' });
	assert.equal((await land(gate, proposal(state, { candidate }))).state, 'landed');
	const reduced = commit(state, candidate, { 'src/spec.txt': 'case important one\n' });
	assert.equal((await land(gate, proposal(state, { n: 2, base: candidate, candidate: reduced }))).state, 'rejected');
	assert.match(gate.results('proposal-2')[0].output, /test definitions decreased by 1/);
});

const KEPT = "test('promise: stock leaves out what it has none of', () => { check(); });\n";
const withPromise = (t, name) => {
	const state = setup(t, name);
	return { state, first: commit(state, state.base, { "stock/test/a.test.mjs": KEPT }) };
};
for (const [name, files, dropped] of [
	["deletes its test", { "stock/test/a.test.mjs": null }, true],
	["rewords it", { "stock/test/a.test.mjs": KEPT.replace("none of", "little of") }, true],
	["comments it out", { "stock/test/a.test.mjs": `/*\n${KEPT}*/\n` }, true],
	["skips it", { "stock/test/a.test.mjs": KEPT.replace("test(", "test.skip(") }, true],
	["empties its test", { "stock/test/a.test.mjs": KEPT.replace("check();", "") }, true],
	["moves it to another part", { "stock/test/a.test.mjs": null, "shelf/test/b.test.mjs": KEPT }, false],
	["renames its file and adds a test", { "stock/test/a.test.mjs": null, "stock/test/c.test.mjs": `${KEPT}test('more', () => { check(); });\n` }, false],
]) {
	test(`a promise: a change that ${name} is ${dropped ? "refused without the owner" : "allowed"}`, async (t) => {
		const { state, first } = withPromise(t, "promise");
		const gate = await open(t, state);
		assert.equal((await land(gate, proposal(state, { n: 1, candidate: first }))).state, "landed");
		const reply = await land(gate, proposal(state, { n: 2, base: first, candidate: commit(state, first, files) }));
		assert.equal(reply.state, dropped ? "rejected" : "landed");
		if (dropped) assert.match(reply.decision.reason, /drops the promise "stock leaves out what it has none of" \(stock\/test\/a\.test\.mjs\).*--owner/);
	});
}
test("a promise: the owner can end one, and a revert may undo the one its landing made", async (t) => {
	const { state, first } = withPromise(t, "promiseowner");
	const hashFile = join(state.root, "operator-token.sha256");
	writeFileSync(hashFile, `${hashToken("the-key")}\n`);
	const gate = await open(t, state, { operatorTokenHashFile: hashFile });
	assert.equal((await land(gate, proposal(state, { n: 1, candidate: first }))).state, "landed");
	const { proposalId } = await land(gate, gate.proposeRevert("proposal-1"));
	assert.equal(gate.reply(proposalId).state, "landed");
	const again = commit(state, readMain(state), { "stock/test/a.test.mjs": KEPT });
	assert.equal((await land(gate, proposal(state, { n: 2, base: readMain(state), candidate: again }))).state, "landed");
	const ended = commit(state, again, { "stock/test/a.test.mjs": null });
	gate.submitRuleChange(proposal(state, { n: 3, base: again, candidate: ended }), "the-key");
	await gate.run();
	assert.equal(gate.reply("proposal-3").state, "landed");
});

test("a promise: a change that rewrites its test and keeps its words is told apart", (t) => {
	const { state, first } = withPromise(t, "promisetest");
	const easier = commit(state, first, { "stock/test/a.test.mjs": KEPT.replace("check()", "true") });
	const { dropped, retested } = promiseChanges(state.repo, first, easier, [{ path: "stock/test/a.test.mjs" }]);
	assert.deepEqual([dropped, retested.map(({ promise }) => promise)], [[], ["stock leaves out what it has none of"]]);
});

const MAPPED = {
	"structure.json": JSON.stringify(fixtureTable()),
	"a/index.mjs": "export const a = 1;\n",
	"a/old.c": "int one;\n",
	"graph.mjs": "process.exit(0);\n",
};
const LOADS = "export const load = name => import(name);\n";
const mapped = (t, name) => setup(t, name, { rules: rulebook({ checks: [], structureChecks: { check: "graph", timeoutMs: 20_000 } }), files: MAPPED });
for (const [name, files, refused] of [
	["adds code no reader reads", { "a/new.c": "int two;\n" }, /adds gaps, what does not fit the map: unread: a\/new\.c.*--owner/],
	["adds a load the checker cannot follow", { "a/index.mjs": LOADS }, /adds gaps[^;]*computed: a\/index\.mjs/],
	["leaves a one-off file nothing names", { "a/scratch-result.json": "{}\n" }, /adds gaps[^;]*loose: a\/scratch-result\.json/],
	["adds a file its code reads", { "a/rates.json": "{}\n", "a/index.mjs": "export const file = new URL('rates.json', import.meta.url);\n" }, null],
	["renames an unread file", { "a/old.c": null, "a/moved.c": "int one;\n" }, null],
	["removes one", { "a/old.c": null }, null],
	["changes one", { "a/old.c": "int three;\n" }, null],
	["loads by a computed name in a test", { "a/test/a.test.mjs": LOADS }, null],
]) {
	test(`a gap: a change that ${name} is ${refused ? "refused without the owner" : "allowed"}`, async (t) => {
		const state = mapped(t, "gap");
		const gate = await open(t, state);
		const reply = await land(gate, proposal(state, { candidate: commit(state, state.base, files) }));
		assert.equal(reply.state, refused ? "rejected" : "landed", reply.decision?.reason);
		if (refused) assert.match(reply.decision.reason, refused);
	});
}

test("a gap: the owner may add one, and a revert may bring back the one its landing closed", async (t) => {
	const state = mapped(t, "gapowner");
	const hashFile = join(state.root, "operator-token.sha256");
	writeFileSync(hashFile, `${hashToken("the-key")}\n`);
	const gate = await open(t, state, { operatorTokenHashFile: hashFile });
	const closed = commit(state, state.base, { "a/old.c": null });
	assert.equal((await land(gate, proposal(state, { n: 1, candidate: closed }))).state, "landed");
	const { proposalId } = await land(gate, gate.proposeRevert("proposal-1"));
	assert.equal(gate.reply(proposalId).state, "landed");
	const base = readMain(state);
	const added = commit(state, base, { "a/new.c": "int two;\n" });
	gate.submitRuleChange(proposal(state, { n: 2, base, candidate: added }), "the-key");
	await gate.run();
	assert.equal(gate.reply("proposal-2").state, "landed");
	assert.deepEqual(gapChanges(state.repo, base, added), [{ kind: "unread", part: "a", where: "a/new.c" }]);
});
