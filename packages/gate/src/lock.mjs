// One live owner per ledger.
//
// The owner holds an exclusive SQLite transaction on `<dir>/gate.lock` for as long as the ledger is open. SQLite takes
// it with an operating-system file lock, which the kernel releases when the process ends, also by SIGKILL. There is no
// process id to read, compare or take over. A second open in the same process is refused by the set of directories
// this process holds. The gate depends only on @crete/protocol.
import { mkdirSync, realpathSync } from "node:fs";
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
