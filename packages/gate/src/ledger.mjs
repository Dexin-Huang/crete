// The gate's ledger: one node:sqlite file, `<dir>/gate.sqlite`, written only by the live owner (see lock.mjs).
//
// Tables:
// - `meta`: the schema version and the ledger's random id (part of every check attempt's key).
// - `proposals`: one row per proposal id: the message as received, its kind, state, reason, check attempt number and
//   the runner of that attempt, the rulebook blob on the base, and times.
// - `checks`: every check result of every attempt (name, required, outcome, protocol result, exit code, duration,
//   truncated output, runner).
// - `decisions`: the Decision of each proposal in a final state, written in the transaction of the final move.
// - `reverts`: the revert commits the gate built, with the landed proposal each one undoes.
// - `audit`: append-only (triggers refuse UPDATE and DELETE): every move, every attempt, cleanup and hold, and the
//   complete landing record.
//
// Every move is checked with @crete/protocol's checkMove against the state read inside the same transaction, and
// written (with its audit row, its check results and, when final, its Decision) in one transaction.
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { canonicalJson, checkMove, isFinal, proposal as machine, validateDecision } from "@crete/protocol";

export const LEDGER_FILE = "gate.sqlite";
const WRITE_TIMEOUT_MS = 30_000;
const SCHEMA_VERSION = "2";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS proposals (
	seq INTEGER PRIMARY KEY AUTOINCREMENT,
	proposal_id TEXT NOT NULL UNIQUE,
	kind TEXT NOT NULL CHECK (kind IN ('ordinary', 'rule-change')),
	message TEXT NOT NULL,
	job_id TEXT NOT NULL,
	run_id TEXT NOT NULL,
	try INTEGER NOT NULL,
	base TEXT NOT NULL,
	candidate TEXT NOT NULL,
	rulebook_version INTEGER NOT NULL,
	state TEXT NOT NULL,
	reason TEXT,
	attempt INTEGER NOT NULL DEFAULT 0,
	attempt_runner TEXT,
	rulebook_digest TEXT,
	received_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL,
	landed_at INTEGER
) STRICT;
CREATE INDEX IF NOT EXISTS proposals_job ON proposals (job_id, state);
CREATE INDEX IF NOT EXISTS proposals_candidate ON proposals (candidate, state);
CREATE UNIQUE INDEX IF NOT EXISTS proposals_landed_job ON proposals (job_id) WHERE state = 'landed';
CREATE UNIQUE INDEX IF NOT EXISTS proposals_landed_candidate ON proposals (candidate) WHERE state = 'landed';
CREATE TRIGGER IF NOT EXISTS proposals_final_update BEFORE UPDATE ON proposals WHEN OLD.state IN ('landed', 'rejected', 'stale')
	BEGIN SELECT RAISE(ABORT, 'a final proposal is final'); END;
