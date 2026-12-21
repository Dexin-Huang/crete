// Running one check on the exact candidate, and removing everything a check attempt may have left.
//
// Every check attempt has a key fixed and recorded in the ledger before anything starts: `<ledger>-<proposal>-<n>`.
// Everything the attempt creates is found again by that key alone:
// - its directory `<ledger dir>/work/<key>/` (the clean checkout, and HOME and TMPDIR of host checks);
// - its host processes: each check runs under a small `/bin/sh` wrapper, the leader of a new process group, whose
//   argument list carries `crete-gate-check:<key>`. Beside the check, a watcher (a subshell of the wrapper, so it
//   carries the marker too) reads the wrapper's stdin, a pipe from the gate, and kills the whole group when it
//   closes: a gate killed with SIGKILL takes its checks with it. Recovery also finds any wrapper or watcher by its
//   marker (`ps`) and kills its group;
// - its containers: labelled `crete-gate.key=<key>` when created (no container exists unlabelled).
// The git commands that make an attempt's checkouts run under the same wrapper and marker.
import { spawn, spawnSync } from "node:child_process";
import { accessSync, chmodSync, constants, existsSync, lstatSync, mkdirSync, openSync, closeSync, readdirSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { BASE_ARGS as gitArgs, ENV as gitEnv } from "./git.mjs";
import { linkInstalled } from "./installed.mjs";
import { DEFAULT_RAN_NOTHING } from "./rulebook.mjs";
import { writeTreeTar } from "./tar.mjs";
import { keepOrphans, point, slowCloneSeconds } from "./test-seam.mjs";

export const MARKER_PREFIX = "crete-gate-check:";
export const LABEL_KEY = "crete-gate.key";
export const LABEL_LEDGER = "crete-gate.ledger";
/** Output kept per check in the ledger: the last 16 KiB of stdout and stderr together. */
export const MAX_OUTPUT_BYTES = 16 * 1024;
/** Output kept per check that did not pass, as a file beside the ledger: the last 1 MiB of stdout and stderr together. */
export const MAX_FULL_OUTPUT_BYTES = 1024 * 1024;
const STOP_WAIT_MS = 10_000;

// One line, so `ps` shows the marker on the wrapper's own line. $0 is the marker, "$@" the check. fd 4 keeps the pipe
// from the gate for the watcher only; the check gets /dev/null and never sees fd 3 (the status pipe) or fd 4. The
// wrapper reports the check's exit status on fd 3 and stays (waiting on the watcher) until the gate kills the group.
const WRAPPER =
	"exec 4<&0 </dev/null; " +
	'{ read -r _ <&4 || :; if [ -n "$CRETE_GATE_WRAPPER_WAIT" ]; then while :; do sleep 60; done; fi; kill -KILL 0; } 3>&- & ' +
	'"$@" 3>&- 4<&- & c=$!; ' +
	'wait "$c"; s=$?; ' +
	`printf '%s\\n' "$s" >&3; exec 3>&- 4<&-; wait`;

/** The key of one check attempt. */
export const attemptKey = (ledgerId, proposalId, attempt) => `${ledgerId}-${proposalId}-${attempt}`;
/** The directory of one check attempt. */
export const attemptDir = (dir, key) => join(dir, "work", key);

/**
 * @typedef {"passed" | "failed" | "timeout" | "not-run" | "error"} Outcome
 * @typedef {{ outcome: Outcome, exitCode: number | null, durationMs: number, output: string, truncated: boolean, detail: string,
 *   full?: { kept: Buffer, bytes: number } }} RunOutcome
 *   `full`: for a check that ran, the last MAX_FULL_OUTPUT_BYTES of its output and how many bytes it wrote in all
 */

/** A buffer of the last `max` bytes written to it. */
function tail(max) {
	let chunks = [];
	let size = 0;
	let dropped = 0;
	return {
		push(chunk) {
			chunks.push(chunk);
			size += chunk.length;
			if (size > 2 * max) {
				const all = Buffer.concat(chunks);
				dropped += all.length - max;
				chunks = [all.subarray(all.length - max)];
				size = max;
			}
		},
		/** The last `max` bytes, and the count of every byte written. */
		bytes() {
			const all = Buffer.concat(chunks);
			const kept = all.length > max ? all.subarray(all.length - max) : all;
			return { kept, bytes: dropped + all.length };
		},
	};
}

/** The protocol result of an outcome. */
export function protocolResult(outcome) {
	if (outcome === "passed") return "passed";
	if (outcome === "failed" || outcome === "timeout") return "failed";
	return "not-run";
}

/**
 * A check that exited 0 passes only when its output shows a real run: it matches none of the "ran nothing" patterns
 * (the check's `expect.ranNothing`, else DEFAULT_RAN_NOTHING) and, when given, matches `expect.output`. Otherwise it is
 * `not-run`, with `unproven` set so its output is kept. Matched against the last MAX_FULL_OUTPUT_BYTES of the output.
 * @param {{ expect?: { output?: string, ranNothing?: string[] } }} spec
 * @param {RunOutcome} ran
 * @returns {RunOutcome & { unproven?: true }}
 */
export function judgeOutput(spec, ran) {
	if (ran.outcome !== "passed") return ran;
	const text = ran.full?.kept.toString("utf8") ?? ran.output;
	for (const source of spec.expect?.ranNothing ?? DEFAULT_RAN_NOTHING) {
		const match = new RegExp(source, "m").exec(text);
		if (match) {
			const own = spec.expect?.ranNothing !== undefined ? "expect.ranNothing" : "the built-in list; the check's expect.ranNothing replaces it";
			return { ...ran, outcome: "not-run", unproven: true, detail: `exit 0, but it ran nothing: its output has "${match[0].trim()}" (pattern /${source}/ of ${own})` };
		}
	}
	if (spec.expect?.output !== undefined && !new RegExp(spec.expect.output, "m").test(text)) {
		return { ...ran, outcome: "not-run", unproven: true, detail: `exit 0, but its output does not match expect.output /${spec.expect.output}/` };
	}
	return ran;
}

/**
 * Whether the check's user sees the whole checkout: `files` listed (outside .git) against the candidate commit's
 * `expected`, and what it could not read. Null when it does; else the not-run detail.
 */
function preflightProblem(files, expected, problems) {
	if (files === expected && problems.length === 0) return null;
	const shown = problems.slice(0, 5).join("; ");
	return `could not run: the checkout is not readable in the check environment: the check's user lists ${files} of the candidate's ${expected} files${shown ? `; ${shown}` : ""}`;
}

/** Host preflight: list the checkout (outside .git) as this process, which is the host check's user. */
function hostPreflight(root, expected) {
	let files = 0;
	const problems = [];
	const walk = (dir, rel) => {
		let names;
		try {
			names = readdirSync(dir);
		} catch (error) {
			problems.push(`${rel || "."}: ${error.code ?? error.message}`);
			return;
		}
		for (const name of names) {
			if (rel === "" && name === ".git") continue;
			const path = join(dir, name);
			const relative = rel === "" ? name : `${rel}/${name}`;
			const stat = lstatSync(path);
			if (stat.isDirectory()) {
				walk(path, relative);
				continue;
			}
			files += 1;
			if (stat.isSymbolicLink()) continue;
			try {
				accessSync(path, constants.R_OK);
			} catch {
				problems.push(`${relative}: unreadable`);
			}
		}
	};
	walk(root, "");
	return preflightProblem(files, expected, problems);
}

/**
 * Container preflight, run in /work as the image's user: every file outside .git listed and readable (a link counts
 * without being followed). `find` reports a directory it cannot enter on stderr and lists less.
 */
const PREFLIGHT_SCRIPT =
	'find . -path ./.git -prune -o ! -type d -print | { n=0; u=0; while IFS= read -r f; do n=$((n+1)); [ -L "$f" ] || [ -r "$f" ] || u=$((u+1)); done; echo "crete-preflight files=$n unreadable=$u"; }';

function killGroup(pgid) {
	try {
		process.kill(-pgid, "SIGKILL");
	} catch {
		// Gone already.
	}
}

/** Where `command` resolves for a host check, or null. */
function resolveCommand(command, cwd, path) {
	const candidates = command.includes("/") ? [isAbsolute(command) ? command : resolve(cwd, command)] : String(path ?? "").split(delimiter).filter(Boolean).map((dir) => join(dir, command));
	for (const file of candidates) {
		try {
			if (!statSync(file).isFile()) continue;
			accessSync(file, constants.X_OK);
			return file;
		} catch {
			// Not here.
		}
	}
	return null;
}

/**
 * Run `argv` under the wrapper in a new process group, marked with `marker`. Resolves once it has exited (or timed
 * out) and its whole group is killed. `pointName` is the test seam's point passed right after the spawn (none if null).
 * @param {{ argv: string[], cwd: string, env: Record<string, string>, timeoutMs: number, marker: string, pointName?: string }} options
 * @returns {Promise<RunOutcome>}
 */
export function runMarked({ argv, cwd, env, timeoutMs, marker, pointName = "check.spawned" }) {
	const started = Date.now();
	const output = tail(MAX_FULL_OUTPUT_BYTES);
	// The command's standard output alone: what a caller reads a VALUE from. `output` also holds standard error, where
	// the wrapper's shell may report its own teardown ("Killed: 9" for its watcher) after the command has ended.
	const stdout = tail(MAX_OUTPUT_BYTES);
	return new Promise((resolveRun) => {
		let child;
		try {
			child = spawn("/bin/sh", ["-c", WRAPPER, marker, ...argv], { cwd, env, detached: true, stdio: ["pipe", "pipe", "pipe", "pipe"] });
		} catch (error) {
			resolveRun({ outcome: "error", exitCode: null, durationMs: 0, output: "", truncated: false, detail: `the check runner could not start: ${error.message}` });
			return;
		}
		if (pointName) point(pointName);
		let status;
		let statusText = "";
		let timedOut = false;
		let spawnError;
		let settled = false;
		const timer = setTimeout(() => {
			timedOut = true;
			killGroup(child.pid);
		}, timeoutMs);
		child.stdin.on("error", () => {});
		child.stdout.on("data", (chunk) => {
			output.push(chunk);
			stdout.push(chunk);
		});
		child.stderr.on("data", (chunk) => output.push(chunk));
		child.stdio[3].setEncoding("utf8").on("data", (text) => {
			statusText += text;
			if (status === undefined && statusText.includes("\n")) {
				status = Number(statusText.trim());
				clearTimeout(timer);
				// The check is over; anything it left in its group goes now.
				killGroup(child.pid);
			}
		});
		child.on("error", (error) => {
			spawnError = error;
		});
		const finish = () => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			for (const stream of child.stdio) stream?.destroy();
			const durationMs = Date.now() - started;
			const full = output.bytes();
			const short = full.kept.length > MAX_OUTPUT_BYTES ? full.kept.subarray(full.kept.length - MAX_OUTPUT_BYTES) : full.kept;
			const base = { durationMs, output: short.toString("utf8"), stdout: stdout.bytes().kept.toString("utf8"), truncated: full.bytes > short.length, full };
			if (status !== undefined) {
				resolveRun({ ...base, outcome: status === 0 ? "passed" : "failed", exitCode: status, detail: `exit ${status}` });
			} else if (timedOut) {
				resolveRun({ ...base, outcome: "timeout", exitCode: null, detail: `timed out after ${timeoutMs} ms` });
			} else {
				resolveRun({ ...base, outcome: "error", exitCode: null, detail: `the check runner failed${spawnError ? `: ${spawnError.message}` : " before the check finished"}` });
			}
		};
		child.on("exit", () => {
			killGroup(child.pid);
			// Output held open by a process that left the group is not waited for.
			setTimeout(finish, 1000).unref();
		});
		child.on("close", finish);
	});
}

