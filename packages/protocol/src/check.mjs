// The field checks every validator of this package is built from. Each takes the subject (the outer message or record
// type), the path of the field and its value, and throws a FormatError naming them.
import { FormatError } from "./errors.mjs";

export const at = (path, key) => (typeof key === "number" ? `${path}[${key}]` : path ? `${path}.${key}` : key);

export const fail = (subject, path, reason) => {
	throw new FormatError(subject, path, reason);
};

export function isPlainObject(value) {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
	const prototype = Object.getPrototypeOf(value);
	return prototype === Object.prototype || prototype === null;
}

/** A plain object with exactly the `required` fields and any of the `optional` ones. */
export function fields(s, path, value, required, optional = []) {
	if (!isPlainObject(value)) fail(s, path, "must be a plain object");
	for (const key of Object.keys(value)) if (!required.includes(key) && !optional.includes(key)) fail(s, at(path, key), "unknown field");
	for (const key of required) if (!Object.hasOwn(value, key)) fail(s, at(path, key), "missing");
	for (const key of optional) if (Object.hasOwn(value, key) && value[key] === undefined) fail(s, at(path, key), "must not be undefined");
}

export function count(s, path, value, from = 0) {
	if (!Number.isSafeInteger(value) || value < from) fail(s, path, `must be an integer from ${from}`);
}

export function text(s, path, value) {
	if (typeof value !== "string" || value.trim() === "") fail(s, path, "must be a non-empty string");
}

export function oneOf(s, path, value, allowed) {
	if (!allowed.includes(value)) fail(s, path, `must be one of ${allowed.join(", ")}`);
}

const FINGERPRINT = /^sha256:[0-9a-f]{64}$/;
const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const HANDLE = /^(?=.{1,64}$)[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const CHECK_NAME = /^(?=.{1,64}$)[a-z0-9]+(?:-[a-z0-9]+)*$/;

export const FORMATS = {
	fingerprint: [FINGERPRINT, "sha256: and 64 lowercase hex digits"],
	commit: [COMMIT, "a commit: 40 or 64 lowercase hex digits"],
	handle: [HANDLE, "an opaque handle of at most 64 characters: a lowercase letter, then lowercase letters and digits in hyphen-separated groups"],
	checkName: [CHECK_NAME, "a check name of at most 64 characters: lowercase letters and digits in hyphen-separated groups"],
};

/** @param {keyof typeof FORMATS} format */
export function matches(s, path, value, format) {
	const [regex, what] = FORMATS[format];
	if (typeof value !== "string" || !regex.test(value)) fail(s, path, `must be ${what}`);
}

/** The limits of a run: `turns`, `timeMs` and `spendMicroUsd` from 1, `grantViolations` from 0. */
export const LIMIT_FIELDS = Object.freeze(["turns", "timeMs", "spendMicroUsd", "grantViolations"]);

export function limits(s, path, value) {
	fields(s, path, value, LIMIT_FIELDS);
	for (const key of ["turns", "timeMs", "spendMicroUsd"]) count(s, at(path, key), value[key], 1);
	count(s, at(path, "grantViolations"), value.grantViolations, 0);
}
