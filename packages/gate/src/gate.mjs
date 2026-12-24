// The gate: the proposal machine of docs/PROTOCOL.md on its ledger, the fixed checks, and the only move of `main`.
//
// The host gives a ledger directory and the governed repository. The gate never launches a worker, never calls a
// model, and never rebases, merges or rewrites: `main` moves only by a compare-and-swap from a proposal's base to its
// candidate, which must descend from the base.
import { createHash, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { canonicalJson, isFinal, proposal as machine, UNKNOWN, validateDecision, validateGetDecision, validateProposal } from "@crete/protocol";
import { attemptKey, CONTAINER_MEMORY, cleanupAttempt, DOCKER_TIMEOUT_MS, judgeOutput, markedProcesses, prepareAttemptDir, prepareCheck, prepareSource, protocolResult, runContainerCheck, runHostCheck } from "./checks.mjs";
import * as git from "./git.mjs";
import { checkLabel, decide, gapChanges, promiseChanges, protectedChanges, testGuard } from "./guards.mjs";
import { Ledger, readRecorded } from "./ledger.mjs";
import { LedgerBusy, lockLedger, ownerDir, shareLedger } from "./lock.mjs";
import { parseRulebook, RULEBOOK_PATH, TESTS_CHECK } from "./rulebook.mjs";
import { deriveStructureChecks, tableAt } from "./structure.mjs";
import { point, unrecordableLanding } from "./test-seam.mjs";

export const MAIN = "refs/heads/main";
export const STOP_FILE = "STOP";
/** Where the output of each check that did not pass is kept, under the ledger directory: `outputs/<proposal>-<attempt>-<check>.log`. */
export const OUTPUTS_DIR = "outputs";
/** How many proposals are checked at once unless the host says otherwise. */
export const CHECK_CONCURRENCY = 2;
/** How often one landing tries the compare-and-swap while `main` is still the base, and the wait between tries. */
const CAS_TRIES = 3;
const CAS_WAIT_MS = 200;

/** A request the gate refuses. `code`: usage, repository, invalid_message, conflict, credential, not_landed, revert. */
export class GateError extends Error {
	constructor(code, message) {
		super(message);
		this.name = "GateError";
		this.code = code;
	}
}

/** Set the stop switch: while `<dir>/STOP` exists, no proposal moves to `landing` and `main` is not moved. */
export function stopGate(dir, reason = "stopped by the operator") {
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, STOP_FILE), `${JSON.stringify({ reason, at: new Date().toISOString() })}\n`);
}

/** Clear the stop switch. */
export function resumeGate(dir) {
	rmSync(join(dir, STOP_FILE), { force: true });
}

/** The stop switch's reason, or null when it is off. */
export function stopReason(dir) {
	const file = join(dir, STOP_FILE);
	if (!existsSync(file)) return null;
	try {
		return String(JSON.parse(readFileSync(file, "utf8")).reason ?? "stopped");
	} catch {
		return "stopped";
	}
}

/** The SHA-256 (hex) of an operator token, as the hash file holds it. */
export function hashToken(token) {
	return createHash("sha256").update(token, "utf8").digest("hex");
}

const reply = (proposalId, state, { decision, reason } = {}) => ({
	type: "GetDecisionReply",
	version: 1,
	proposalId,
	state,
	...(reason ? { reason } : {}),
	...(decision ? { decision } : {}),
});
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/**
 * GetDecision against a ledger without owning it: what the ledger records now (no recovery, no write). Usable while
 * another process owns the ledger.
 * @param {string} dir
 * @param {unknown} message a GetDecision
 */
export function readDecision(dir, message) {
	const valid = validateGetDecision(message);
	if (!valid.ok) throw new GateError("invalid_message", valid.error.message);
	const recorded = readRecorded(resolve(dir), message.proposalId);
	return recorded === undefined ? reply(message.proposalId, UNKNOWN) : reply(message.proposalId, recorded.state, recorded);
}

export class Gate {
	#release;
	#running = null;
	/** Resolves the wait of a running pass when a proposal is submitted, so the pass takes it in. */
	#wakeRun = () => {};

	/** @private */
	constructor({ dir, repo, image, dockerBin, dockerTimeoutMs, containerMemory, operatorTokenHashFile, checkConcurrency, now, ledger, release }) {
		this.dir = dir;
		this.repo = repo;
		this.image = image;
		// Host checks get the governed repository's installed packages (installed.mjs), as a check run in it would.
		this.installed = existsSync(join(repo, "node_modules")) ? join(repo, "node_modules") : undefined;
		this.dockerBin = dockerBin;
		this.dockerTimeoutMs = dockerTimeoutMs;
		this.containerMemory = containerMemory;
		this.operatorTokenHashFile = operatorTokenHashFile;
		this.checkConcurrency = checkConcurrency;
		this.now = now;
		this.ledger = ledger;
		/** Things the host should know about the governed repository (see the README). */
		this.warnings = [];
		this.#release = release;
	}