/**
 * One check as a host process group, in the checkout, with a minimal environment. First the preflight: the checkout,
 * listed as this process (the host check's user), holds the candidate's `expectedFiles` files, each readable. Then,
 * when `installed` names the governed repository's `node_modules`, the checkout gets those installed packages
 * (installed.mjs), as a check in the repository itself would see them.
 * @param {{ argv: string[], checkout: string, home: string, tmp: string, timeoutMs: number, marker: string, expectedFiles: number, installed?: string }} options
 * @returns {Promise<RunOutcome>}
 */
export async function runHostCheck({ argv, checkout, home, tmp, timeoutMs, marker, expectedFiles, installed }) {
	const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, TMPDIR: tmp, LANG: process.env.LANG ?? "C", ...toolchainHomes() };
	if (keepOrphans()) env.CRETE_GATE_WRAPPER_WAIT = "1";
	const unreadable = hostPreflight(checkout, expectedFiles);
	if (unreadable !== null) return { outcome: "not-run", exitCode: null, durationMs: 0, output: "", truncated: false, detail: unreadable };
	if (installed !== undefined && !existsSync(join(checkout, "node_modules"))) linkInstalled(installed, join(checkout, "node_modules"));
	if (resolveCommand(argv[0], checkout, env.PATH) === null) {
		return { outcome: "not-run", exitCode: null, durationMs: 0, output: "", truncated: false, detail: `command not found: ${argv[0]}` };
	}
	return runMarked({ argv, cwd: checkout, env, timeoutMs, marker });
}

