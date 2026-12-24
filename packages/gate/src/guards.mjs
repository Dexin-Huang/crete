// The decision and the guards. `decide` is the only way a proposal can pass: its inputs are the rulebook on the base
// and the check results, nothing else (no agent's verdict, no proposer's claim).
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gapsOf, isTable, newGaps, promisesIn, readTable, scan, validateTable } from "@crete/structure";
import * as git from "./git.mjs";
import { codeOnly, isScript } from "./js-scan.mjs";
import { DEFAULT_DEFINITIONS, matchesAny, RULEBOOK_PATH, TESTS_CHECK } from "./rulebook.mjs";

export function checkLabel(checks, name) {
	const label = checks.find(check => check.name === name)?.station ?? name;
	return checks.filter(check => (check.station ?? check.name) === label).length > 1 ? `${label} (${name})` : label;
}

/**
 * @typedef {import("./rulebook.mjs").Rulebook} Rulebook
 * @typedef {{ name: string, result: "passed" | "failed" | "not-run", detail?: string }} ResultInput
 * @typedef {{ name: string, result: "passed" | "failed" | "not-run", required: boolean }} DecisionCheck
 */

/**
 * Pass or reject from the rulebook on the base and the check results. A check with no result counts as `not-run`.
 * Returns every check of the rulebook (the test guard first when declared) as the Decision lists them: required ones
 * decide, optional ones are listed as they were.
 * @param {Rulebook} rulebook
 * @param {ResultInput[]} results
 * @returns {{ state: "passed" | "rejected", checks: DecisionCheck[], reason?: string }}
 */
export function decide(rulebook, results) {
	if (rulebook.structureChecks) throw new Error("derive structure checks before deciding");
	const byName = new Map(results.map((entry) => [entry.name, entry]));
	const declared = [...(rulebook.tests ? [{ name: TESTS_CHECK, required: true }] : []), ...rulebook.checks.map((check) => ({ name: check.name, required: check.required }))];
	const checks = declared.map(({ name, required }) => ({ name, result: byName.get(name)?.result ?? "not-run", required }));
	const bad = checks.filter((check) => check.required && check.result !== "passed");
	if (bad.length === 0) return { state: "passed", checks };
	const why = bad.map((check) => `${checkLabel(rulebook.checks, check.name)} ${byName.get(check.name)?.detail ?? check.result}`).join("; ");
	return { state: "rejected", checks, reason: `required checks did not pass: ${why}` };
}

/** The changed paths a proposal may change only through `submitRuleChange`: the rulebook, the table in every file that states it, and the rulebook's `protected` globs. */
export function protectedChanges(changes, rulebook) {
	const hit = (path) => path === RULEBOOK_PATH || isTable(path) || matchesAny(path, rulebook.protected);
	const found = new Set();
	for (const change of changes) {
		if (hit(change.path)) found.add(change.path);
		if (change.from !== undefined && hit(change.from)) found.add(change.from);
	}
	return [...found].sort();
}

/**
 * What a candidate does to the promises (rules stated as the titles of the tests that prove them) in the files it
 * changes: `dropped`, those no changed file states any more, a reworded one among them, a moved one not; and `retested`,
 * those whose test now reads otherwise. A gate-built revert (`revertOf`, as for testGuard) drops nothing by undoing a promise the reverted
 * proposal made.
 */
export function promiseChanges(repo, base, candidate, changed, { revertOf } = {}) {
	const paths = [...new Set(changed.flatMap((change) => [change.path, ...(change.from === undefined ? [] : [change.from])]))];
	const at = (revision) => paths.flatMap((path) => promisesIn(path, git.readFile(repo, revision, path) ?? "").map((found) => ({ path, ...found })));
	const after = at(candidate);
	const undone = revertOf === undefined ? undefined : new Set(at(revertOf).map(({ promise }) => promise));
	const dropped = [];
	const retested = [];
	for (const was of at(base)) {
		const same = after.filter(({ promise }) => promise === was.promise);
		const kept = same.find(({ test }) => test === was.test) ?? same[0];
		if (kept === undefined) {
			if (undone === undefined || undone.has(was.promise)) dropped.push(was);
			continue;
		}
		after.splice(after.indexOf(kept), 1);
		if (kept.test !== was.test) retested.push(kept);
	}
	return { dropped, retested };
}

/**
 * The gaps a candidate adds: what does not fit the map (structure's gaps.mjs), of every kind it has more of than its base. Both commits are read, never run, each from its own checkout.
 */
