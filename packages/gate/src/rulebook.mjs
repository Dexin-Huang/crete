// The rulebook: one JSON file at a fixed path in the governed repository. The gate reads it from the BASE commit of a
// proposal (which is `main` when the proposal is current), never from the candidate.
//
// {
//   "version": 3,                                   integer from 1; a Proposal names it
//   "checks": [                                     at least one, at least one required
//     { "name": "unit", "run": ["npm", "test"], "timeoutMs": 600000, "required": true,
//       "expect": { "output": "^# pass [1-9]" } }   optional: what a real run's output shows (below)
//   ],
//   "tests": {                                      optional: the test-weakening guard, check `tests-intact`
//     "paths": ["test/**", "**/*.test.mjs"],         globs of test files
//     "definitions": ["^case "],                   optional line regexes; defaults cover Rust and Node
//     "markers": [".skip(", ".only("],              optional; text an added line may not contain (see guards.mjs)
//     "allow": ["delete", "rename", "marker"]       optional; what the guard lets through (default: nothing)
//   },
//   "protected": ["docs/THREAT-MODEL.md"],          optional globs; changed only like the rulebook itself
//   "landingBudget": { "landings": 20, "windowMs": 3600000 },  optional
//   "runAllChecks": false                           optional; true: every check runs even after a required one failed
// }
//
// `run` is an argument vector, executed without a shell (use ["sh", "-c", "..."] for one). Unknown fields are refused.
//
// Exit status 0 alone does not prove a check measured anything (a test glob that matches nothing, a checkout the
// check cannot read). A check that exits 0 passes only when its output (its last MAX_FULL_OUTPUT_BYTES, stdout and
// stderr together) matches no "ran nothing" pattern and, when `expect.output` is given, matches that; otherwise it is
// recorded `not-run`. The patterns are JavaScript regular expressions with the `m` flag (`^`/`$` match at lines).
//   "expect": {
//     "output": "^# pass [1-9]",       optional: must match the output of a real run
//     "ranNothing": []                  optional: replaces DEFAULT_RAN_NOTHING; [] for a check that legitimately runs
//   }                                   nothing yet prints one of those lines

export const RULEBOOK_PATH = ".crete/rulebook.json";
/** The name of the built-in test-weakening check. */
export const TESTS_CHECK = "tests-intact";
/**
 * The built-in markers, extended by the rulebook's list (guards.mjs `findMarker`): whitespace may stand around punctuation, and a
 * marker that starts with a letter must start a word, so `xit(` is not `exit(`. In JavaScript and TypeScript files they
 * count only in code, not in strings, comments or regular expressions (js-scan.mjs).
 */
export const DEFAULT_MARKERS = Object.freeze([
	"#[ignore",
	"#[cfg(any())]",
	"{ skip",
	"{ todo",
	".skip(",
	".only(",
	".todo(",
	"skip:",
	"only:",
	"{skip}",
	"{skip,",
	",skip}",
	",skip,",
	"{only}",
	"{only,",
	",only}",
	",only,",
	"xit(",
	"xtest(",
	"xdescribe(",
	"xcontext(",
	"fit(",
	"ftest(",
	"fdescribe(",
	"fcontext(",
]);
/**
 * Output that says a test runner ran no test, for common runners (expect.ranNothing replaces the list): node:test's
 * summary (`# tests 0` in TAP, `ℹ tests 0` in its spec reporter), a TAP plan of no tests (`1..0`), a summary of zero
 * passed tests (pytest, vitest, Playwright: `0 passed`), pytest's `no tests ran` and jest's `No tests found`.
 * Cargo is the exception: it prints `test result: ok. 0 passed` for every target without tests (doc tests of a crate
 * that has none) even in a run that tested plenty, so that line is not a summary of the run and is not matched. A
 * cargo check proves its run with `expect.output` (e.g. `test result: ok\. [1-9]`) or in its own script.
 */
export const DEFAULT_RAN_NOTHING = Object.freeze(["^(?:#|ℹ) tests 0$", "^1\\.\\.0(?:\\s|$)", "(?<![\\w.,])(?<!test result: ok\\. )0 passed\\b", "[Nn]o tests ran", "[Nn]o tests found"]);
export const DEFAULT_DEFINITIONS = Object.freeze([
	String.raw`^\s*#\[\s*(?:test|tokio::test|rstest)\s*(?:\(|\])`,
	String.raw`^\s*(?:test|it|describe)\s*\(`,
]);
export const TEST_ALLOWANCES = Object.freeze(["delete", "rename", "marker"]);
/** The station kinds that check others; `structureChecks.kinds` picks which of them a landing runs (default: all). */
export const STATION_CHECK_KINDS = Object.freeze(["check", "harness", "verification"]);
export const MAX_TIMEOUT_MS = 24 * 60 * 60 * 1000;
const CHECK_NAME = /^(?=.{1,64}$)[a-z0-9]+(?:-[a-z0-9]+)*$/;