/**
 * The host's installed toolchains for a host check, whose HOME is its own: rustup and cargo find their toolchains
 * through RUSTUP_HOME and CARGO_HOME, which default to folders in the user's real home.
 */
function toolchainHomes() {
	const homes = {};
	for (const [name, folder] of [["RUSTUP_HOME", ".rustup"], ["CARGO_HOME", ".cargo"]]) {
		const path = process.env[name] ?? join(homedir(), folder);
		if (existsSync(path)) homes[name] = path;
	}
	return homes;
}

/** Defaults for container checks: each docker call's time limit, and each container's memory limit. */
export const DOCKER_TIMEOUT_MS = 120_000;
export const CONTAINER_MEMORY = "2g";

/** One docker call, killed after `timeoutMs`. `{ status, stdout, stderr }`; status null when it did not finish. */
function docker(bin, args, timeoutMs, { stdinFile } = {}) {
	const stdin = stdinFile === undefined ? "pipe" : openSync(stdinFile, "r");
	let result;
	try {
		result = spawnSync(bin, args, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024, timeout: timeoutMs, killSignal: "SIGKILL", stdio: [stdin, "pipe", "pipe"] });
	} finally {
		if (stdinFile !== undefined) closeSync(stdin);
	}
	if (result.error?.code === "ETIMEDOUT") return { status: null, stdout: "", stderr: `docker ${args[0]} timed out after ${timeoutMs} ms` };
	if (result.error) return { status: null, stdout: "", stderr: result.error.message };
	return result;
}

