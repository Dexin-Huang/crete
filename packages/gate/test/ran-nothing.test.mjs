// Exit 0 is not proof a check measured anything: a check whose output says it ran nothing, or lacks what its
// rulebook's `expect.output` says a real run shows, is `not-run` and rejects the proposal.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { commit, land, NODE, open, proposal, readMain, rulebook, setup } from "./lib/harness.mjs";

/** A check that prints `text` and exits 0. */
const prints = (text, extra = {}) => ({ name: "unit", run: [NODE, "-e", `process.stdout.write(${JSON.stringify(text)})`], timeoutMs: 20_000, ...extra });
const ZERO_TESTS = "TAP version 13\n1..0\n# tests 0\n# suites 0\n# pass 0\n# fail 0\n";

test("a check that exits 0 but ran no test is not-run, its output kept, and the proposal rejected", async (t) => {
	const state = setup(t, "ran-nothing", { rules: rulebook({ checks: [prints(ZERO_TESTS)] }) });
	const gate = await open(t, state);
	const reply = await land(gate, proposal(state, { candidate: commit(state, state.base, { "x.txt": "x\n" }) }));
	assert.equal(reply.state, "rejected");
	const [unit] = gate.results("proposal-1");
	assert.equal(unit.result, "not-run");
	assert.equal(unit.exitCode, 0);
	assert.match(unit.detail, /^exit 0, but it ran nothing: its output has "# tests 0" \(pattern .* of the built-in list/);
	assert.match(reply.decision.reason, /unit exit 0, but it ran nothing/);
	const kept = join(state.dir, "outputs", "proposal-1-1-unit.log");
	assert.ok(existsSync(kept), "the output of the check that ran nothing is kept");
	assert.equal(readFileSync(kept, "utf8"), ZERO_TESTS);
	assert.equal(readMain(state), state.base);
});

test("expect.ranNothing: [] opts a check out of the built-in list; its own patterns replace it", async (t) => {
	const state = setup(t, "ran-nothing-optout", { rules: rulebook({ checks: [prints(ZERO_TESTS, { expect: { ranNothing: [] } })] }) });
	const gate = await open(t, state);
	const candidate = commit(state, state.base, { "x.txt": "x\n" });
	assert.equal((await land(gate, proposal(state, { candidate }))).state, "landed");
	assert.equal(readMain(state), candidate);

	const own = setup(t, "ran-nothing-own", { rules: rulebook({ checks: [prints("lint: 0 files checked\n", { expect: { ranNothing: ["^lint: 0 files"] } })] }) });
	const ownGate = await open(t, own);
	assert.equal((await land(ownGate, proposal(own, { candidate: commit(own, own.base, { "x.txt": "x\n" }) }))).state, "rejected");
	assert.match(ownGate.results("proposal-1")[0].detail, /pattern \/\^lint: 0 files\/ of expect\.ranNothing/);
});

test("expect.output: exit 0 without the expected output is not-run and rejected; with it, the proposal lands", async (t) => {
	const state = setup(t, "expect-output", { rules: rulebook({ checks: [prints("# tests 1\n# pass 1\n", { expect: { output: "^# pass ([2-9]|\\d{2,})$" } })] }) });
	const gate = await open(t, state);
	const reply = await land(gate, proposal(state, { candidate: commit(state, state.base, { "x.txt": "x\n" }) }));
	assert.equal(reply.state, "rejected");
	const [unit] = gate.results("proposal-1");
	assert.deepEqual([unit.result, unit.exitCode], ["not-run", 0]);
	assert.match(unit.detail, /does not match expect\.output/);

	const met = setup(t, "expect-output-met", { rules: rulebook({ checks: [prints("# tests 3\n# pass 3\n", { expect: { output: "^# pass [1-9]" } })] }) });
	const metGate = await open(t, met);
	assert.equal((await land(metGate, proposal(met, { candidate: commit(met, met.base, { "x.txt": "x\n" }) }))).state, "landed");
});

test("a check that silently prints nothing still passes: the built-in list matches only runners' ran-nothing lines", async (t) => {
	const state = setup(t, "ran-nothing-quiet", { rules: rulebook({ checks: [prints("")] }) });
	const gate = await open(t, state);
	assert.equal((await land(gate, proposal(state, { candidate: commit(state, state.base, { "x.txt": "x\n" }) }))).state, "landed");
});
