// The rulebook format and its globs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_DEFINITIONS, DEFAULT_MARKERS, DEFAULT_RAN_NOTHING, globToRegExp, parseRulebook, requiredChecks } from "../src/index.mjs";

const ok = (value) => {
	const result = parseRulebook(JSON.stringify(value));
	assert.ok(result.ok, result.error);
	return result.value;
};
const bad = (value, pattern) => {
	const result = parseRulebook(typeof value === "string" ? value : JSON.stringify(value));
	assert.equal(result.ok, false);
	assert.match(result.error, pattern);
};
const check = { name: "unit", run: ["npm", "test"], timeoutMs: 1000 };

test("a minimal rulebook, and the defaults", () => {
	const rulebook = ok({ version: 1, checks: [check] });
	assert.deepEqual(rulebook, { version: 1, checks: [{ ...check, required: true }], protected: [], runAllChecks: false });
	assert.equal(ok({ version: 1, checks: [check], runAllChecks: true }).runAllChecks, true);
	assert.deepEqual(requiredChecks(rulebook), ["unit"]);
	const withTests = ok({ version: 2, checks: [check, { ...check, name: "lint", required: false }], tests: { paths: ["test/**"] }, landingBudget: { landings: 3, windowMs: 1000 } });
	assert.deepEqual(withTests.tests, { paths: ["test/**"], definitions: [...DEFAULT_DEFINITIONS], markers: [...DEFAULT_MARKERS], allow: [] });
	assert.deepEqual(requiredChecks(withTests), ["tests-intact", "unit"]);
});

test("invalid rulebooks are refused with the field named", () => {
	bad("{", /not JSON/);
	bad({ version: 0, checks: [check] }, /^version/);
	bad({ version: 1, checks: [] }, /^checks/);
	bad({ version: 1, checks: [{ ...check, required: false }] }, /at least one check must be required/);
	bad({ version: 1, checks: [check, check] }, /repeats/);
	bad({ version: 1, checks: [{ ...check, name: "Unit" }] }, /name/);
	bad({ version: 1, checks: [{ ...check, name: "tests-intact" }] }, /built-in/);
	bad({ version: 1, checks: [{ ...check, run: "npm test" }] }, /run/);
	bad({ version: 1, checks: [{ ...check, timeoutMs: 0 }] }, /timeoutMs/);
	bad({ version: 1, checks: [{ ...check, image: "x" }] }, /unknown field/);
	bad({ version: 1, checks: [check], tests: { paths: ["/abs/**"] } }, /repository-relative/);
	bad({ version: 1, checks: [check], tests: { paths: ["t"], allow: ["everything"] } }, /tests.allow/);
	bad({ version: 1, checks: [check], verdict: "approve" }, /unknown field/);
	bad({ version: 1, checks: [check], runAllChecks: "yes" }, /^runAllChecks/);
});

test("a check's expect: output and ranNothing are regular expressions; [] opts out of the built-in list", () => {
	const expect = { output: "^# pass [1-9]", ranNothing: [] };
	assert.deepEqual(ok({ version: 1, checks: [{ ...check, expect }] }).checks[0], { ...check, required: true, expect });
	assert.deepEqual(ok({ version: 1, checks: [{ ...check, expect: { output: "ok" } }] }).checks[0].expect, { output: "ok" });
	assert.equal(ok({ version: 1, checks: [check] }).checks[0].expect, undefined, "absent: the built-in list applies");
	bad({ version: 1, checks: [{ ...check, expect: {} }] }, /^checks\[0\]\.expect: must name output or ranNothing/);
	bad({ version: 1, checks: [{ ...check, expect: { output: "(" } }] }, /^checks\[0\]\.expect\.output: is not a regular expression/);
	bad({ version: 1, checks: [{ ...check, expect: { output: "" } }] }, /^checks\[0\]\.expect\.output: must be a non-empty string/);
	bad({ version: 1, checks: [{ ...check, expect: { ranNothing: ["ok", "["] } }] }, /^checks\[0\]\.expect\.ranNothing\[1\]: is not a regular expression/);
	bad({ version: 1, checks: [{ ...check, expect: { ranNothing: "none" } }] }, /^checks\[0\]\.expect\.ranNothing: must be an array/);
	bad({ version: 1, checks: [{ ...check, expect: { minTests: 1 } }] }, /^checks\[0\]\.expect\.minTests: unknown field/);
	// The built-in list: what common runners print when they ran no test, and not what they print when they ran some.
	const ranNothing = (text) => DEFAULT_RAN_NOTHING.some((source) => new RegExp(source, "m").test(text));
	for (const text of ["TAP version 13\n1..0\n# tests 0\n# pass 0\n", "ℹ tests 0\nℹ pass 0\n", "=== 0 passed in 0.01s ===", "no tests ran in 0.01s", "No tests found, exiting with code 0"]) assert.ok(ranNothing(text), text);
	for (const text of ["TAP version 13\n1..10\n# tests 10\n# pass 10\n", "ℹ tests 12\n", "=== 10 passed, 0 failed in 1.2s ===", "1..1\nok 1 - x\n", "# tests 0.5", "test result: ok. 4 passed; 0 failed; 0 ignored\n   Doc-tests runtime\n\nrunning 0 tests\n\ntest result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s\n"]) assert.ok(!ranNothing(text), text);
});

test("globs: ** spans segments, * and ? stay within one", () => {
	const cases = [
		["test/**", "test/a.mjs", true],
		["test/**", "test/deep/a.mjs", true],
		["test/**", "src/test/a.mjs", false],
		["**/*.test.mjs", "a.test.mjs", true],
		["**/*.test.mjs", "src/x/a.test.mjs", true],
		["*.mjs", "src/a.mjs", false],
		["src/?.mjs", "src/a.mjs", true],
		["src/?.mjs", "src/ab.mjs", false],
		["docs/a.b", "docs/aXb", false],
	];
	for (const [glob, path, expected] of cases) assert.equal(globToRegExp(glob).test(path), expected, `${glob} ${path}`);
});

test('test definition patterns are validated regular expressions', () => {
	const rules = definitions => ({ version: 1, checks: [check], tests: { paths: [], definitions } });
	assert.deepEqual(ok(rules(['^case '])).tests.definitions, ['^case ']);
	bad(rules(['[']), /tests.definitions\[0\].*regular expression/);
	bad(rules('case'), /tests.definitions.*array/);
	bad(rules(['']), /tests.definitions\[0\].*non-empty string/);
});