export function gapChanges(repo, base, candidate) {
	const dir = mkdtempSync(join(tmpdir(), "crete-gaps-"));
	try {
		git.run(repo, ["clone", "-q", "--shared", "--no-checkout", repo, dir]);
		const at = (commit) => {
			git.run(dir, ["checkout", "-q", "--force", "--detach", commit]);
			if (git.readFile(repo, commit, "structure.json") === null) return undefined;
			const table = readTable(dir);
			// An invalid table is the structure check's to refuse.
			if (validateTable(table).length > 0) return undefined;
			return gapsOf(table, scan(dir, table));
		};
		const before = at(base);
		const after = at(candidate);
		return before === undefined || after === undefined ? [] : newGaps(before, after);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

const IDENT = /[A-Za-z0-9_$]/;

/**
 * A marker as a pattern over a line of code: whitespace in the marker is ignored; whitespace may stand between any two
 * characters of which one is punctuation (`{ skip }`, `skip :`, `it.skip (`); and a marker that starts with an
 * identifier character must start a word (`xit(` is not found in `exit(`).
 */
export function markerPattern(marker) {
	const chars = [...marker.replace(/\s+/g, "")];
	let source = IDENT.test(chars[0] ?? "") ? "(?<![A-Za-z0-9_$])" : "";
	chars.forEach((char, index) => {
		if (index > 0 && (!IDENT.test(char) || !IDENT.test(chars[index - 1]))) source += "\\s*";
		source += char.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	});
	if (IDENT.test(chars.at(-1) ?? "")) source += "(?![A-Za-z0-9_$])";
	return new RegExp(source);
}

/** The first of `markers` found in `line`, or undefined. */
export function findMarker(line, markers) {
	return markers.find((marker) => markerPattern(marker).test(line));
}

/**
 * The test-weakening guard: a candidate may not delete, rename, or change the type of (to a symlink, say) a file under
 * `tests.paths`, nor add a weakening marker to a test path or any Rust or JS/TS source file, except what `tests.allow` lets through.
 *
 * In a JavaScript or TypeScript file (`.js`, `.mjs`, `.cjs`, `.jsx`, `.ts`, `.mts`, `.cts`, `.tsx`) a marker counts only
 * in code: the text of strings, template literals, regular expressions and comments is data (js-scan.mjs, with its known
 * limits); code inside a template literal's `${...}` is code. Other files, and a script file the scanner cannot read to
 * its end, are matched as plain text, line by line.
 *
 * `revertOf` is the base of the landed proposal a gate-built revert undoes: deleting a test file that proposal added,
 * or restoring a test file to its content before that proposal, is permitted by the path guard. The definition-count guard still requires delete permission for any reduction.
 *
 * @param {string} repo
 * @param {string} base
 * @param {string} candidate
 * @param {import("./rulebook.mjs").TestsSpec} tests
 * @param {{ revertOf?: string }} [options]
 * @returns {{ result: "passed" | "failed", output: string }}
 */
export function testGuard(repo, base, candidate, tests, { revertOf } = {}) {
	const isTest = (path) => matchesAny(path, tests.paths);
	const before = (path) => (revertOf === undefined ? undefined : git.blobId(repo, revertOf, path));
	const restored = (path) => revertOf !== undefined && git.blobId(repo, candidate, path) === before(path);
	const findings = [];
	const changed = git.changes(repo, base, candidate);
	for (const change of changed) {
		if (change.status === "D" && isTest(change.path) && !tests.allow.includes("delete")) {
			if (revertOf === undefined || before(change.path) !== null) findings.push(`deletes test file ${change.path}`);
		}
		if (change.status === "R" && isTest(change.from) && !tests.allow.includes("rename")) {
			if (revertOf === undefined || before(change.from) !== null) findings.push(`renames test file ${change.from} to ${change.path}`);
		}
		if (change.status === "T" && isTest(change.path) && !restored(change.path)) findings.push(`changes the type of test file ${change.path}`);
	}
	const patterns = (tests.definitions ?? DEFAULT_DEFINITIONS).map(source => new RegExp(source));
	const defines = line => patterns.some(pattern => pattern.test(line));
	const paths = [...new Set(changed.flatMap(change => [change.path, ...(change.from ? [change.from] : [])]))];
	const count = (revision, path) => (git.readFile(repo, revision, path) ?? "").split("\n").filter(defines).length;
	const beforeCount = paths.reduce((total, path) => total + count(base, path), 0);
	const afterCount = paths.reduce((total, path) => total + count(candidate, path), 0);
	const definitionsSummary = `test definitions in changed files: ${afterCount} (was ${beforeCount})`;
	if (!tests.allow.includes("delete") && afterCount < beforeCount) {
		findings.push(`test definitions decreased by ${beforeCount - afterCount} (${beforeCount} before, ${afterCount} after across changed files)`);
		for (const [path, lines] of git.addedLines(repo, candidate, base, paths)) {
			for (const { number, text } of lines.filter(line => defines(line.text))) findings.push(`${path}:${number}: ${text.trim()}`);
		}
	}

	if (!tests.allow.includes("marker") && tests.markers.length > 0) {
		const paths = changed.filter((change) => change.status !== "D" && (isTest(change.path) || isScript(change.path) || change.path.endsWith(".rs"))).map((change) => change.path);
		for (const [path, lines] of git.addedLines(repo, base, candidate, paths)) {
			if (restored(path)) continue;
			const code = isScript(path) ? codeLines(git.readFile(repo, candidate, path)) : undefined;
			for (const { number, text } of lines) {
				const marker = findMarker(code?.[number - 1] ?? text, tests.markers);
				if (marker !== undefined) findings.push(`adds ${JSON.stringify(marker)} to ${path}: ${text.trim().slice(0, 200)}`);
			}
		}
	}
	if (findings.length === 0) return { result: "passed", output: `${definitionsSummary}\nno forbidden test file deletion, rename, type change, or skip/only marker` };
	return { result: "failed", output: findings.join("\n") + '\nRestore the test. If the deletion, rename, or marker is intended, ask the owner to allow it in tests.allow (delete, rename, or marker) through a rule change, then retry.' };
}

/** The lines of a script with everything but code blanked out, or undefined when the scanner cannot read it to its end. */
function codeLines(text) {
	if (text === null) return undefined;
	const { code, complete } = codeOnly(text);
	return complete ? code.split("\n") : undefined;
}
