import assert from "node:assert/strict";
import { test } from "node:test";
import { encode, decode, validateMessage, validateProposal, validateDecision, validateGetDecisionReply } from "../src/gate.mjs";

const proposal = { type: "Proposal", version: 1, proposalId: "proposal-one", jobId: "job-one", runId: "run-one", try: 1, base: "a".repeat(40), candidate: "b".repeat(40), rulebookVersion: 1 };
test("the public gate contract round-trips proposals and rejects unknown or malformed fields", () => {
	assert.equal(validateProposal(proposal).ok, true);
	assert.deepEqual(decode(encode(proposal)), { ok: true, value: proposal });
	for (const patch of [{ extra: true }, { candidate: "HEAD" }, { try: 0 }, { version: 2 }]) assert.equal(validateProposal({ ...proposal, ...patch }).ok, false);
	assert.equal(validateMessage({ type: "RunRequest", version: 1 }).ok, false);
});
test("landed decisions require passing required checks and matching replies", () => {
	const decision = { type: "Decision", version: 1, proposalId: proposal.proposalId, state: "landed", main: proposal.candidate, checks: [{ name: "unit", result: "passed", required: true }] };
	assert.equal(validateDecision(decision).ok, true);
	assert.equal(validateDecision({ ...decision, checks: [] }).ok, false);
	assert.equal(validateDecision({ ...decision, checks: [{ name: "unit", result: "failed", required: true }] }).ok, false);
	const reply = { type: "GetDecisionReply", version: 1, proposalId: proposal.proposalId, state: "landed", decision };
	assert.equal(validateGetDecisionReply(reply).ok, true);
	assert.equal(validateGetDecisionReply({ ...reply, proposalId: "proposal-other" }).ok, false);
});