/**
 * One check in a new container with no network, from `image`, with a copy of the checkout at /work. The container is
 * labelled with the attempt's key when created, and removed afterwards. Every docker call has a time limit; the run
 * itself has the check's. Its first process is docker's init (`--init`), so a process the check orphans is reaped
 * rather than left a zombie under a first process that never reaps (a check that runs `node` as its first process).
 *
 * The copy is a tar archive made by tar.mjs (owner root, directories 0755, files 0644 or 0755), streamed into the
 * container (`docker cp -`): what the container's user can read does not depend on the operator's umask or user id
 * (`docker cp` of a directory keeps the host's owner and modes, which a container user without capabilities may not
 * read). Before the check, a preflight container of the same image and user receives the same archive and lists it:
 * unless it lists the candidate commit's `expectedFiles` files, each readable, the check is `not-run` (could not run).
 * @param {{ argv: string[], checkout: string, cwd: string, image: string, timeoutMs: number, marker: string, key: string,
 *   ledgerId: string, name: string, dockerBin: string, dockerTimeoutMs: number, memory: string, expectedFiles: number }} options
 * @returns {Promise<RunOutcome>}
 */
export async function runContainerCheck({ argv, checkout, cwd, image, timeoutMs, marker, key, ledgerId, name, dockerBin, dockerTimeoutMs, memory, expectedFiles }) {
	const fail = (outcome, detail) => ({ outcome, exitCode: null, durationMs: 0, output: "", truncated: false, detail });
	const archive = join(cwd, "checkout.tar");
	try {
		writeTreeTar(checkout, archive);
	} catch (error) {
		return fail("not-run", `the copy of the checkout could not be made: ${error.message}`);
	}
	/** Create the container `container` running `command`, with the archive at /work; an error text, or null. */
	const createWithCopy = (container, command) => {
		const created = docker(
			dockerBin,
			[
				"create",
				"--init",
				"--pull=never",
				"--network=none",
				"--cap-drop=ALL",
				"--security-opt=no-new-privileges",
				"--pids-limit=512",
				`--memory=${memory}`,
				`--label=${LABEL_KEY}=${key}`,
				`--label=${LABEL_LEDGER}=${ledgerId}`,
				`--name=${container}`,
				"--workdir=/work",
				"--entrypoint=",
				// /work belongs to root, not to the check's user when the image names another; git inside treats it as the
				// check's own (command-line scope).
				"--env=GIT_CONFIG_COUNT=1",
				"--env=GIT_CONFIG_KEY_0=safe.directory",
				"--env=GIT_CONFIG_VALUE_0=/work",
				image,
				...command,
			],
			dockerTimeoutMs,
		);
		if (created.status !== 0) return `the container could not be created: ${created.stderr.trim()}`;
		const copied = docker(dockerBin, ["cp", "-", `${container}:/work`], dockerTimeoutMs, { stdinFile: archive });
		if (copied.status !== 0) return `the checkout could not be copied into the container: ${copied.stderr.trim()}`;
		return null;
	};
	const preflight = `${name}-preflight`;
	try {
		const problem = createWithCopy(preflight, ["sh", "-c", PREFLIGHT_SCRIPT]);
		if (problem !== null) return fail("not-run", `could not run: preflight: ${problem}`);
		const listed = await runMarked({ argv: [dockerBin, "start", "--attach", preflight], cwd, env: { ...process.env }, timeoutMs: dockerTimeoutMs, marker });
		const counted = /^crete-preflight files=(\d+) unreadable=(\d+)$/m.exec(listed.output);
		if (listed.outcome !== "passed" || counted === null) {
			return fail("not-run", `could not run: the preflight listing of the checkout in the check's container did not finish (${listed.detail}): ${listed.output.trim().slice(-300)}`);
		}
		const errors = listed.output.split("\n").filter((text) => text !== "" && !text.startsWith("crete-preflight "));
		const unreadable = Number(counted[2]) > 0 ? [`${counted[2]} listed files unreadable`] : [];
		const problemText = preflightProblem(Number(counted[1]), expectedFiles, [...unreadable, ...errors.slice(0, 3)]);
		if (problemText !== null) return fail("not-run", problemText);
	} finally {
		docker(dockerBin, ["rm", "--force", preflight], dockerTimeoutMs);
	}
	try {
		const problem = createWithCopy(name, argv);
		if (problem !== null) return fail("not-run", problem);
		rmSync(archive, { force: true });
		const env = { ...process.env };
		const result = await runMarked({ argv: [dockerBin, "start", "--attach", name], cwd, env, timeoutMs, marker });
		// The check's command could not be started, so nothing of the check ran: the daemon refusing to start the
		// container, or the init (docker's tini) failing to exec a command that does not exist in the image.
		if (result.outcome === "failed" && result.output.startsWith("Error response from daemon:")) {
			return { ...result, outcome: "not-run", detail: `the container could not start: ${result.output.trim().split("\n")[0].slice(0, 300)}` };
		}
		if (result.outcome === "failed" && /^\[FATAL tini \(\d+\)\] exec .* failed: /.test(result.output)) {
			return { ...result, outcome: "not-run", detail: `the check's command could not start: ${result.output.trim().split("\n")[0].slice(0, 300)}` };
		}
		if (result.outcome === "failed" && result.exitCode === 125) return { ...result, outcome: "error", detail: "docker failed (exit 125)" };
		return result;
	} finally {
		docker(dockerBin, ["rm", "--force", name], dockerTimeoutMs);
	}
}

