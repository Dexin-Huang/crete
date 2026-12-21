// Identifiers and the checkpoint ref name.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
	checkpointRef,
	FormatError,
	parseCheckpointRef,
	parseSealRef,
	sealRef,
	validateCallId,
	validateJobId,
	validateProposalId,
	validateRunId,
	validateTry,
} from "../src/index.mjs";

const kinds = [
	[validateRunId, "run-7f3a2c"],
	[validateCallId, "call-0001"],
	[validateJobId, "job-fix-login-42"],
	[validateProposalId, "proposal-9"],
];

test("each kind of id accepts its own form", () => {
	for (const [validate, good] of kinds) assert.deepEqual(validate(good), { ok: true, value: good });
});

test("the kinds are distinct: no id validates as another kind", () => {
	for (const [validate] of kinds) {
		const accepted = kinds.filter(([, value]) => validate(value).ok);
		assert.equal(accepted.length, 1);
	}
});

test("ids reject bare numbers, paths, uppercase, odd hyphens, other types and overlong values", () => {
	const bad = [
		"4242",
		"run-",
		"run",
		"run-A1",
		"run--a",
		"run-a-",
		"-run-a",
		"run-a/b",
		"/run-a",
		"run-a.b",
		"run-a b",
		"run-..",
		` run-a`,
		`run-${"a".repeat(61)}`,
		4242,
		null,
		undefined,
		["run-a"],
	];
	for (const value of bad) {
		const result = validateRunId(value);
		assert.equal(result.ok, false, String(value));
		assert.ok(result.error instanceof FormatError);
	}
	assert.equal(validateRunId(`run-${"a".repeat(60)}`).ok, true, "64 characters is the most");
});

test("a try number is an integer from 1", () => {
	for (const good of [1, 2, 9007199254740991]) assert.equal(validateTry(good).ok, true);
	for (const bad of [0, -1, 1.5, "1", NaN, Infinity, 9007199254740992, null]) assert.equal(validateTry(bad).ok, false, String(bad));
});

test("checkpoint ref: built and parsed back", () => {
	const key = { runId: "run-7f3a2c", try: 3, callId: "call-12" };
	const ref = checkpointRef(key);
	assert.equal(ref, "refs/crete/checkpoints/run-7f3a2c/3/call-12");
	assert.deepEqual(parseCheckpointRef(ref), { ok: true, value: key });
});

test("checkpoint ref: building refuses an invalid key", () => {
	assert.throws(() => checkpointRef({ runId: "run-a", try: 0, callId: "call-b" }), FormatError);
	assert.throws(() => checkpointRef({ runId: "run-a/../x", try: 1, callId: "call-b" }), FormatError);
	assert.throws(() => checkpointRef({ runId: "run-a", try: 1, callId: "call-b", extra: 1 }), FormatError);
	assert.throws(() => checkpointRef(null), FormatError);
});

test("checkpoint ref: parsing refuses anything else", () => {
	const bad = [
		"refs/crete/checkpoints/run-a/1",
		"refs/crete/checkpoints/run-a/1/call-b/x",
		"refs/crete/checkpoints/run-a/01/call-b",
		"refs/crete/checkpoints/run-a/0/call-b",
		"refs/crete/checkpoints/run-a/1.0/call-b",
		"refs/crete/checkpoints/job-a/1/call-b",
		"refs/crete/checkpoints/run-a/1/run-b",
		"refs/crete/checkpoints/run-a/1/call-b.lock",
		"refs/heads/run-a/1/call-b",
		"refs/crete/checkpoints//1/call-b",
		"",
		42,
	];
	for (const ref of bad) {
		const result = parseCheckpointRef(ref);
		assert.equal(result.ok, false, String(ref));
		assert.ok(result.error instanceof FormatError);
	}
});

test("seal ref: built and parsed back", () => {
	const key = { runId: "run-7f3a2c", try: 3 };
	const ref = sealRef(key);
	assert.equal(ref, "refs/crete/sealed/run-7f3a2c/3");
	assert.deepEqual(parseSealRef(ref), { ok: true, value: key });
});

test("seal ref: building refuses an invalid key, parsing refuses anything else", () => {
	assert.throws(() => sealRef({ runId: "run-a", try: 0 }), FormatError);
	assert.throws(() => sealRef({ runId: "run-a", try: 1, callId: "call-b" }), FormatError);
	assert.throws(() => sealRef({ runId: "call-a", try: 1 }), FormatError);
	const bad = [
		"refs/crete/sealed/run-a",
		"refs/crete/sealed/run-a/1/call-b",
		"refs/crete/sealed/run-a/01",
		"refs/crete/sealed/job-a/1",
		"refs/crete/checkpoints/run-a/1",
		"refs/crete/sealed//1",
		null,
	];
	for (const ref of bad) {
		const result = parseSealRef(ref);
		assert.equal(result.ok, false, String(ref));
		assert.ok(result.error instanceof FormatError);
	}
});
