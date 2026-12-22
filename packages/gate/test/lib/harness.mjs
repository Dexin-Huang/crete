// Test helpers: a governed repository under the system temp directory, commits built without touching any working
// tree, rulebooks, proposals, the gate in-process, and `gate` in a child process killed with SIGKILL at a named point.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { Gate, RULEBOOK_PATH } from "../../src/index.mjs";

const here = dirname(fileURLToPath(import.meta.url));
export const CLI = join(here, "..", "..", "src", "cli.mjs");
export const NODE = process.execPath;
const GIT_ENV = {
	GIT_CONFIG_GLOBAL: "/dev/null",
	GIT_CONFIG_NOSYSTEM: "1",
	GIT_AUTHOR_NAME: "Test",
	GIT_AUTHOR_EMAIL: "test@crete.local",
	GIT_COMMITTER_NAME: "Test",
	GIT_COMMITTER_EMAIL: "test@crete.local",
	GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
	GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
};

/** Run git in `dir`; returns trimmed stdout. */
export function git(dir, args, { env = {}, input } = {}) {
	const clean = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
	return execFileSync("git", args, { cwd: dir, env: { ...clean, ...GIT_ENV, ...env }, encoding: "utf8", input }).trim();
}

/** A check that exits 0. */
export const pass = (name = "unit", extra = {}) => ({ name, run: [NODE, "-e", "process.exit(0)"], timeoutMs: 20_000, ...extra });
/** A check that exits with `code`. */
export const failing = (name = "unit", code = 3) => ({ name, run: [NODE, "-e", `console.log('failing on purpose'); process.exit(${code})`], timeoutMs: 20_000 });
/** A check that passes only if `file` exists in the checkout. */
export const needsFile = (name, file) => ({ name, run: [NODE, "-e", `require("node:fs").accessSync(${JSON.stringify(file)})`], timeoutMs: 20_000 });

/** Rulebook text. */
export function rulebook({ version = 1, checks = [pass()], ...rest } = {}) {
	return `${JSON.stringify({ version, checks, ...rest }, null, 2)}\n`;
}

/**
 * Fresh state under the system temp directory, removed after the test: a governed repository (bare unless
 * `bare: false`) whose `main` is a base commit with the rulebook (none when `rules` is null), a README and one test
 * file; and a ledger directory.
 */
export function setup(t, name, { bare = true, rules = rulebook(), files = {} } = {}) {
	const root = mkdtempSync(join(tmpdir(), `crete-gate-${name}-`));
	const token = `gatetok${name.replace(/[^a-z0-9]/g, "")}${process.pid}${Math.floor(Math.random() * 1e9)}`;
	const state = { root, repo: join(root, bare ? "governed.git" : "governed"), dir: join(root, "ledger"), index: join(root, "test.index"), token };
	t.after(() => {
		killTokens(token);
		rmSync(root, { recursive: true, force: true });
	});
	git(root, ["init", "--quiet", ...(bare ? ["--bare"] : []), "--initial-branch=main", state.repo]);
	const ruleFile = rules === null ? {} : { [RULEBOOK_PATH]: rules };
	state.base = commit(state, null, { README: "governed\n", ...ruleFile, "test/a.test.mjs": "test('a', () => {});\n", ...files }, "base");
	git(state.repo, ["update-ref", "refs/heads/main", state.base]);
	return state;
}

/**
 * A commit over `parent` (or an empty tree) with `files` ({ path: text, null to delete, { symlink: target }, or
 * { executable: text } }),
 * built with a temporary index so no working tree, index or HEAD of the governed repository changes. Kept reachable
 * on refs/test/.
 */
export function commit(state, parent, files, message = "change") {
	const env = { GIT_INDEX_FILE: state.index };
	git(state.repo, parent === null ? ["read-tree", "--empty"] : ["read-tree", parent], { env });
	for (const [path, text] of Object.entries(files)) {
		if (text === null) {
			git(state.repo, ["update-index", "--index-info"], { env, input: `0 ${"0".repeat(40)}\t${path}\n` });
		} else {
			const mode = typeof text === "string" ? "100644" : text.symlink !== undefined ? "120000" : "100755";
			const blob = git(state.repo, ["hash-object", "-w", "--stdin"], { input: typeof text === "string" ? text : (text.symlink ?? text.executable) });
			git(state.repo, ["update-index", "--add", "--cacheinfo", `${mode},${blob},${path}`], { env });
		}
	}
	const tree = git(state.repo, ["write-tree"], { env });
	const sha = git(state.repo, ["commit-tree", tree, ...(parent === null ? [] : ["-p", parent]), "-m", message]);
	git(state.repo, ["update-ref", `refs/test/${sha}`, sha]);
	return sha;
}

export const readMain = (state) => git(state.repo, ["rev-parse", "refs/heads/main"]);

/** A Proposal. `n` names its ids. */
export function proposal(state, { n = 1, base = state.base, candidate, version = 1, jobId } = {}) {
	return { type: "Proposal", version: 1, proposalId: `proposal-${n}`, jobId: jobId ?? `job-${n}`, runId: `run-${n}`, try: 1, base, candidate, rulebookVersion: version };
}

/** The gate in this process, closed after the test. */
export async function open(t, state, options = {}) {
	const gate = await Gate.open({ dir: state.dir, repo: state.repo, ...options });
	t.after(() => {
		try {
			gate.close();
		} catch {
			// Closed by the test.
		}
	});
	return gate;
}

/** Submit and run one proposal; returns its reply. */
export async function land(gate, message) {
	gate.submit(message);
	await gate.run();
	return gate.reply(message.proposalId);
}