/** The time limit of each git step of a checkout. */
const CHECKOUT_TIMEOUT_MS = 10 * 60_000;

/** Run one git command under the attempt's marker (so recovery finds it); throws when it does not pass. */
async function markedGit({ cwd, args, marker, pointName = null, slow = false }) {
	const env = { ...gitEnv };
	if (keepOrphans()) env.CRETE_GATE_WRAPPER_WAIT = "1";
	let argv = ["git", ...gitArgs, ...args];
	// Test seam: hold the clone so a test can kill the gate while it runs.
	if (slow && slowCloneSeconds()) argv = ["sh", "-c", 'sleep "$0"; exec "$@"', slowCloneSeconds(), ...argv];
	const result = await runMarked({ argv, cwd, env, timeoutMs: CHECKOUT_TIMEOUT_MS, marker, pointName });
	if (result.outcome !== "passed") throw new Error(`git ${args[0]} ${result.detail}: ${result.output.trim().slice(-500)}`);
	return result.stdout.trim();
}

/**
 * The attempt's own copy of the candidate: a bare clone of the governed repository with its objects borrowed
 * (`--shared`, so a candidate no branch reaches is there), HEAD detached at the candidate, then repacked and cut loose
 * from the borrowed objects, so it needs nothing outside itself. Run under the attempt's marker.
 */
