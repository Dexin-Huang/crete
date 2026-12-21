// Identifiers: run id, try number, call id, job id, proposal id; and the checkpoint and seal ref names, built and parsed
// here only.
//
// docs/PROTOCOL.md leaves their format open. Chosen (README, open points): an id is its kind, a hyphen and a body of
// lowercase letters and digits in hyphen-separated groups, 64 characters at most, e.g. `run-7f3a2c`. The prefix keeps
// the kinds apart at runtime, keeps an id from ever being a bare number (a process id) or a path, and lowercase keeps
// refs apart on case-insensitive filesystems. A try number is an integer from 1.
import { FormatError } from "./errors.mjs";

/**
 * @typedef {string & { readonly __brand: "RunId" }} RunId
 * @typedef {string & { readonly __brand: "CallId" }} CallId
 * @typedef {string & { readonly __brand: "JobId" }} JobId
 * @typedef {string & { readonly __brand: "ProposalId" }} ProposalId
 * @typedef {number & { readonly __brand: "TryNumber" }} TryNumber
 * @typedef {{ runId: RunId, try: TryNumber, callId: CallId }} CheckpointKey
 * @typedef {{ runId: RunId, try: TryNumber }} SealKey
 * @template T
 * @typedef {{ ok: true, value: T } | { ok: false, error: FormatError }} Result
 */

export const ID_MAX_LENGTH = 64;
export const CHECKPOINT_REF_PREFIX = "refs/crete/checkpoints/";
export const SEAL_REF_PREFIX = "refs/crete/sealed/";

const BODY = "[a-z0-9]+(?:-[a-z0-9]+)*";
const patterns = {
	"run id": new RegExp(`^run-${BODY}$`),
	"call id": new RegExp(`^call-${BODY}$`),
	"job id": new RegExp(`^job-${BODY}$`),
	"proposal id": new RegExp(`^proposal-${BODY}$`),
};

/** The reason `value` is not an id of `kind`, or undefined when it is one. */
export function idProblem(kind, value) {
	if (typeof value !== "string") return "must be a string";
	if (value.length > ID_MAX_LENGTH) return `must be at most ${ID_MAX_LENGTH} characters`;
	if (!patterns[kind].test(value)) return `must match ${patterns[kind].source}`;
	return undefined;
}

/** The reason `value` is not a try number, or undefined when it is one. */
export function tryProblem(value) {
	return Number.isSafeInteger(value) && value >= 1 ? undefined : "must be an integer from 1";
}

function result(kind, problem, value) {
	return problem ? { ok: false, error: new FormatError(kind, "", problem) } : { ok: true, value };
}

/** @returns {Result<RunId>} */
export const validateRunId = (value) => result("run id", idProblem("run id", value), value);
/** @returns {Result<CallId>} */
export const validateCallId = (value) => result("call id", idProblem("call id", value), value);
/** @returns {Result<JobId>} */
export const validateJobId = (value) => result("job id", idProblem("job id", value), value);
/** @returns {Result<ProposalId>} */
export const validateProposalId = (value) => result("proposal id", idProblem("proposal id", value), value);
/** @returns {Result<TryNumber>} */
export const validateTry = (value) => result("try number", tryProblem(value), value);

/** The [field, reason] that makes `key` invalid, or undefined. `names`: the key's fields, `callId` last if present. */
function keyProblem(key, names) {
	if (key === null || typeof key !== "object") return ["", "must be an object"];
	const extra = Object.keys(key).find((name) => !names.includes(name));
	if (extra) return [extra, "unknown field"];
	const runId = idProblem("run id", key.runId);
	if (runId) return ["runId", runId];
	const tryNumber = tryProblem(key.try);
	if (tryNumber) return ["try", tryNumber];
	const callId = names.includes("callId") ? idProblem("call id", key.callId) : undefined;
	if (callId) return ["callId", callId];
	return undefined;
}

const CHECKPOINT_KEY = ["runId", "try", "callId"];
const SEAL_KEY = ["runId", "try"];

function buildRef(subject, prefix, names, key) {
	const problem = keyProblem(key, names);
	if (problem) throw new FormatError(subject, ...problem);
	return prefix + names.map((name) => key[name]).join("/");
}

function parseRef(subject, prefix, names, ref) {
	const fail = (reason) => ({ ok: false, error: new FormatError(subject, "", reason) });
	if (typeof ref !== "string" || !ref.startsWith(prefix)) return fail(`must start with ${prefix}`);
	const parts = ref.slice(prefix.length).split("/");
	if (parts.length !== names.length) return fail(`must be ${names.join("/")} after the prefix`);
	const key = Object.fromEntries(names.map((name, index) => [name, parts[index]]));
	if (!/^[1-9][0-9]*$/.test(key.try)) return fail("try must be a decimal integer from 1 without leading zeros");
	key.try = Number(key.try);
	const problem = keyProblem(key, names);
	if (problem) return fail(`${problem[0]} ${problem[1]}`);
	return { ok: true, value: key };
}

/**
 * The checkpoint ref of one tool call: `refs/crete/checkpoints/<run>/<try>/<call>`. Throws FormatError on an invalid key.
 * @param {CheckpointKey} key
 * @returns {string}
 */
export const checkpointRef = (key) => buildRef("checkpoint key", CHECKPOINT_REF_PREFIX, CHECKPOINT_KEY, key);

/**
 * The run, try and call named by a checkpoint ref.
 * @param {string} ref
 * @returns {Result<CheckpointKey>}
 */
export const parseCheckpointRef = (ref) => parseRef("checkpoint ref", CHECKPOINT_REF_PREFIX, CHECKPOINT_KEY, ref);

/**
 * The seal ref of one run: `refs/crete/sealed/<run>/<try>`. Throws FormatError on an invalid key.
 * @param {SealKey} key
 * @returns {string}
 */
export const sealRef = (key) => buildRef("seal key", SEAL_REF_PREFIX, SEAL_KEY, key);

/**
 * The run and try named by a seal ref.
 * @param {string} ref
 * @returns {Result<SealKey>}
 */
export const parseSealRef = (ref) => parseRef("seal ref", SEAL_REF_PREFIX, SEAL_KEY, ref);