	/**
	 * Take the ledger (one live owner), open it and recover every proposal that is not final.
	 * @param {{ dir: string, repo: string, image?: string, docker?: string, dockerTimeoutMs?: number,
	 *   containerMemory?: string, operatorTokenHashFile?: string, checkConcurrency?: number, now?: () => number }} options
	 *   `image`: run each check in a new container of this image with no network; otherwise as a host process group.
	 *   `dockerTimeoutMs` (default 120 s): the limit of each docker call other than the check's run.
	 *   `containerMemory` (default "2g"): each check container's memory limit, as docker's `--memory` takes it.
	 *   `operatorTokenHashFile`: the file (outside the governed repository) holding the SHA-256 of the operator token.
	 *   `checkConcurrency` (default 2): how many proposals are checked at once; landing is always one at a time.
	 *   `owns`: own just this one proposal id and share the ledger with other gates that each own theirs.
	 *   `beforeLanding`: awaited once a proposal's checks passed, before `main` is read again and moved.
	 * @returns {Promise<Gate>}
	 */
	static async open({ dir, repo, image, docker = "docker", dockerTimeoutMs = DOCKER_TIMEOUT_MS, containerMemory = CONTAINER_MEMORY, operatorTokenHashFile, checkConcurrency = CHECK_CONCURRENCY, now = Date.now, owns, beforeLanding } = {}) {
		if (typeof dir !== "string" || dir === "" || typeof repo !== "string" || repo === "") throw new GateError("usage", "open needs dir and repo");
		if (!Number.isSafeInteger(checkConcurrency) || checkConcurrency < 1) throw new GateError("usage", "checkConcurrency must be an integer from 1");
		const repoPath = resolve(repo);
		if (!existsSync(repoPath) || !git.isRepository(repoPath)) throw new GateError("repository", `not the top of a git repository: ${repoPath}`);
		// Cleanup after every check lists processes; where it cannot (a sandbox denying `ps`), a proposal would stay
		// `checking` forever. Refuse here, before anything is recorded.
		try {
			markedProcesses("preflight");
		} catch (error) {
			throw new GateError("environment", `the gate cannot list processes, so it cannot stop its checks: ${error.message.trim()}; run it where \`ps\` works (outside a sandbox that denies it)`);
		}
		const release = owns === undefined ? lockLedger(resolve(dir)) : shareLedger(resolve(dir), owns);
		let ledger;
		try {
			ledger = Ledger.open(resolve(dir), now);
		} catch (error) {
			release();
			throw error;
		}
		const gate = new Gate({ dir: resolve(dir), repo: repoPath, image, dockerBin: docker, dockerTimeoutMs, containerMemory, operatorTokenHashFile, checkConcurrency, now, ledger, release });
		gate.owns = owns;
		gate.beforeLanding = beforeLanding;
		if (git.mainCheckedOut(repoPath)) {
			gate.warnings.push(
				`main is checked out in ${repoPath}: a landing moves main but leaves that working directory and index behind (a commit made there would undo the landing); govern a bare repository`,
			);
		}
		try {
			await gate.#recover();
		} catch (error) {
			gate.close();
			throw error;
		}
		return gate;
	}

	close() {
		try {
			this.ledger.close();
		} finally {
			this.#release();
		}
	}

	// ---- messages ------------------------------------------------------------------------------------------------

	/**
	 * Record a Proposal as `received` and screen it at once (empty change, duplicates, `main` at the base, rulebook
	 * version, fast-forward, protected paths). Checks nothing; `run` does. A repeated proposal id returns the existing
	 * state or decision.
	 * @returns {object} GetDecisionReply
	 */
	submit(message) {
		return this.#submit(message, "ordinary");
	}

	/**
	 * Submit a proposal that may change the rulebook (and the rulebook's protected paths), with the operator's token.
	 * PLACEHOLDER for a real credential: the token's SHA-256 is compared with the hash in `operatorTokenHashFile`.
	 * @returns {object} GetDecisionReply
	 */
	submitRuleChange(message, token) {
		this.#verifyOperator(token);
		return this.#submit(message, "rule-change");
	}

	/** GetDecision: the current state, and the Decision when final; `unknown` for a proposal never received. */
	getDecision(message) {
		const valid = validateGetDecision(message);
		if (!valid.ok) throw new GateError("invalid_message", valid.error.message);
		return this.reply(message.proposalId);
	}

	/** The GetDecisionReply for a proposal id, with the reason it waits when it is held. */
	reply(proposalId) {
		const row = this.ledger.get(proposalId);
		if (row === undefined) return reply(proposalId, UNKNOWN);
		if (isFinal(machine, row.state)) return reply(proposalId, row.state, { decision: this.ledger.decision(proposalId) });
		const last = this.ledger.lastAudit(proposalId);
		return reply(proposalId, row.state, { reason: last?.event === "held" || last?.event === "landing-failed" ? last.detail.reason : undefined });
	}