/**
 * Start `gate <command>` in a child process; `input` (an object) goes to stdin. With `killAt` the child reports that
 * point (`point` resolves) and freezes; with `pauseAt` ("name:ms") it reports it (`paused` resolves) and waits there.
 * `seam` adds further GATE_TEST_SEAM entries (`keep-orphans`, `slow-clone:<s>`).
 * `done` resolves with { code, signal, killed, lines, stderr }.
 */
export function startGate(state, command, input, { killAt = "", pauseAt = "", seam = [], env = {}, args = [], timeoutMs = 60_000 } = {}) {
	const entries = [...(killAt ? [`kill:${killAt}`] : []), ...(pauseAt ? [`pause:${pauseAt}`] : []), ...seam];
	const child = spawn(NODE, [CLI, command, "--dir", state.dir, ...(command === "decision" || command === "stop" || command === "resume" ? [] : ["--repo", state.repo]), ...args], {
		env: { ...process.env, GATE_TEST_SEAM: entries.join(","), ...env },
		stdio: ["pipe", "pipe", "pipe"],
	});
	let stdout = "";
	let stderr = "";
	let killed;
	let reported;
	let pausedAt;
	const point = new Promise((resolve) => (reported = resolve));
	const paused = new Promise((resolve) => (pausedAt = resolve));
	const done = new Promise((resolve, reject) => {
		const timer = setTimeout(() => {
			child.kill("SIGKILL");
			reject(new Error(`gate ${command} timed out; stderr: ${stderr}`));
		}, timeoutMs);
		child.stdout.setEncoding("utf8").on("data", (chunk) => (stdout += chunk));
		child.stderr.setEncoding("utf8").on("data", (chunk) => {
			stderr += chunk;
			const match = /\{"gateKill":"([^"]+)"\}/.exec(stderr);
			if (match && killed === undefined) {
				killed = match[1];
				reported(killed);
			}
			const pause = /\{"gatePause":"([^"]+)"\}/.exec(stderr);
			if (pause) pausedAt(pause[1]);
		});
		child.on("error", reject);
		child.on("close", (code, signal) => {
			clearTimeout(timer);
			resolve({ code, signal, killed, stderr, lines: stdout.split("\n").filter(Boolean).map((line) => JSON.parse(line)) });
		});
	});
	child.stdin.on("error", () => {});
	child.stdin.end(input === undefined ? "" : JSON.stringify(input));
	return { done, point, paused, kill: () => child.kill("SIGKILL"), child };
}

/** Run `gate <command>` to its end; with `killAt`, kill it there (and expect that). */
export async function runGate(state, command, input, options = {}) {
	const started = startGate(state, command, input, options);
	if (options.killAt) {
		started.point.then(() => started.kill());
		const result = await started.done;
		assert.equal(result.killed, options.killAt.replace(/@\d+$/, ""), `expected a kill at ${options.killAt}; code ${result.code}; stderr: ${result.stderr}`);
		assert.equal(result.signal, "SIGKILL");
		return result;
	}
	return started.done;
}

export function expectExit(result, code) {
	assert.equal(result.code, code, `expected exit ${code}, got ${result.code} ${result.signal ?? ""}; stderr: ${result.stderr}`);
}

/** The ledger's id, read from its file. */
export function ledgerId(state) {
	const db = new DatabaseSync(join(state.dir, "gate.sqlite"), { readOnly: true });
	try {
		return db.prepare("SELECT value FROM meta WHERE key = 'ledger_id'").get().value;
	} finally {
		db.close();
	}
}

/** The ledger file opened directly, bypassing the gate (for tests of the database's own refusals). */
export function rawLedger(t, state) {
	const db = new DatabaseSync(join(state.dir, "gate.sqlite"));
	t.after(() => db.isOpen && db.close());
	return db;
}

/**
 * Process ids whose command line matches the regular expression `text` (as `pgrep -f` matched). Read from `ps`, the
 * tool the gate itself needs, not `pgrep`, which on macOS depends on the sysmond service and answers "Cannot get
 * process list" when that service is down.
 */
export function processesWith(text) {
	const pattern = new RegExp(text);
	return execFileSync("ps", ["-A", "-ww", "-o", "pid=,command="], { encoding: "utf8", maxBuffer: 64 << 20 })
		.split("\n")
		.filter((line) => pattern.test(line.trim().replace(/^\d+\s+/, "")))
		.map((line) => Number(line.trim().split(/\s+/, 1)[0]))
		.filter((pid) => pid !== process.pid);
}

/** Kill every process whose command line contains `text`, and its group. */
export function killTokens(text) {
	for (const pid of processesWith(text)) {
		for (const target of [-pid, pid]) {
			try {
				process.kill(target, "SIGKILL");
			} catch {
				// Gone.
			}
		}
	}
}

/** Wait until `predicate()` is true (polling), or fail after `ms`. */
export async function until(predicate, ms = 10_000, what = "condition") {
	const deadline = Date.now() + ms;
	while (!(await predicate())) {
		if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
}

/** A check that starts a long-lived process marked with `token` in the background, then sleeps `ms` itself. */
export function daemonCheck(name, token, { sleepMs = 30_000, timeoutMs = 60_000 } = {}) {
	const daemon = `setInterval(() => {}, 1000)`;
	return { name, run: ["sh", "-c", `"${NODE}" -e '${daemon}' ${token} & "${NODE}" -e 'setTimeout(() => {}, ${sleepMs})' ${token}`], timeoutMs };
}
