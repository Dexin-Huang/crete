// Node 22 (the oldest Node this package supports) prints `ExperimentalWarning: SQLite is an experimental feature` on
// stderr once per process that loads node:sqlite. The command line's stderr is JSON lines only, so that one warning is
// dropped; every other warning still goes to the listeners Node had (its own printer). Called first by cli.mjs: the
// warning is emitted on a later tick than the import that causes it.

/** Drop node:sqlite's experimental warning in this process; leave every other warning as it was. */
export function dropSqliteWarning() {
	const printers = process.listeners("warning");
	process.removeAllListeners("warning");
	process.on("warning", (warning) => {
		if (warning?.name === "ExperimentalWarning" && /\bSQLite\b/.test(String(warning.message))) return;
		for (const print of printers) print(warning);
	});
}