	/**
	 * Advance every proposal that is not final as far as it goes: checks, then landing. Up to `checkConcurrency`
	 * proposals are checked at once, in the order received; landing is one at a time, and every landing still needs
	 * `main` at that proposal's base (so of two proposals on one base checked together, one lands and the other is
	 * stale). A proposal submitted while the pass runs is taken in it. A proposal held by the stop switch, the landing
	 * budget or a failing ref update waits until the next pass. Returns a GetDecisionReply for each proposal looked at.
	 * @returns {Promise<object[]>}
	 */
	run() {
		if (this.#running === null) this.#running = this.#runAll().finally(() => (this.#running = null));
		return this.#running;
	}

	async #runAll() {
		const looked = [];
		const held = new Set();
		const checking = new Map();
		let failure;
		for (;;) {
			let progressed = false;
			for (const row of this.ledger.nonFinal()) {
				const id = row.proposal_id;
				if (this.owns !== undefined && id !== this.owns) continue;
				if (held.has(id) || checking.has(id)) continue;
				if (!looked.includes(id)) looked.push(id);
				if (failure !== undefined) continue;
				if (row.state === "received" || row.state === "checking") {
					if (checking.size >= this.checkConcurrency) continue;
					const step = this.#checkStep(id)
						.catch((error) => {
							failure ??= error;
						})
						.finally(() => checking.delete(id));
					checking.set(id, step);
					progressed = true;
				} else if (row.state === "passed" || row.state === "landing") {
					// Landing, one at a time: nothing else lands while this awaits. Then the ledger is read again.
					try {
						if ((await this.#landStep(row)) === "held") held.add(id);
					} catch (error) {
						failure ??= error;
					}
					progressed = true;
					break;
				}
			}
			if (progressed) continue;
			if (checking.size === 0) break;
			await Promise.race([...checking.values(), new Promise((wake) => (this.#wakeRun = wake))]);
		}
		if (failure !== undefined) throw failure;
		return looked.map((id) => this.reply(id));
	}

	// ---- the machine ---------------------------------------------------------------------------------------------

	#submit(message, kind) {
		const valid = validateProposal(message);
		if (!valid.ok) throw new GateError("invalid_message", valid.error.message);
		const existing = this.ledger.get(message.proposalId);
		if (existing !== undefined) {
			if (existing.message !== canonicalJson(message)) throw new GateError("conflict", `proposal ${message.proposalId} was received before with different content`);
			if (existing.kind !== kind) throw new GateError("conflict", `proposal ${message.proposalId} was received before through the other entry (${existing.kind})`);
			return this.reply(message.proposalId);
		}
		this.ledger.insertReceived(message, kind);
		point("submit.received");
		this.#wakeRun();
		const row = this.ledger.get(message.proposalId);
		const refusal = this.#screen(row);
		if (refusal !== null) this.ledger.move(row.proposal_id, "received", refusal.to, { reason: refusal.reason });
		return this.reply(message.proposalId);
	}

	/** The rulebook in a commit: `{ ok, value }` or `{ ok: false, error }`. */
	#rulebookAt(commit) {
		const text = git.readFile(this.repo, commit, RULEBOOK_PATH);
		if (text === null) return { ok: false, error: `${RULEBOOK_PATH} is missing` };
		return parseRulebook(text);
	}

	// Only an authenticated rule change may install the first rulebook. Its candidate supplies the checks.
	#rulebookCommit(row) {
		return row.kind === "rule-change" && git.blobId(this.repo, row.base, RULEBOOK_PATH) === null ? row.candidate : row.base;
	}

	#proposalRulebook(row) {
		const commit = this.#rulebookCommit(row);
		const rulebook = this.#rulebookAt(commit);
		if (!rulebook.ok || !rulebook.value.structureChecks) return rulebook;
		try {
			return deriveStructureChecks(rulebook.value, tableAt(this.repo, commit), git.changes(this.repo, row.base, row.candidate), tableAt(this.repo, row.candidate));
		} catch (error) {
			return { ok: false, error: error.message };
		}
	}

	/** Why a proposal is stale now (`main` is not its base), or null. */
	#staleness(row) {
		const main = git.readMain(this.repo);
		if (main === row.base) return null;
		if (main === null) return "main does not exist";
		const before = git.blobId(this.repo, row.base, RULEBOOK_PATH);
		const now = git.blobId(this.repo, main, RULEBOOK_PATH);
		if (before === now) return `main moved: it is at ${main}, not the base ${row.base}`;
		const version = (commit) => {
			const rulebook = this.#rulebookAt(commit);
			return rulebook.ok ? rulebook.value.version : "invalid";
		};
		return `the rulebook changed (version ${version(row.base)} on the base, ${version(main)} on main): main is at ${main}, not the base ${row.base}`;
	}

	/** The refusals at `received`: `{ to: "rejected" | "stale", reason }`, or null when the proposal may be checked. */
	#screen(row) {
		const rejected = (reason) => ({ to: "rejected", reason });
		if (row.candidate === row.base) return rejected("empty change: the candidate equals the base");
		const job = this.ledger.landedWith("job_id", row.job_id);
		if (job !== undefined) return rejected(`duplicate: job ${row.job_id} already landed (${job.proposal_id})`);
		const same = this.ledger.landedWith("candidate", row.candidate);
		if (same !== undefined) return rejected(`duplicate: candidate ${row.candidate} already landed (${same.proposal_id})`);
		if (!git.isCommit(this.repo, row.candidate)) return rejected(`the candidate ${row.candidate} is not a commit in the governed repository`);
		const stale = this.#staleness(row);
		if (stale !== null) return { to: "stale", reason: stale };
		// A new commit whose tree is its base's changes nothing the checks or main could see (only its message, author or
		// dates differ): the change is empty, like a candidate equal to its base. A mode-only change is a tree change.
		if (git.treeOf(this.repo, row.candidate) === git.treeOf(this.repo, row.base)) return rejected("empty change: the change is empty (the candidate's tree equals the base's)");
		const bootstrap = this.#rulebookCommit(row) === row.candidate;
		const rulebook = this.#rulebookAt(this.#rulebookCommit(row));
		if (!rulebook.ok) return rejected(`the rulebook on the base cannot be used: ${rulebook.error}`);
		if (rulebook.value.version !== row.rulebook_version) return { to: "stale", reason: `the current rulebook is version ${rulebook.value.version}; the proposal names ${row.rulebook_version}` };
		if (!git.isAncestor(this.repo, row.base, row.candidate)) return rejected("not a fast-forward: the candidate does not descend from the base");
		const changed = git.changes(this.repo, row.base, row.candidate);
		const touched = protectedChanges(changed, rulebook.value);
		if (row.kind !== "rule-change" && touched.length > 0) return rejected(`changes ${touched.join(", ")}; this changes the rules; land it with crete-workspace land <branch> --owner (the owner's key), or ask the owner`);
		if (row.kind !== "rule-change") {
			const { dropped } = promiseChanges(this.repo, row.base, row.candidate, changed, { revertOf: this.ledger.revertOf(row.candidate)?.reverted_base });
			if (dropped.length > 0) return rejected(`drops ${dropped.map(({ promise, path }) => `the promise ${JSON.stringify(promise)} (${path})`).join(", ")}; restore its test, word for word in the title; if the rule itself is meant to end or change, land it with crete-workspace land <branch> --owner (the owner's key), or ask the owner`);
		}
		if (row.kind === "rule-change" && !bootstrap && touched.includes(RULEBOOK_PATH)) {
			const next = this.#rulebookAt(row.candidate);
			if (!next.ok) return rejected(`the candidate's rulebook is invalid: ${next.error}`);
			if (next.value.version <= rulebook.value.version) return rejected(`a rule change must raise the rulebook version (base ${rulebook.value.version}, candidate ${next.value.version})`);
		}
		const effective = this.#proposalRulebook(row);
		if (!effective.ok) return rejected(effective.error);
		return null;
	}

