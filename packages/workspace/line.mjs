// The line of landings of one repository. Each place names a branch, its workspace and the commit the gate checks, which
// contains the commit of the place ahead of it: places are checked side by side and reach main in order. A place is
// held with the gate's kernel lock, so a landing that ends in any way leaves the line.
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";

/** How many landings are checked at once: every one runs whole test suites. */
export const LINE_LENGTH = Math.max(2, availableParallelism() >> 1);

export class Line {
	constructor(ledger, lockLedger) {
		this.dir = join(ledger, "line");
		this.lock = lockLedger;
	}

	/** Whether the landing at `place` has left; what a dead one kept is removed. */
	left(place) {
		const dir = join(this.dir, place);
		if (!existsSync(dir)) return true;
		let release;
		try {
			release = this.lock(dir);
		} catch (error) {
			if (error?.code === "busy") return false;
			throw error;
		}
		rmSync(dir, { recursive: true, force: true });
		release();
		return true;
	}

	/** The places taken, first in line first, each `{ place, branch, dir, candidate }`. Call with the turn held. */
	places() {
		if (!existsSync(this.dir)) return [];
		return readdirSync(this.dir).sort().filter((place) => !this.left(place)).map((place) => ({ place, ...JSON.parse(readFileSync(join(this.dir, place, "entry.json"), "utf8")) }));
	}

	/** Take the place behind `last`; returns how to leave it. Call with the turn held. */
	enter(entry, last) {
		const place = String(last === undefined ? 1 : Number(last.place) + 1).padStart(9, "0");
		const dir = join(this.dir, place);
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "entry.json"), JSON.stringify(entry));
		const release = this.lock(dir);
		let gone = false;
		return () => {
			// Once: the number may be another landing's by now.
			if (gone) return;
			gone = true;
			rmSync(dir, { recursive: true, force: true });
			release();
		};
	}
}
