// One live owner per ledger.
//
// The owner holds an exclusive SQLite transaction on `<dir>/gate.lock` for as long as the ledger is open. SQLite takes
// it with an operating-system file lock, which the kernel releases when the process ends, also by SIGKILL. There is no
// process id to read, compare or take over. A second open in the same process is refused by the set of directories
// this process holds. The gate depends only on @crete/protocol.
import { mkdirSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

/** The ledger is owned by another live gate. */
export class LedgerBusy extends Error {
	constructor(dir, who) {
		super(`the gate ledger ${dir} is owned by ${who}`);
		this.name = "LedgerBusy";
		this.code = "busy";
	}
}

/**
 * Ledger directories (real paths) held by this process, each with the database whose open transaction IS the lock.
 * The module keeps the database itself: were it reachable only through the caller's release function, a caller that
 * dropped that function would let the garbage collector close the database and release the lock silently.
 */
const held = new Map();

/**
 * Take the ledger's lock, creating the directory. Returns a release function (safe to call twice).
 * @param {string} dir
 * @returns {() => void}
 */
export function lockLedger(dir) {
	mkdirSync(dir, { recursive: true });
	const key = realpathSync(dir);
	if (held.has(key)) throw new LedgerBusy(dir, "another gate in this process");
	const database = new DatabaseSync(join(key, "gate.lock"), { timeout: 0 });
	try {
		database.exec("BEGIN EXCLUSIVE");
	} catch (error) {
		database.close();
		if (/locked|busy/i.test(String(error?.message))) throw new LedgerBusy(dir, "another live process");
		throw error;
	}
	return hold(key, database);
}

/**
 * Share the ledger with other landings, each the owner of its one proposal: a read transaction on `gate.lock`, which
 * keeps a whole-ledger owner out and other sharers in, and `owners/<proposalId>` taken as a ledger of its own is.
 * @param {string} dir
 * @param {string} proposalId
 * @returns {() => void}
 */
export function shareLedger(dir, proposalId) {
	mkdirSync(dir, { recursive: true });
	const key = realpathSync(dir);
	if (held.has(key)) throw new LedgerBusy(dir, "another gate in this process");
	const database = new DatabaseSync(join(key, "gate.lock"), { timeout: 0 });
	try {
		database.exec("BEGIN");
		database.prepare("SELECT count(*) FROM sqlite_schema").get();
	} catch (error) {
		database.close();
		if (/locked|busy/i.test(String(error?.message))) throw new LedgerBusy(dir, "another live process");
		throw error;
	}
	const release = hold(`${key} shared by ${proposalId}`, database);
	try {
		const disown = lockLedger(ownerDir(key, proposalId));
		return () => {
			rmSync(ownerDir(key, proposalId), { recursive: true, force: true });
			disown();
			release();
		};
	} catch (error) {
		release();
		throw error;
	}
}

/** Where the live owner of one proposal of a shared ledger holds its lock. */
export const ownerDir = (dir, proposalId) => join(dir, "owners", proposalId);

function hold(key, database) {
	held.set(key, database);
	let released = false;
	return () => {
		if (released) return;
		released = true;
		held.delete(key);
		try {
			database.exec("ROLLBACK");
		} finally {
			database.close();
		}
	};
}