export async function prepareSource({ repo, candidate, root, marker }) {
	const source = join(root, "source.git");
	await markedGit({ cwd: root, args: ["clone", "--quiet", "--bare", "--shared", "--template=", repo, source], marker, pointName: "checkout.spawned", slow: true });
	await markedGit({ cwd: source, args: ["update-ref", "--no-deref", "HEAD", candidate], marker });
	await markedGit({ cwd: source, args: ["repack", "-a", "-d", "-q"], marker });
	rmSync(join(source, "objects", "info", "alternates"), { force: true });
	await markedGit({ cwd: source, args: ["cat-file", "-e", `${candidate}^{commit}`], marker });
	return source;
}

/**
 * One check's fresh directory: a self-contained clone of the attempt's source with the candidate checked out,
 * detached and verified, plus its own HOME and TMPDIR. Run under the attempt's marker.
 */
export async function prepareCheck({ source, candidate, root, index, marker }) {
	const dir = join(root, `check-${index}`);
	const checkout = join(dir, "checkout");
	mkdirSync(join(dir, "home"), { recursive: true });
	mkdirSync(join(dir, "tmp"), { recursive: true });
	await markedGit({ cwd: dir, args: ["clone", "--quiet", "--no-checkout", "--template=", source, checkout], marker });
	await markedGit({ cwd: checkout, args: ["-c", "advice.detachedHead=false", "checkout", "--quiet", "--detach", candidate], marker });
	const head = await markedGit({ cwd: checkout, args: ["rev-parse", "HEAD"], marker });
	if (head !== candidate) throw new Error(`the checkout is at ${head}, not ${candidate}`);
	return { dir, checkout, home: join(dir, "home"), tmp: join(dir, "tmp") };
}

/** Process groups whose wrapper carries the attempt's marker: `[{ pid, pgid }]`. */
export function markedProcesses(key) {
	const listed = spawnSync("ps", ["-A", "-ww", "-o", "pid=,pgid=,command="], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
	if (listed.status !== 0) throw new Error(`ps failed: ${listed.stderr}`);
	const needle = ` ${MARKER_PREFIX}${key} `;
	const found = [];
	for (const line of listed.stdout.split("\n")) {
		const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
		if (match && match[3].includes(needle)) found.push({ pid: Number(match[1]), pgid: Number(match[2]) });
	}
	return found;
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/**
 * Remove everything one check attempt may have left: its marked process groups (checks and checkout gits), its
 * labelled containers (when it ran in containers), and its directory. Safe to repeat, and in a later process. Throws
 * when it cannot confirm.
 * @param {{ dir: string, key: string, runner: string | null, dockerBin: string, dockerTimeoutMs: number }} options
 */
export async function cleanupAttempt({ dir, key, runner, dockerBin, dockerTimeoutMs }) {
	const deadline = Date.now() + STOP_WAIT_MS;
	for (;;) {
		const left = markedProcesses(key);
		if (left.length === 0) break;
		if (Date.now() > deadline) throw new Error(`check processes of ${key} survive: ${left.map((entry) => entry.pid).join(", ")}`);
		for (const { pid, pgid } of left) {
			killGroup(pgid);
			try {
				process.kill(pid, "SIGKILL");
			} catch {
				// Gone already.
			}
		}
		await sleep(50);
	}
	if (runner !== null && runner.startsWith("container:")) {
		const listed = docker(dockerBin, ["ps", "--all", "--quiet", `--filter=label=${LABEL_KEY}=${key}`], dockerTimeoutMs);
		if (listed.status !== 0) throw new Error(`cannot list the containers of ${key}: ${listed.stderr.trim()}`);
		const ids = listed.stdout.split("\n").filter(Boolean);
		if (ids.length > 0) {
			const removed = docker(dockerBin, ["rm", "--force", ...ids], dockerTimeoutMs);
			if (removed.status !== 0) throw new Error(`cannot remove the containers of ${key}: ${removed.stderr.trim()}`);
		}
	}
	rmSync(attemptDir(dir, key), { recursive: true, force: true });
}

/**
 * Create the attempt's directory, owner-only (as its parent `work/`), whatever the umask: what git checks out inside
 * follows the umask, and a permissive one must not open the candidate's copy to other users before it is checked.
 */
export function prepareAttemptDir(dir, key) {
	const root = attemptDir(dir, key);
	mkdirSync(root, { recursive: true, mode: 0o700 });
	chmodSync(join(dir, "work"), 0o700);
	chmodSync(root, 0o700);
	return root;
}
