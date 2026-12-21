// The gate wire contract. Shared by the full protocol and the public method kit.
import { at, count, fail, fields, isPlainObject, matches, oneOf, text } from "./check.mjs";
import { FormatError } from "./errors.mjs";
import { idProblem, tryProblem } from "./ids.mjs";
import { canonicalJson } from "./json.mjs";
import { proposal as proposalMachine } from "./machines.mjs";

export const VERSION = 1;
export const CHECK_RESULTS = Object.freeze(["passed", "failed", "not-run"]);
export const UNKNOWN = "unknown";

export function envelope(s, path, value, type, required, optional) {
	if (!isPlainObject(value)) fail(s, path, "must be a plain object");
	if (value.type !== type) fail(s, at(path, "type"), `must be ${type}`);
	if (value.version !== VERSION) fail(s, at(path, "version"), `must be ${VERSION}`);
	fields(s, path, value, ["type", "version", ...required], optional);
}

export function id(s, path, kind, value) {
	const problem = idProblem(kind, value);
	if (problem) fail(s, path, problem);
}

export function tryNumber(s, path, value) {
	const problem = tryProblem(value);
	if (problem) fail(s, path, problem);
}

export const gateChecks = {
	Proposal(s, path, v) {
		envelope(s, path, v, "Proposal", ["proposalId", "jobId", "runId", "try", "base", "candidate", "rulebookVersion"]);
		id(s, at(path, "proposalId"), "proposal id", v.proposalId);
		id(s, at(path, "jobId"), "job id", v.jobId);
		id(s, at(path, "runId"), "run id", v.runId);
		tryNumber(s, at(path, "try"), v.try);
		matches(s, at(path, "base"), v.base, "commit");
		matches(s, at(path, "candidate"), v.candidate, "commit");
		count(s, at(path, "rulebookVersion"), v.rulebookVersion, 1);
	},

	GetDecision(s, path, v) {
		envelope(s, path, v, "GetDecision", ["proposalId"]);
		id(s, at(path, "proposalId"), "proposal id", v.proposalId);
	},

	GetDecisionReply(s, path, v) {
		if (isPlainObject(v) && v.state === UNKNOWN) {
			envelope(s, path, v, "GetDecisionReply", ["proposalId", "state"]);
			id(s, at(path, "proposalId"), "proposal id", v.proposalId);
			return;
		}
		envelope(s, path, v, "GetDecisionReply", ["proposalId", "state"], ["reason", "decision"]);
		id(s, at(path, "proposalId"), "proposal id", v.proposalId);
		oneOf(s, at(path, "state"), v.state, [...proposalMachine.states, UNKNOWN]);
		const final = proposalMachine.final.includes(v.state);
		if (final !== Object.hasOwn(v, "decision")) fail(s, at(path, "decision"), final ? "missing for a final state" : "only for a final state");
		if (Object.hasOwn(v, "reason")) {
			if (final) fail(s, at(path, "reason"), "only while not final (a final state's reason is in its decision)");
			text(s, at(path, "reason"), v.reason);
		}
		if (final) {
			gateChecks.Decision(s, at(path, "decision"), v.decision);
			if (v.decision.proposalId !== v.proposalId) fail(s, at(path, "decision"), "is for another proposal");
			if (v.decision.state !== v.state) fail(s, at(at(path, "decision"), "state"), "must equal the reply's state");
		}
	},

	Decision(s, path, v) {
		envelope(s, path, v, "Decision", ["proposalId", "state", "checks"], ["reason", "main"]);
		id(s, at(path, "proposalId"), "proposal id", v.proposalId);
		oneOf(s, at(path, "state"), v.state, proposalMachine.final);
		const landed = v.state === proposalMachine.successful;
		if (landed === Object.hasOwn(v, "reason")) fail(s, at(path, "reason"), landed ? "only when not landed" : "missing when not landed");
		if (!landed) text(s, at(path, "reason"), v.reason);
		if (landed !== Object.hasOwn(v, "main")) fail(s, at(path, "main"), landed ? "missing when landed" : "only when landed");
		if (landed) matches(s, at(path, "main"), v.main, "commit");
		if (!Array.isArray(v.checks)) fail(s, at(path, "checks"), "must be an array");
		const names = new Set();
		v.checks.forEach((entry, index) => {
			const where = at(at(path, "checks"), index);
			fields(s, where, entry, ["name", "result", "required"]);
			matches(s, at(where, "name"), entry.name, "checkName");
			if (names.has(entry.name)) fail(s, at(where, "name"), "repeats an earlier check");
			names.add(entry.name);
			oneOf(s, at(where, "result"), entry.result, CHECK_RESULTS);
			if (typeof entry.required !== "boolean") fail(s, at(where, "required"), "must be a boolean");
		});
		if (landed) {
			const required = v.checks.filter((entry) => entry.required);
			if (required.length === 0) fail(s, at(path, "checks"), "must list at least one required check when landed");
			if (required.some((entry) => entry.result !== "passed")) fail(s, at(path, "checks"), "must have every required check passed when landed");
		}
	},
};

const check = gateChecks;
/** Every message type, in the order of the page's table (replies after their requests). */
export const MESSAGE_TYPES = Object.freeze(Object.keys(check));

function validateAs(type, value) {
	try {
		check[type](type, "", value);
		return { ok: true, value };
	} catch (error) {
		if (error instanceof FormatError) return { ok: false, error };
		throw error;
	}
}

/** @returns {Result<Proposal>} */
export const validateProposal = (value) => validateAs("Proposal", value);
/** @returns {Result<GetDecision>} */
export const validateGetDecision = (value) => validateAs("GetDecision", value);
/** @returns {Result<GetDecisionReply>} */
export const validateGetDecisionReply = (value) => validateAs("GetDecisionReply", value);
/** @returns {Result<Decision>} */
export const validateDecision = (value) => validateAs("Decision", value);

/**
 * Validate any message, chosen by its `type`.
 * @returns {Result<Message>}
 */
export function validateMessage(value) {
	const type = isPlainObject(value) ? value.type : undefined;
	if (!MESSAGE_TYPES.includes(type)) return { ok: false, error: new FormatError("message", "type", `must be one of ${MESSAGE_TYPES.join(", ")}`) };
	return validateAs(type, value);
}

/**
 * The deterministic JSON text of a valid message. Throws FormatError when the message is not valid.
 * @param {Message} message
 * @returns {string}
 */
export function encode(message) {
	const result = validateMessage(message);
	if (!result.ok) throw result.error;
	return canonicalJson(message);
}

/**
 * Parse and validate one message from JSON text.
 * @param {string} text
 * @returns {Result<Message>}
 */
export function decode(text) {
	if (typeof text !== "string") return { ok: false, error: new FormatError("message", "", "must be JSON text") };
	let value;
	try {
		value = JSON.parse(text);
	} catch {
		return { ok: false, error: new FormatError("message", "", "is not JSON") };
	}
	return validateMessage(value);
}