/**
 * @typedef {{ output?: string, ranNothing?: string[] }} ExpectSpec
 * @typedef {{ name: string, run: string[], timeoutMs: number, required: boolean, expect?: ExpectSpec }} CheckSpec
 * @typedef {{ paths: string[], markers: string[], definitions: string[], allow: string[] }} TestsSpec
 * @typedef {{ version: number, checks: CheckSpec[], tests?: TestsSpec, protected: string[],
 *   landingBudget?: { landings: number, windowMs: number }, runAllChecks: boolean, structureChecks?: { check: string, timeoutMs: number, kinds?: string[] } }} Rulebook
 */

class RulebookError extends Error {}

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const fail = (where, reason) => {
	throw new RulebookError(`${where}: ${reason}`);
};

function only(where, value, allowed) {
	if (!isObject(value)) fail(where, "must be an object");
	for (const key of Object.keys(value)) if (!allowed.includes(key)) fail(`${where}.${key}`, "unknown field");
}

function count(where, value, from, to = Number.MAX_SAFE_INTEGER) {
	if (!Number.isSafeInteger(value) || value < from || value > to) fail(where, `must be an integer from ${from} to ${to}`);
}

function strings(where, value, { nonEmpty = false } = {}) {
	if (!Array.isArray(value) || (nonEmpty && value.length === 0)) fail(where, nonEmpty ? "must be a non-empty array" : "must be an array");
	value.forEach((item, index) => {
		if (typeof item !== "string" || item === "") fail(`${where}[${index}]`, "must be a non-empty string");
	});
}

function globs(where, value) {
	strings(where, value);
	value.forEach((item, index) => {
		if (item.startsWith("/") || item.split("/").some((part) => part === "" || part === "." || part === "..")) fail(`${where}[${index}]`, "must be a repository-relative glob");
	});
}

function pattern(where, item) {
	try {
		new RegExp(item, "m");
	} catch (error) {
		fail(where, `is not a regular expression: ${error.message}`);
	}
}

/** A check's `expect`, validated. */
function expectation(where, value) {
	only(where, value, ["output", "ranNothing"]);
	if (value.output === undefined && value.ranNothing === undefined) fail(where, "must name output or ranNothing");
	const spec = {};
	if (value.output !== undefined) {
		if (typeof value.output !== "string" || value.output === "") fail(`${where}.output`, "must be a non-empty string");
		pattern(`${where}.output`, value.output);
		spec.output = value.output;
	}
	if (value.ranNothing !== undefined) {
		strings(`${where}.ranNothing`, value.ranNothing);
		value.ranNothing.forEach((item, index) => pattern(`${where}.ranNothing[${index}]`, item));
		spec.ranNothing = [...value.ranNothing];
	}
	return spec;
}

/**
 * Parse and validate rulebook text.
 * @param {string} text
 * @returns {{ ok: true, value: Rulebook } | { ok: false, error: string }}
 */