CREATE TRIGGER IF NOT EXISTS proposals_no_delete BEFORE DELETE ON proposals BEGIN SELECT RAISE(ABORT, 'proposals are never deleted'); END;
CREATE TABLE IF NOT EXISTS checks (
	proposal_id TEXT NOT NULL,
	attempt INTEGER NOT NULL,
	position INTEGER NOT NULL,
	name TEXT NOT NULL,
	required INTEGER NOT NULL,
	outcome TEXT NOT NULL,
	result TEXT NOT NULL,
	exit_code INTEGER,
	duration_ms INTEGER NOT NULL,
	output TEXT NOT NULL,
	truncated INTEGER NOT NULL,
	runner TEXT NOT NULL,
	detail TEXT NOT NULL,
	PRIMARY KEY (proposal_id, attempt, name)
) STRICT;
CREATE TRIGGER IF NOT EXISTS checks_final_update BEFORE UPDATE ON checks BEGIN SELECT RAISE(ABORT, 'check results are final'); END;
CREATE TRIGGER IF NOT EXISTS checks_final_delete BEFORE DELETE ON checks BEGIN SELECT RAISE(ABORT, 'check results are final'); END;
CREATE TABLE IF NOT EXISTS decisions (proposal_id TEXT PRIMARY KEY, decision TEXT NOT NULL, decided_at INTEGER NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS reverts (
	candidate TEXT PRIMARY KEY,
	proposal_id TEXT NOT NULL UNIQUE,
	reverts_proposal_id TEXT NOT NULL,
	reverted_base TEXT NOT NULL,
	message TEXT NOT NULL,
	built_at INTEGER NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS audit (
	seq INTEGER PRIMARY KEY AUTOINCREMENT,
	at INTEGER NOT NULL,
	proposal_id TEXT,
	event TEXT NOT NULL,
	from_state TEXT,
	to_state TEXT,
	detail TEXT NOT NULL
) STRICT;
CREATE TRIGGER IF NOT EXISTS audit_append_only_update BEFORE UPDATE ON audit BEGIN SELECT RAISE(ABORT, 'the audit table is append-only'); END;
CREATE TRIGGER IF NOT EXISTS audit_append_only_delete BEFORE DELETE ON audit BEGIN SELECT RAISE(ABORT, 'the audit table is append-only'); END;
CREATE TRIGGER IF NOT EXISTS decisions_final_update BEFORE UPDATE ON decisions BEGIN SELECT RAISE(ABORT, 'a decision is final'); END;
CREATE TRIGGER IF NOT EXISTS decisions_final_delete BEFORE DELETE ON decisions BEGIN SELECT RAISE(ABORT, 'a decision is final'); END;
`;

/**
 * @typedef {{ seq: number, proposal_id: string, kind: "ordinary" | "rule-change", message: string, job_id: string,
 *   run_id: string, try: number, base: string, candidate: string, rulebook_version: number, state: string,
 *   reason: string | null, attempt: number, attempt_runner: string | null, rulebook_digest: string | null,
 *   received_at: number, updated_at: number, landed_at: number | null }} ProposalRow
 * @typedef {{ name: string, required: boolean, outcome: string, result: "passed" | "failed" | "not-run",
 *   exitCode: number | null, durationMs: number, output: string, truncated: boolean, runner: string, detail: string }} CheckRecord
 */

export class Ledger {
	/** @param {DatabaseSync} db @param {() => number} now */
	constructor(db, now) {
		this.db = db;
		this.now = now;
		this.id = db.prepare("SELECT value FROM meta WHERE key = 'ledger_id'").get().value;
	}

	/**
	 * Open (creating) the ledger in `dir`. The caller must hold the ledger's lock.
	 * @param {string} dir
	 * @param {() => number} now
	 */
	static open(dir, now) {
		// Landings that share the ledger write in turn; a write waits for another's transaction.
		const db = new DatabaseSync(join(dir, LEDGER_FILE), { timeout: WRITE_TIMEOUT_MS });
		try {
			db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;");
			db.exec(SCHEMA);
			db.exec("BEGIN IMMEDIATE");
			try {
				const version = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get();
				if (version === undefined) {
					db.prepare("INSERT INTO meta (key, value) VALUES ('schema_version', ?), ('ledger_id', ?)").run(SCHEMA_VERSION, randomBytes(4).toString("hex"));
				} else if (version.value !== SCHEMA_VERSION) {
					throw new Error(`the ledger has schema version ${version.value}; this gate reads ${SCHEMA_VERSION}`);
				}
				db.exec("COMMIT");
			} catch (error) {
				db.exec("ROLLBACK");
				throw error;
			}
			return new Ledger(db, now);
		} catch (error) {
			db.close();
			throw error;
		}
	}

	close() {
		this.db.close();
	}

	/** Run `fn` in one write transaction. */
	transaction(fn) {
		this.db.exec("BEGIN IMMEDIATE");
		try {
			const result = fn();
			this.db.exec("COMMIT");
			return result;
		} catch (error) {
			try {
				this.db.exec("ROLLBACK");
			} catch {
				// The failed statement may have ended it.
			}
			throw error;
		}
	}

	#audit(proposalId, event, from, to, detail) {
		this.db.prepare("INSERT INTO audit (at, proposal_id, event, from_state, to_state, detail) VALUES (?, ?, ?, ?, ?, ?)").run(this.now(), proposalId, event, from, to, canonicalJson(detail));
	}

	/** @returns {ProposalRow | undefined} */
	get(proposalId) {
		const row = this.db.prepare("SELECT * FROM proposals WHERE proposal_id = ?").get(proposalId);
		return row === undefined ? undefined : { ...row };
	}

	/** Proposals not in a final state, in the order received. @returns {ProposalRow[]} */
	nonFinal() {
		const placeholders = machine.final.map(() => "?").join(", ");
		return this.db.prepare(`SELECT * FROM proposals WHERE state NOT IN (${placeholders}) ORDER BY seq`).all(...machine.final).map((row) => ({ ...row }));
	}

	/** The landed proposal with this job id or candidate, if any. */
	landedWith(field, value) {
		if (field !== "job_id" && field !== "candidate") throw new Error(`not a duplicate field: ${field}`);
		return this.db.prepare(`SELECT * FROM proposals WHERE ${field} = ? AND state = 'landed' ORDER BY seq LIMIT 1`).get(value);
	}

	/** How many proposals landed after `since` (milliseconds), not counting gate-built reverts. */
	landingsSince(since) {
		return this.db.prepare("SELECT COUNT(*) AS n FROM proposals WHERE state = 'landed' AND landed_at > ? AND candidate NOT IN (SELECT candidate FROM reverts)").get(since).n;
	}

	/** Record a proposal as `received`. */
	insertReceived(message, kind) {
		this.transaction(() => {
			const now = this.now();
			this.db
				.prepare(
					`INSERT INTO proposals (proposal_id, kind, message, job_id, run_id, try, base, candidate, rulebook_version, state, received_at, updated_at)
					 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				)
				.run(message.proposalId, kind, canonicalJson(message), message.jobId, message.runId, message.try, message.base, message.candidate, message.rulebookVersion, machine.initial, now, now);
			this.#audit(message.proposalId, "received", null, machine.initial, { kind, proposal: message });
		});
	}

	/**
	 * Start check attempt n+1 of a proposal, recording its runner and the rulebook blob, and (from `received`) the move
	 * to `checking`, in one transaction. Returns the attempt number.
	 */
	startAttempt(proposalId, from, { runner, rulebookDigest }) {
		return this.transaction(() => {
			const row = this.#current(proposalId, from);
			if (from !== "checking") this.#check(from, "checking");
			const attempt = row.attempt + 1;
			this.db
				.prepare("UPDATE proposals SET state = 'checking', attempt = ?, attempt_runner = ?, rulebook_digest = ?, updated_at = ? WHERE proposal_id = ?")
				.run(attempt, runner, rulebookDigest, this.now(), proposalId);
			if (from !== "checking") this.#audit(proposalId, "move", from, "checking", { attempt, runner });
			this.#audit(proposalId, "attempt", "checking", "checking", { attempt, runner, rulebookDigest });
			return attempt;
		});
	}

	#current(proposalId, expected) {
		const row = this.get(proposalId);
		if (row === undefined) throw new Error(`no proposal ${proposalId}`);
		if (row.state !== expected) throw new Error(`${proposalId} is ${row.state}, not ${expected}`);
		return row;
	}

	#check(from, to) {
		const checked = checkMove(machine, from, to);
		if (!checked.ok) throw checked.error;
	}

	/**
	 * Move a proposal, with everything that goes with the move, in one transaction.
	 * @param {string} proposalId
	 * @param {string} from
	 * @param {string} to
	 * @param {{ reason?: string, results?: CheckRecord[], decisionChecks?: { name: string, result: string }[],
	 *   landed?: Record<string, unknown>, detail?: Record<string, unknown> }} [options]
	 */
	move(proposalId, from, to, { reason, results, decisionChecks = [], landed, detail = {} } = {}) {
		this.transaction(() => {
			const row = this.#current(proposalId, from);
			this.#check(from, to);
			const now = this.now();
			if (results !== undefined) {
				const insert = this.db.prepare(
					`INSERT INTO checks (proposal_id, attempt, position, name, required, outcome, result, exit_code, duration_ms, output, truncated, runner, detail)
					 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				);
				results.forEach((entry, position) =>
					insert.run(proposalId, row.attempt, position, entry.name, entry.required ? 1 : 0, entry.outcome, entry.result, entry.exitCode, entry.durationMs, entry.output, entry.truncated ? 1 : 0, entry.runner, entry.detail),
				);
			}
			this.db
				.prepare("UPDATE proposals SET state = ?, reason = ?, updated_at = ?, landed_at = ? WHERE proposal_id = ?")
				.run(to, reason ?? null, now, to === "landed" ? now : null, proposalId);
			if (to === "landed") {
				if (landed === undefined) throw new Error("a landing needs its audit record");
				this.#audit(proposalId, "landed", from, to, landed);
			} else {
				this.#audit(proposalId, "move", from, to, { ...detail, ...(reason === undefined ? {} : { reason }) });
			}
			if (isFinal(machine, to)) {
				const decision = {
					type: "Decision",
					version: 1,
					proposalId,
					state: to,
					checks: decisionChecks,
					...(to === "landed" ? { main: row.candidate } : { reason }),
				};
				const valid = validateDecision(decision);
				if (!valid.ok) throw valid.error;
				this.db.prepare("INSERT INTO decisions (proposal_id, decision, decided_at) VALUES (?, ?, ?)").run(proposalId, canonicalJson(decision), now);
			}
		});
	}

	/** Append one audit row that is not a move (a cleanup, a hold, an error). */
	note(proposalId, event, detail) {
		this.transaction(() => this.#audit(proposalId, event, null, null, detail));
	}

	/** The last audit row of a proposal. */
	lastAudit(proposalId) {
		const row = this.db.prepare("SELECT * FROM audit WHERE proposal_id = ? ORDER BY seq DESC LIMIT 1").get(proposalId);
		return row === undefined ? undefined : { ...row, detail: JSON.parse(row.detail) };
	}

	/** The Decision of a proposal in a final state. */
	decision(proposalId) {
		const row = this.db.prepare("SELECT decision FROM decisions WHERE proposal_id = ?").get(proposalId);
		return row === undefined ? undefined : JSON.parse(row.decision);
	}

	/** The check results of one attempt, in order. @returns {CheckRecord[]} */
	results(proposalId, attempt) {
		return this.db
			.prepare("SELECT * FROM checks WHERE proposal_id = ? AND attempt = ? ORDER BY position")
			.all(proposalId, attempt)
			.map((row) => ({
				name: row.name,
				required: row.required === 1,
				outcome: row.outcome,
				result: row.result,
				exitCode: row.exit_code,
				durationMs: row.duration_ms,
				output: row.output,
				truncated: row.truncated === 1,
				runner: row.runner,
				detail: row.detail,
			}));
	}

	/** Every audit row (of one proposal, or all), in order. */
	audit(proposalId) {
		const rows = proposalId === undefined ? this.db.prepare("SELECT * FROM audit ORDER BY seq").all() : this.db.prepare("SELECT * FROM audit WHERE proposal_id = ? ORDER BY seq").all(proposalId);
		return rows.map((row) => ({ ...row, detail: JSON.parse(row.detail) }));
	}

	/** Whether a `cleaned` row is recorded for this attempt. */
	hasCleaned(proposalId, attempt) {
		return this.db.prepare("SELECT 1 FROM audit WHERE proposal_id = ? AND event = 'cleaned' AND json_extract(detail, '$.attempt') = ?").get(proposalId, attempt) !== undefined;
	}

	/** Record a revert commit the gate built, with the Proposal it was given as. */
	recordRevert({ candidate, proposalId, revertsProposalId, revertedBase, message }) {
		this.transaction(() => {
			this.db
				.prepare("INSERT INTO reverts (candidate, proposal_id, reverts_proposal_id, reverted_base, message, built_at) VALUES (?, ?, ?, ?, ?, ?)")
				.run(candidate, proposalId, revertsProposalId, revertedBase, canonicalJson(message), this.now());
			this.#audit(revertsProposalId, "revert-built", null, null, { candidate, proposalId });
		});
	}

	/** The revert the gate built with this candidate, if any. */
	revertOf(candidate) {
		const row = this.db.prepare("SELECT * FROM reverts WHERE candidate = ?").get(candidate);
		return row === undefined ? undefined : { ...row };
	}

	/** The reverts the gate built for a landed proposal, in the order built. */
	revertsOf(proposalId) {
		return this.db
			.prepare("SELECT * FROM reverts WHERE reverts_proposal_id = ? ORDER BY rowid")
			.all(proposalId)
			.map((row) => ({ ...row }));
	}
}

/** How long a reader without the lock waits for a busy ledger. */
const READ_TIMEOUT_MS = 5000;

/**
 * Read a proposal's state, decision, and the reason it waits, from a ledger without owning it (no lock, no recovery,
 * no write). Returns undefined when the ledger or the proposal does not exist.
 * @param {string} dir
 * @param {string} proposalId
 */
export function readRecorded(dir, proposalId) {
	const file = join(dir, LEDGER_FILE);
	if (!existsSync(file)) return undefined;
	const db = new DatabaseSync(file, { readOnly: true, timeout: READ_TIMEOUT_MS });
	try {
		// One read transaction, so the state, its decision and its last audit row come from the same commit.
		db.exec("BEGIN");
		const row = db.prepare("SELECT state FROM proposals WHERE proposal_id = ?").get(proposalId);
		const decision = db.prepare("SELECT decision FROM decisions WHERE proposal_id = ?").get(proposalId);
		const last = db.prepare("SELECT event, detail FROM audit WHERE proposal_id = ? ORDER BY seq DESC LIMIT 1").get(proposalId);
		db.exec("COMMIT");
		if (row === undefined) return undefined;
		const waiting = decision === undefined && (last?.event === "held" || last?.event === "landing-failed");
		return { state: row.state, decision: decision === undefined ? undefined : JSON.parse(decision.decision), reason: waiting ? JSON.parse(last.detail).reason : undefined };
	} finally {
		db.close();
	}
}

/**
 * Read the audit rows (of one proposal, or all) from a ledger without owning it, in order. Empty when the ledger does
 * not exist.
 * @param {string} dir
 * @param {string} [proposalId]
 */
export function readAudit(dir, proposalId) {
	const file = join(dir, LEDGER_FILE);
	if (!existsSync(file)) return [];
	const db = new DatabaseSync(file, { readOnly: true, timeout: READ_TIMEOUT_MS });
	try {
		const rows = proposalId === undefined ? db.prepare("SELECT * FROM audit ORDER BY seq").all() : db.prepare("SELECT * FROM audit WHERE proposal_id = ? ORDER BY seq").all(proposalId);
		return rows.map((row) => ({ seq: row.seq, at: row.at, proposalId: row.proposal_id, event: row.event, from: row.from_state, to: row.to_state, detail: JSON.parse(row.detail) }));
	} finally {
		db.close();
	}
}
