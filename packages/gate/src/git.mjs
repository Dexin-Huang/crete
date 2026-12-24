// The git the gate uses, and nothing more: reads of the governed repository, the one compare-and-swap of a ref, and
// building a revert commit without a working tree. No rebase, merge, checkout or reset ever touches the governed
// repository; it may be bare or not, and its working directory, index and HEAD are never written.
//
// Every command runs with the user's and the system's git configuration ignored, hooks off, and any GIT_* variable of
// the calling environment removed, so the result depends on the repository alone.
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";

/** The environment of every git the gate runs (also the marked clones of checks.mjs). */
export const ENV = Object.freeze(
	(() => {
		const env = {};
		for (const [key, value] of Object.entries(process.env)) if (!key.startsWith("GIT_")) env[key] = value;
		return { ...env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" };
	})(),
);
/** The options before every git command the gate runs. */
export const BASE_ARGS = Object.freeze(["-c", "core.hooksPath=/dev/null", "-c", "core.quotePath=false"]);

/** The identity of commits the gate builds (reverts). */
const IDENTITY = { GIT_AUTHOR_NAME: "crete-gate", GIT_AUTHOR_EMAIL: "gate@crete.invalid", GIT_COMMITTER_NAME: "crete-gate", GIT_COMMITTER_EMAIL: "gate@crete.invalid" };

export class GitError extends Error {
	constructor(args, status, stderr) {
		super(`git ${args.join(" ")} failed (${status}): ${String(stderr).trim()}`);
		this.name = "GitError";
		this.status = status;
	}
}

/**
 * Run git in `cwd`. Returns `{ status, stdout, stderr }`; with `check` (the default) a non-zero exit throws GitError.
 * @param {string} cwd
 * @param {string[]} args
 * @param {{ input?: string, env?: Record<string, string>, check?: boolean }} [options]
 */
export function run(cwd, args, { input, env, check = true } = {}) {
	const full = [...BASE_ARGS, ...args];
	const result = spawnSync("git", full, { cwd, env: { ...ENV, ...env }, input, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
	if (result.error) throw result.error;
	if (check && result.status !== 0) throw new GitError(args, result.status, result.stderr);
	return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

const out = (cwd, args, options) => run(cwd, args, options).stdout.trim();

/** Whether `repo` is the top of a git repository: a bare repository's own directory, or a work tree's root. */
export function isRepository(repo) {
	const probe = run(repo, ["rev-parse", "--is-bare-repository", "--absolute-git-dir"], { check: false });
	if (probe.status !== 0) return false;
	const [bare, gitDir] = probe.stdout.trim().split("\n");
	const real = realpathSync(repo);
	if (bare === "true") return realpathSync(gitDir) === real;
	const top = run(repo, ["rev-parse", "--show-toplevel"], { check: false });
	return top.status === 0 && realpathSync(top.stdout.trim()) === real;
}

/** Whether `repo` has a work tree with `main` checked out (a landing moves `main` under that work tree). */
export function mainCheckedOut(repo) {
	if (run(repo, ["rev-parse", "--is-bare-repository"]).stdout.trim() === "true") return false;
	const head = run(repo, ["symbolic-ref", "--quiet", "HEAD"], { check: false });
	return head.status === 0 && head.stdout.trim() === "refs/heads/main";
}

/** The commit `refs/heads/main` points at, or null. */
export function readMain(repo) {
	const result = run(repo, ["rev-parse", "--verify", "--quiet", "refs/heads/main^{commit}"], { check: false });
	return result.status === 0 ? result.stdout.trim() : null;
}

/** Whether `sha` names a commit object in `repo`. */
export function isCommit(repo, sha) {
	return run(repo, ["cat-file", "-e", `${sha}^{commit}`], { check: false }).status === 0;
}

/** Whether `ancestor` is `descendant` or one of its ancestors. */
export function isAncestor(repo, ancestor, descendant) {
	const { status, stderr } = run(repo, ["merge-base", "--is-ancestor", ancestor, descendant], { check: false });
	if (status === 0) return true;
	if (status === 1) return false;
	throw new GitError(["merge-base", "--is-ancestor", ancestor, descendant], status, stderr);
}

/** The blob id of `path` in `commit`, or null when the commit has no such file. */
export function blobId(repo, commit, path) {
	const result = run(repo, ["rev-parse", "--verify", "--quiet", `${commit}:${path}`], { check: false });
	return result.status === 0 ? result.stdout.trim() : null;
}

/** The text of `path` in `commit`, or null when the commit has no such file. */
export function readFile(repo, commit, path) {
	const result = run(repo, ["cat-file", "blob", `${commit}:${path}`], { check: false });
	return result.status === 0 ? result.stdout : null;
}

/** The paths of a commit's files. */
export const filesAt = (repo, commit) => run(repo, ["ls-tree", "-r", "--name-only", "-z", commit]).stdout.split("\0").filter(Boolean);

/** The tree of a commit. */
export const treeOf = (repo, commit) => out(repo, ["rev-parse", `${commit}^{tree}`]);

/**
 * How many files a checkout of `commit` holds: the entries of its whole tree except directories and submodules (a
 * submodule is an empty directory in a checkout). Regular files and symbolic links count.
 */
export function fileCount(repo, commit) {
	const entries = run(repo, ["ls-tree", "-r", "-z", commit]).stdout.split("\0").filter(Boolean);
	return entries.filter((entry) => !entry.startsWith("160000 ")).length;
}

/**
 * The paths a candidate changes against its base, with renames detected:
 * `[{ status: "A" | "M" | "D" | "R" | "T" | "C", path, from? }]` (`from` for renames and copies).
 */
export function changes(repo, base, candidate) {
	const fields = run(repo, ["diff", "--name-status", "-z", "-M", "--no-ext-diff", base, candidate]).stdout.split("\0");
	const list = [];
	for (let i = 0; i < fields.length - 1; ) {
		const status = fields[i++];
		const letter = status[0];
		if (letter === "R" || letter === "C") {
			const from = fields[i++];
			list.push({ status: letter, from, path: fields[i++] });
		} else {
			list.push({ status: letter, path: fields[i++] });
		}
	}
	return list;
}

/**
 * The lines a candidate adds, per path, for the given paths: `Map<path, { number, text }[]>`, `number` being the line's
 * number (from 1) in the candidate's file. File headers are read only between hunks: inside a hunk, the line counts of
 * its `@@` header say which lines are content, so an added line that itself starts with `++ ` is content, not a header.
 */
export function addedLines(repo, base, candidate, paths) {
	const added = new Map();
	if (paths.length === 0) return added;
	const patch = run(repo, ["diff", "-U0", "--no-color", "--no-ext-diff", "--no-renames", "--src-prefix=a/", "--dst-prefix=b/", base, candidate, "--", ...paths]).stdout;
	let current;
	let oldLeft = 0;
	let newLeft = 0;
	let number = 0;
	for (const line of patch.split("\n")) {
		if (oldLeft > 0 || newLeft > 0) {
			if (line.startsWith("+")) {
				newLeft--;
				if (current !== undefined) added.get(current).push({ number, text: line.slice(1) });
				number++;
			} else if (line.startsWith("-")) {
				oldLeft--;
			} else if (line.startsWith(" ")) {
				oldLeft--;
				newLeft--;
				number++;
			}
			// "\ No newline at end of file" is neither.
			continue;
		}
		const hunk = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
		if (hunk) {
			oldLeft = hunk[1] === undefined ? 1 : Number(hunk[1]);
			number = Number(hunk[2]);
			newLeft = hunk[3] === undefined ? 1 : Number(hunk[3]);
		} else if (line.startsWith("+++ ")) {
			current = line === "+++ /dev/null" ? undefined : line.slice(6);
			if (current !== undefined && !added.has(current)) added.set(current, []);
		}
	}
	return added;
}

/**
 * Compare-and-swap of a ref: move `ref` to `next` only if it is at `expected` now. Returns whether it moved and, if
 * not, git's message.
 * @param {string} repo
 * @param {string} ref
 * @param {string} next
 * @param {string} expected
 * @returns {{ ok: boolean, error: string }}
 */
export function compareAndSwap(repo, ref, next, expected) {
	const result = run(repo, ["update-ref", ref, next, expected], { check: false });
	return { ok: result.status === 0, error: result.stderr.trim() };
}

/** Point a private ref at a commit (unconditionally); used only for refs/crete/reverts/. */
export function setPrivateRef(repo, ref, commit) {
	if (!ref.startsWith("refs/crete/")) throw new Error(`not a private ref: ${ref}`);
	run(repo, ["update-ref", ref, commit]);
}

/** A new commit with `tree` and the one parent `parent`. */
export function commitTree(repo, tree, parent, message) {
	return out(repo, ["commit-tree", tree, "-p", parent, "-F", "-"], { input: message, env: IDENTITY });
}

/**
 * The tree of applying the change from `from` to `to` onto `onto` (a three-way merge with `from` as the base), built in
 * the object store only. Returns the tree, or null when it conflicts.
 */
export function applyChange(repo, from, to, onto) {
	const result = run(repo, ["merge-tree", "--write-tree", "--no-messages", `--merge-base=${from}`, onto, to], { check: false });
	if (result.status === 0) return result.stdout.trim().split("\n")[0];
	if (result.status === 1) return null;
	throw new GitError(["merge-tree"], result.status, result.stderr);
}