	/**
	 * The refusal of a change that adds what does not fit the map, or null. Only the owner's rule change may, and a
	 * gate-built revert, which returns to what was already accepted. It reads the whole project twice, so it runs once,
	 * after the cheap refusals.
	 */
	#blinded(row) {
		const rulebook = this.#rulebookAt(this.#rulebookCommit(row));
		if (row.kind === "rule-change" || !rulebook.value.structureChecks || this.ledger.revertOf(row.candidate) !== undefined) return null;
		let added;
		try {
			added = gapChanges(this.repo, row.base, row.candidate);
		} catch (error) {
			return { to: "rejected", reason: `the gaps of the change could not be read: ${error.message}` };
		}
		if (added.length === 0) return null;
		const named = added.slice(0, 10).map(({ kind, where }) => `${kind}: ${where}`).join("; ");
		return { to: "rejected", reason: `adds gaps, what does not fit the map: ${named}${added.length > 10 ? `; and ${added.length - 10} more` : ""}; close them (structure gaps says how); if one is meant to stay, land it with crete-workspace land <branch> --owner (the owner's key), or ask the owner` };
	}

	/** Screen and check one proposal in `received` or `checking`, until it is `passed`, `rejected` or `stale`. */
	async #checkStep(proposalId) {
		const row = this.ledger.get(proposalId);
		if (row.state === "received") {
			const refusal = this.#screen(row) ?? this.#blinded(row);
			if (refusal !== null) this.ledger.move(proposalId, "received", refusal.to, { reason: refusal.reason });
			else await this.#check(row, "received");
		} else if (row.state === "checking") {
			// Left by an earlier process (recovery cleaned it): clean again (safe to repeat), then check again or stale.
			if (row.attempt > 0) await this.#cleanup(row);
			const stale = this.#staleness(row);
			if (stale !== null) this.ledger.move(proposalId, "checking", "stale", { reason: stale });
			else await this.#check(row, "checking");
		}
	}

	/** Land one proposal in `passed` or `landing`: `held`, or the state it reached. */
	async #landStep({ proposal_id: proposalId }) {
		const row = this.ledger.get(proposalId);
		if (row.state === "passed") {
			await this.beforeLanding?.();
			return this.#land(row);
		}
		if (row.state === "landing") return this.#settleLanding(row, { retry: true });
		return row.state;
	}

	#runnerName() {
		return this.image === undefined ? "host" : `container:${this.image}`;
	}

	async #cleanup(row) {
		const key = attemptKey(this.ledger.id, row.proposal_id, row.attempt);
		await cleanupAttempt({ dir: this.dir, key, runner: row.attempt_runner, dockerBin: this.dockerBin, dockerTimeoutMs: this.dockerTimeoutMs });
	}

	/** One check attempt: recorded first, run on clean checkouts of the candidate, cleaned up, then decided. */
	async #check(row, from) {
		const rulebook = this.#proposalRulebook(row);
		const runner = this.#runnerName();
		const attempt = this.ledger.startAttempt(row.proposal_id, from, { runner, rulebookDigest: git.blobId(this.repo, this.#rulebookCommit(row), RULEBOOK_PATH) });
		point("checking.attempt");
		const current = this.ledger.get(row.proposal_id);
		const key = attemptKey(this.ledger.id, row.proposal_id, attempt);
		const results = [];
		try {
			if (!rulebook.ok) throw new Error("unreachable: screened before checking");
			results.push(...(await this.#runChecks(current, rulebook.value, key, runner)));
		} finally {
			await this.#cleanup(current);
		}
		point("checking.cleaned");
		// The audit row of the move names the file of every check's output that did not pass.
		const outputs = results.flatMap((result) => (result.outputFile === undefined ? [] : [result.outputFile]));
		const detail = outputs.length > 0 ? { outputs } : {};
		const stale = this.#staleness(current);
		if (stale !== null) {
			this.ledger.move(row.proposal_id, "checking", "stale", { reason: stale, results, detail });
			return;
		}
		const verdict = decide(rulebook.value, results);
		if (verdict.state === "passed") this.ledger.move(row.proposal_id, "checking", "passed", { results, detail });
		else this.ledger.move(row.proposal_id, "checking", "rejected", { reason: verdict.reason, results, decisionChecks: verdict.checks, detail });
		if (verdict.state === "passed") point("checking.passed");
	}

	/**
	 * The test guard, then every check of the rulebook, in order, each on its own fresh checkout (with its own HOME and
	 * TMPDIR), made from one self-contained copy of the candidate per attempt. Every git and check process runs under
	 * the attempt's marker. Once a required check has not passed, the checks after it are recorded `not-run` (the
	 * proposal is rejected either way), unless the rulebook's `runAllChecks` asks for every check to run.
	 */
	async #runChecks(row, rulebook, key, runner) {
		const results = [];
		// The first required check that did not pass, while the rest are to be skipped; null otherwise.
		let decided = null;
		const settle = (result) => {
			if (decided === null && !rulebook.runAllChecks && result.required && result.result !== "passed") decided = result.name;
		};
		if (rulebook.tests !== undefined) {
			const started = Date.now();
			const revert = this.ledger.revertOf(row.candidate);
			const guard = testGuard(this.repo, row.base, row.candidate, rulebook.tests, { revertOf: revert?.reverted_base });
			results.push({
				name: TESTS_CHECK,
				required: true,
				outcome: guard.result,
				result: guard.result,
				exitCode: null,
				durationMs: Date.now() - started,
				output: guard.output,
				truncated: false,
				runner: "gate",
				detail: guard.result === "passed" ? "passed" : guard.output.split("\n")[0],
			});
			settle(results.at(-1));
		}
		const root = prepareAttemptDir(this.dir, key);
		const marker = `crete-gate-check:${key}`;
		let source;
		let checkoutError;
		let expectedFiles;
		if (decided === null) {
			try {
				source = await prepareSource({ repo: this.repo, candidate: row.candidate, root, marker });
				expectedFiles = git.fileCount(this.repo, row.candidate);
			} catch (error) {
				checkoutError = `the copy of the candidate failed: ${error.message}`;
			}
		}
		for (const [index, check] of rulebook.checks.entries()) {
			const notRun = (detail) => ({ outcome: "not-run", exitCode: null, durationMs: 0, output: "", truncated: false, detail });
			let outcome;
			let work;
			if (decided !== null) {
				outcome = notRun(`not run: ${checkLabel(rulebook.checks, decided)} did not pass`);
			} else if (checkoutError !== undefined) {
				outcome = notRun(checkoutError);
			} else {
				try {
					work = await prepareCheck({ source, candidate: row.candidate, root, index: index + 1, marker });
				} catch (error) {
					outcome = notRun(`the checkout of the candidate failed: ${error.message}`);
				}
			}
			if (outcome === undefined) {
				outcome =
					this.image === undefined
						? await runHostCheck({ argv: check.run, checkout: work.checkout, home: work.home, tmp: work.tmp, timeoutMs: check.timeoutMs, marker, expectedFiles, installed: this.installed })
						: await runContainerCheck({
								argv: check.run,
								checkout: work.checkout,
								cwd: work.dir,
								image: this.image,
								timeoutMs: check.timeoutMs,
								marker,
								key,
								ledgerId: this.ledger.id,
								name: `gate-${key}-${index + 1}`,
								dockerBin: this.dockerBin,
								dockerTimeoutMs: this.dockerTimeoutMs,
								memory: this.containerMemory,
								expectedFiles,
							});
			}
			if (work !== undefined) rmSync(work.dir, { recursive: true, force: true });
			// Exit 0 is not proof the check measured anything: its output must show a real run (checks.mjs judgeOutput).
			const { full, unproven, ...ran } = judgeOutput(check, outcome);
			const failed = ran.outcome === "failed" || ran.outcome === "timeout" || ran.outcome === "error" || unproven === true;
			const outputFile = full !== undefined && failed ? this.#keepOutput(row, check.name, full) : undefined;
			results.push({ name: check.name, required: check.required, ...ran, result: protocolResult(ran.outcome), runner, ...(outputFile === undefined ? {} : { outputFile }) });
			settle(results.at(-1));
		}
		return results;
	}

	/**
	 * Keep the output of a check that did not pass (its last MAX_FULL_OUTPUT_BYTES) as a file under the ledger directory,
	 * written before the move that names it. Returns what the audit row records: `file` is relative to the ledger
	 * directory; `bytes` is what the check wrote in all, `kept` what the file holds.
	 */
	#keepOutput(row, name, full) {
		const dir = join(this.dir, OUTPUTS_DIR);
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		const file = `${OUTPUTS_DIR}/${row.proposal_id}-${row.attempt}-${name}.log`;
		writeFileSync(join(this.dir, file), full.kept, { mode: 0o600 });
		return { check: name, attempt: row.attempt, file, bytes: full.bytes, kept: full.kept.length, truncated: full.bytes > full.kept.length };
	}

	/** From `passed`: held by the stop switch or the budget, `stale`, or `landing` and then the move. */
	async #land(row) {
		const stop = stopReason(this.dir);
		if (stop !== null) return this.#hold(row, `the stop switch is on: ${stop}`);
		const stale = this.#staleness(row);
		if (stale !== null) {
			this.ledger.move(row.proposal_id, "passed", "stale", { reason: stale, decisionChecks: this.#decisionChecks(row) });
			return "stale";
		}
		// Gate-built reverts are exempt from the budget (never held by it, never counted in it): the way back must not
		// wait behind the landings it undoes. They still pass every check and stop at the stop switch.
		const budget = this.#rulebookAt(row.base).value?.landingBudget;
		if (budget !== undefined && this.ledger.revertOf(row.candidate) === undefined) {
			const recent = this.ledger.landingsSince(this.now() - budget.windowMs);
			if (recent >= budget.landings) return this.#hold(row, `the landing budget is spent: ${recent} of ${budget.landings} landings in the last ${budget.windowMs} ms`);
		}
		this.ledger.move(row.proposal_id, "passed", "landing");
		point("landing.recorded");
		return this.#settleLanding(this.ledger.get(row.proposal_id), { retry: false });
	}

	/** Record that a proposal waits, once per reason. */
	#hold(row, reason) {
		const last = this.ledger.lastAudit(row.proposal_id);
		if (!(last?.event === "held" && last.detail.reason === reason)) this.ledger.note(row.proposal_id, "held", { state: row.state, reason });
		return "held";
	}

	#decisionChecks(row) {
		const rulebook = this.#proposalRulebook(row);
		return rulebook.ok ? decide(rulebook.value, this.ledger.results(row.proposal_id, row.attempt)).checks : [];
	}

	/**
	 * From `landing`, as the page's "Recovering landing" says: `main` at the candidate: write the audit record and
	 * `landed`; at the base (so the rulebook is the base's): move it, unless the stop switch is on (read again right
	 * before the move, on the first try too); anything else: `stale`.
	 *
	 * The landed Decision and the audit record are built and validated before `main` is moved: a landing that cannot be
	 * recorded is `rejected` and `main` stays at the base, so `main` never moves without its complete record.
	 *
	 * A compare-and-swap that fails is followed by reading `main` again: moved elsewhere, `stale`; still the base (a ref
	 * lock held by someone else, say), tried again a few times, then left in `landing` with the error recorded, to be
	 * tried by the next run or recovery.
	 */
	async #settleLanding(row, { retry }) {
		const landing = this.#landing(row, { recovered: retry });
		let error = "";
		for (let tries = 1; tries <= CAS_TRIES; tries++) {
			const main = git.readMain(this.repo);
			if (main === row.candidate) return this.#recordLanded(row, landing);
			if (main !== row.base) {
				this.ledger.move(row.proposal_id, "landing", "stale", { reason: this.#staleness(row), decisionChecks: landing.decisionChecks });
				return "stale";
			}
			if (!landing.ok) {
				this.ledger.move(row.proposal_id, "landing", "rejected", { reason: landing.reason, decisionChecks: landing.decisionChecks });
				return "rejected";
			}
			const stop = stopReason(this.dir);
			if (stop !== null) return this.#hold(row, `the stop switch is on: ${stop}`);
			if (!git.isAncestor(this.repo, row.base, row.candidate)) throw new Error(`unreachable: ${row.candidate} does not descend from ${row.base}`);
			const swap = git.compareAndSwap(this.repo, MAIN, row.candidate, row.base);
			if (swap.ok) return this.#recordLanded(row, landing);
			error = swap.error;
			if (tries < CAS_TRIES) await sleep(CAS_WAIT_MS);
		}
		// One audit row per reason: a ref update that keeps failing the same way is not recorded again at every retry.
		const reason = `could not move main from the base (${CAS_TRIES} tries): ${error}; it will be retried`;
		const last = this.ledger.lastAudit(row.proposal_id);
		if (!(last?.event === "landing-failed" && last.detail.reason === reason)) this.ledger.note(row.proposal_id, "landing-failed", { reason, error });
		return "held";
	}

	/**
	 * The landing's audit record (from the results recorded at `passed`) and its Decision's checks, validated as they will
	 * be recorded: `{ ok: true, record, decisionChecks }`, or `{ ok: false, reason, decisionChecks }` when the landed
	 * Decision or the record cannot be recorded (`decisionChecks` then are the ones a rejection records).
	 */
	#landing(row, { recovered }) {
		const message = JSON.parse(row.message);
		const decisionChecks = this.#decisionChecks(row);
		const record = {
			proposalId: row.proposal_id,
			kind: row.kind,
			jobId: message.jobId,
			runId: message.runId,
			try: message.try,
			base: row.base,
			candidate: row.candidate,
			rulebookVersion: row.rulebook_version,
			rulebookDigest: row.rulebook_digest,
			attempt: row.attempt,
			checks: this.ledger.results(row.proposal_id, row.attempt),
			main: row.candidate,
			recovered,
		};
		const landedChecks = unrecordableLanding() ? [] : decisionChecks;
		const valid = validateDecision({ type: "Decision", version: 1, proposalId: row.proposal_id, state: "landed", checks: landedChecks, main: row.candidate });
		if (!valid.ok) return { ok: false, reason: `the landing cannot be recorded: ${valid.error.message}`, decisionChecks };
		try {
			canonicalJson(record);
		} catch (error) {
			return { ok: false, reason: `the landing cannot be recorded: ${error.message}`, decisionChecks };
		}
		return { ok: true, record, decisionChecks: landedChecks };
	}

	/** The audit record and `landed`, in one transaction. `main` is already the candidate here. */
	#recordLanded(row, landing) {
		if (!landing.ok) throw new Error(`main is the candidate of ${row.proposal_id}, but ${landing.reason}`);
		this.ledger.move(row.proposal_id, "landing", "landed", { landed: landing.record, decisionChecks: landing.decisionChecks });
		return "landed";
	}

	// ---- recovery ------------------------------------------------------------------------------------------------

	/**
	 * In a shared ledger, end what a dead owner left: clean up its checks and record it `stale`. Its owner's lock is
	 * taken meanwhile, so a live owner is never touched and only one gate does it.
	 */
	async #recoverShared() {
		for (const { proposal_id: id } of this.ledger.nonFinal()) {
			if (id === this.owns) continue;
			let release;
			try {
				release = lockLedger(ownerDir(this.dir, id));
			} catch (error) {
				if (error instanceof LedgerBusy) continue;
				throw error;
			}
			try {
				const row = this.ledger.get(id);
				if (isFinal(machine, row.state)) continue;
				if (row.attempt > 0) await this.#cleanup(row);
				this.ledger.move(id, row.state, "stale", { reason: "the landing ended before it was decided" });
			} finally {
				rmSync(ownerDir(this.dir, id), { recursive: true, force: true });
				release();
			}
		}
	}

	/** Each non-final proposal's recovery move, from the ledger's record alone. */
	async #recover() {
		if (this.owns !== undefined) return this.#recoverShared();
		for (const row of this.ledger.nonFinal()) {
			if (row.state === "checking") {
				if (row.attempt > 0) {
					await this.#cleanup(row);
					if (!this.ledger.hasCleaned(row.proposal_id, row.attempt)) this.ledger.note(row.proposal_id, "cleaned", { attempt: row.attempt, runner: row.attempt_runner });
				}
				const stale = this.#staleness(row);
				// Otherwise it stays `checking` and `run` checks it again.
				if (stale !== null) this.ledger.move(row.proposal_id, "checking", "stale", { reason: stale });
			} else if (row.state === "landing") {
				await this.#settleLanding(row, { retry: true });
			}
			// `received` and `passed` left nothing behind; `run` goes on from them.
		}
	}

	// ---- rule changes and reverts --------------------------------------------------------------------------------

	#verifyOperator(token) {
		const file = this.operatorTokenHashFile;
		if (typeof file !== "string" || file === "") throw new GateError("credential", "no operator credential is configured (operatorTokenHashFile)");
		let real;
		let stored;
		try {
			real = realpathSync(file);
			stored = readFileSync(real, "utf8").trim().toLowerCase();
		} catch (error) {
			throw new GateError("credential", `the operator credential file cannot be read: ${error.message}`);
		}
		if (real.startsWith(realpathSync(this.repo) + sep)) throw new GateError("credential", "the operator credential file must be outside the governed repository");
		if (!/^[0-9a-f]{64}$/.test(stored)) throw new GateError("credential", "the operator credential file must hold one SHA-256 in hex");
		if (typeof token !== "string" || token === "") throw new GateError("credential", "an operator token is required");
		if (!timingSafeEqual(Buffer.from(hashToken(token), "hex"), Buffer.from(stored, "hex"))) throw new GateError("credential", "the operator token does not match; check that CRETE_OWNER_KEY_COMMAND returns the key registered by owner init, or ask the owner");
	}

	/**
	 * Build the revert of a landed proposal as a new Proposal: a new commit on top of `main` whose tree undoes that
	 * proposal's change (exactly its base's tree when `main` is still its candidate). `main` never moves backward; the
	 * revert lands, like anything else, through submit and run. The commit is kept on `refs/crete/reverts/<id>`.
	 *
	 * Asked again while its last revert is still open (not submitted, or not final) on the same `main`, it returns that
	 * same Proposal. Once a revert of the proposal has landed, it refuses.
	 * @param {string} landedProposalId
	 * @returns {object} a Proposal
	 */
	proposeRevert(landedProposalId) {
		const row = this.ledger.get(landedProposalId);
		if (row === undefined || row.state !== "landed") throw new GateError("not_landed", `${landedProposalId} has not landed`);
		if (row.kind === "rule-change") throw new GateError("revert", "a rule change is undone by a new rule change from the operator");
		const built = this.ledger.revertsOf(landedProposalId);
		for (const revert of built) {
			if (this.ledger.get(revert.proposal_id)?.state === "landed") throw new GateError("revert", `the revert of ${landedProposalId} already landed (${revert.proposal_id})`);
		}
		const main = git.readMain(this.repo);
		const last = built.at(-1);
		if (last !== undefined) {
			const open = this.ledger.get(last.proposal_id);
			const message = JSON.parse(last.message);
			if ((open === undefined || !isFinal(machine, open.state)) && message.base === main) return message;
		}
		const tree = main === row.candidate ? git.treeOf(this.repo, row.base) : git.applyChange(this.repo, row.candidate, row.base, main);
		if (tree === null) throw new GateError("revert", `the revert of ${landedProposalId} conflicts with what landed since`);
		if (tree === git.treeOf(this.repo, main)) throw new GateError("revert", `nothing to revert: main already has the tree before ${landedProposalId}`);
		const rulebook = this.#rulebookAt(main);
		if (!rulebook.ok) throw new GateError("revert", `the rulebook on main cannot be used: ${rulebook.error}`);
		const n = built.length + 1;
		// The number makes each revert commit distinct, even when two are built on the same main within one second.
		const commit = git.commitTree(this.repo, tree, main, `Revert ${landedProposalId} (revert ${n})\n\nRestores the tree from before ${landedProposalId} (base ${row.base}, candidate ${row.candidate}).\n`);
		const body = landedProposalId.slice("proposal-".length);
		const short = (prefix) => {
			const id = `${prefix}-revert-${body}`;
			return id.length <= 56 ? id : `${prefix}-revert-${createHash("sha256").update(body).digest("hex").slice(0, 16)}`;
		};
		const proposalId = `${short("proposal")}-${n}`;
		const message = { type: "Proposal", version: 1, proposalId, jobId: short("job"), runId: short("run"), try: 1, base: main, candidate: commit, rulebookVersion: rulebook.value.version };
		git.setPrivateRef(this.repo, `refs/crete/reverts/${proposalId}`, commit);
		this.ledger.recordRevert({ candidate: commit, proposalId, revertsProposalId: landedProposalId, revertedBase: row.base, message });
		return message;
	}

	// ---- inspection ----------------------------------------------------------------------------------------------

	/** Audit rows (of one proposal, or all). */
	audit(proposalId) {
		return this.ledger.audit(proposalId);
	}

	/** The check results of a proposal's latest attempt. */
	results(proposalId) {
		const row = this.ledger.get(proposalId);
		return row === undefined ? [] : this.ledger.results(proposalId, row.attempt);
	}
}