export function parseRulebook(text) {
	try {
		let raw;
		try {
			raw = JSON.parse(text);
		} catch {
			fail("rulebook", "is not JSON");
		}
		only("rulebook", raw, ["version", "checks", "tests", "protected", "landingBudget", "runAllChecks", "structureChecks"]);
		count("version", raw.version, 1);
		if (!Array.isArray(raw.checks) || (raw.checks.length === 0 && raw.structureChecks === undefined)) fail("checks", "must be a non-empty array");
		const names = new Set();
		const checks = raw.checks.map((check, index) => {
			const where = `checks[${index}]`;
			only(where, check, ["name", "run", "timeoutMs", "required", "expect"]);
			if (typeof check.name !== "string" || !CHECK_NAME.test(check.name)) fail(`${where}.name`, "must be lowercase letters and digits in hyphen-separated groups, at most 64");
			if (check.name === TESTS_CHECK) fail(`${where}.name`, `${TESTS_CHECK} is the built-in test guard`);
			if (names.has(check.name)) fail(`${where}.name`, "repeats an earlier check");
			names.add(check.name);
			strings(`${where}.run`, check.run, { nonEmpty: true });
			count(`${where}.timeoutMs`, check.timeoutMs, 1, MAX_TIMEOUT_MS);
			if (check.required !== undefined && typeof check.required !== "boolean") fail(`${where}.required`, "must be a boolean");
			const spec = { name: check.name, run: [...check.run], timeoutMs: check.timeoutMs, required: check.required !== false };
			if (check.expect !== undefined) spec.expect = expectation(`${where}.expect`, check.expect);
			return spec;
		});
		if (!checks.some((check) => check.required) && raw.structureChecks === undefined) fail("checks", "at least one check must be required");
		if (raw.runAllChecks !== undefined && typeof raw.runAllChecks !== "boolean") fail("runAllChecks", "must be a boolean");
		const rulebook = { version: raw.version, checks, protected: [], runAllChecks: raw.runAllChecks === true };
		if (raw.structureChecks !== undefined) {
			only("structureChecks", raw.structureChecks, ["check", "timeoutMs", "kinds"]);
			if (typeof raw.structureChecks.check !== "string" || !raw.structureChecks.check.trim()) fail("structureChecks.check", "must name the structure-check station");
			count("structureChecks.timeoutMs", raw.structureChecks.timeoutMs, 1, MAX_TIMEOUT_MS);
			if (raw.structureChecks.kinds !== undefined) {
				strings("structureChecks.kinds", raw.structureChecks.kinds, { nonEmpty: true });
				for (const kind of raw.structureChecks.kinds) if (!STATION_CHECK_KINDS.includes(kind)) fail("structureChecks.kinds", `must list only ${STATION_CHECK_KINDS.join(", ")}`);
			}
			rulebook.structureChecks = { ...raw.structureChecks };
		}
		if (raw.tests !== undefined) {
			only("tests", raw.tests, ["paths", "markers", "definitions", "allow"]);
			globs("tests.paths", raw.tests.paths);
			if (raw.tests.markers !== undefined) strings("tests.markers", raw.tests.markers);
			if (raw.tests.definitions !== undefined) {
				strings("tests.definitions", raw.tests.definitions);
				raw.tests.definitions.forEach((item, index) => pattern(`tests.definitions[${index}]`, item));
			}
			if (raw.tests.allow !== undefined) {
				strings("tests.allow", raw.tests.allow);
				for (const item of raw.tests.allow) if (!TEST_ALLOWANCES.includes(item)) fail("tests.allow", `must list only ${TEST_ALLOWANCES.join(", ")}`);
			}
			rulebook.tests = { paths: [...raw.tests.paths], definitions: [...(raw.tests.definitions ?? DEFAULT_DEFINITIONS)], markers: [...new Set([...DEFAULT_MARKERS, ...(raw.tests.markers ?? [])])], allow: [...(raw.tests.allow ?? [])] };
		}
		if (raw.protected !== undefined) {
			globs("protected", raw.protected);
			rulebook.protected = [...raw.protected];
		}
		if (raw.landingBudget !== undefined) {
			only("landingBudget", raw.landingBudget, ["landings", "windowMs"]);
			count("landingBudget.landings", raw.landingBudget.landings, 1);
			count("landingBudget.windowMs", raw.landingBudget.windowMs, 1);
			rulebook.landingBudget = { landings: raw.landingBudget.landings, windowMs: raw.landingBudget.windowMs };
		}
		return { ok: true, value: rulebook };
	} catch (error) {
		if (error instanceof RulebookError) return { ok: false, error: error.message };
		throw error;
	}
}

/** The names of the checks a decision needs, in order: the test guard first when declared. */
export function requiredChecks(rulebook) {
	return [...(rulebook.tests ? [TESTS_CHECK] : []), ...rulebook.checks.filter((check) => check.required).map((check) => check.name)];
}

/**
 * A glob as a regular expression over repository-relative paths: `**` any number of whole segments, `*` within a
 * segment, `?` one character within a segment; everything else literal.
 */
export function globToRegExp(glob) {
	let source = "";
	for (let i = 0; i < glob.length; i++) {
		const c = glob[i];
		if (c === "*" && glob[i + 1] === "*") {
			const slash = glob[i + 2] === "/";
			source += slash ? "(?:.*/)?" : ".*";
			i += slash ? 2 : 1;
		} else if (c === "*") source += "[^/]*";
		else if (c === "?") source += "[^/]";
		else source += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
	}
	return new RegExp(`^${source}$`);
}

/** Whether `path` matches any of `patterns`. */
export function matchesAny(path, patterns) {
	return patterns.some((pattern) => globToRegExp(pattern).test(path));
}
