import { isTable, joinTable } from "@crete/structure";
import * as git from "./git.mjs";
import { RULEBOOK_PATH, STATION_CHECK_KINDS } from "./rulebook.mjs";

/**
 * The table a commit states, its folders' own rows joined in, as text; null when it has none. Throws, naming the file,
 * when the files do not make one table. With `over`, the table of a merge: a path in `over.paths` is read from `over.commit`.
 */
export function tableAt(repo, commit, over = { paths: [] }) {
	const from = (path) => (over.paths.includes(path) ? over.commit : commit);
	const read = (path) => git.readFile(repo, from(path), path);
	if (read("structure.json") === null) return null;
	const files = new Set([commit, ...(over.commit ? [over.commit] : [])].flatMap((each) => git.filesAt(repo, each)));
	return JSON.stringify(joinTable([...files].filter((path) => isTable(path) && read(path) !== null), read));
}

const isCheck = row => STATION_CHECK_KINDS.includes(row.kind);
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
/** The folder a piece's one path names ("" for the root), or undefined when it is not one whole subtree. */
const folderOf = path => (path === "**" ? "" : path.endsWith("/**") ? path.slice(0, -3) : undefined);
/** The piece whose folder holds `path`, the deepest one; undefined when none does. */
const ownerOf = (folders, path) => [...folders].filter(([, folder]) => folder === "" || path.startsWith(folder + "/")).sort((a, b) => b[1].length - a[1].length)[0]?.[0];

/**
 * The pieces a set of changed paths belongs to, by the table `text`. The table, the rulebook and each plan in
 * `proposals/` belong to no piece and stand under their own paths: two changes to one meet as two changes to one piece do.
 * @param {string} text the table, structure.json
 * @param {string[]} paths
 * @returns {{ ok: true, value: Set<string> } | { ok: false, error: string }}
 */
export function touchedPieces(text, paths) {
	let table;
	try {
		table = JSON.parse(text);
	} catch {
		return { ok: false, error: "structure.json: invalid JSON" };
	}
	if (!object(table) || !object(table.pieces)) return { ok: false, error: "structure.json: expected a pieces map" };
	const folders = new Map();
	for (const [name, row] of Object.entries(table.pieces)) {
		const folder = object(row) && Array.isArray(row.paths) && row.paths.length === 1 && typeof row.paths[0] === "string" ? folderOf(row.paths[0]) : undefined;
		if (folder === undefined) return { ok: false, error: `structure.json: ${name}: paths must name exactly one whole folder subtree` };
		folders.set(name, folder);
	}
	const touched = new Set();
	for (const path of paths) {
		const owner = path === "structure.json" || path === RULEBOOK_PATH || /^proposals\/[^/]+\.json$/.test(path) ? path : ownerOf(folders, path);
		if (owner === undefined) return { ok: false, error: `structure.json: ${path}: expected one owner, found 0` };
		touched.add(owner);
	}
	return { ok: true, value: touched };
}

/** Keep base checks and add candidate guards; neither table can remove the other's obligations. */
export function deriveStructureChecks(rulebook, text, changes, candidateText) {
	if (candidateText === undefined) return select(rulebook, text, changes);
	const base = select(rulebook, text, changes, true);
	if (!base.ok) return base;
	const candidate = select(rulebook, candidateText, changes, true);
	if (!candidate.ok) return candidate;
	const unowned = base.unowned.find(path => candidate.unowned.includes(path));
	if (unowned) return { ok: false, error: `structure.json: ${unowned}: expected one owner, found 0` };
	const checks = [...base.value.checks];
	for (const check of candidate.value.checks) {
		if (!check.station || !check.guardsTouched) continue;
		if (checks.some(prior => prior.station === check.station && prior.run[2] === check.run[2])) continue;
		checks.push({ ...check, name: `candidate-${check.name}` });
	}
	if (new Set(checks.map(check => check.name)).size !== checks.length) return { ok: false, error: 'structure.json: derived check names collide with explicit checks' };
	return { ok: true, value: { ...base.value, checks } };
}

function select(rulebook, text, changes, allowUnowned = false) {
	let table;
	try {
		table = JSON.parse(text);
	} catch {
		return { ok: false, error: "structure.json: invalid JSON" };
	}
	const bad = error => ({ ok: false, error: `structure.json: ${error}` });
	if (!object(table) || !object(table.pieces)) return bad("expected a pieces map");
	const pieces = Object.entries(table.pieces);
	const folders = new Map();
	for (const [name, row] of pieces) {
		if (!object(row) || !["runtime", "check", "harness", "verification"].includes(row.kind)) return bad(`${name}: invalid station kind`);
		if (!Array.isArray(row.paths) || row.paths.length !== 1 || typeof row.paths[0] !== "string") return bad(`${name}: paths must name exactly one whole folder subtree`);
		const path = row.paths[0];
		const folder = folderOf(path);
		if (folder === undefined || (path !== "**" && folder.split("/").some(part => !part || part === "." || part === ".." || /[\\:*?{}\[\]()!]/.test(part)))) return bad(`${name}: paths must name exactly one whole folder subtree (folder/** or ** for the root)`);
		if ([...folders.values()].includes(folder)) return bad(`${folder || "."}: expected one owner, found 2`);
		folders.set(name, folder);
		if (row.check !== undefined) {
			if (row.kind !== "runtime" || row.testOnly) return bad(`${name}: only runtime pieces that are not testOnly declare their own check`);
			if (!object(row.check) || typeof row.check.command !== "string" || !row.check.command.trim()) return bad(`${name}: expected a non-empty check command`);
		}
		if (!isCheck(row)) continue;
		if (typeof row.command !== "string" || !row.command.trim()) return bad(`${name}: expected a non-empty command`);
		if (!Array.isArray(row.guards) || row.guards.some(target => typeof target !== "string" || !Object.hasOwn(table.pieces, target))) return bad(`${name}: invalid guards`);
		if (new Set(row.guards).size !== row.guards.length) return bad(`${name}: duplicate guards`);
	}
	for (const [name, row] of pieces.filter(([, row]) => isCheck(row))) {
		if (row.guards.some(target => isCheck(table.pieces[target]) || table.pieces[target].testOnly)) return bad(`${name}: guards must name runtime pieces`);
	}
	const structure = rulebook.structureChecks.check;
	if (!Object.hasOwn(table.pieces, structure) || !isCheck(table.pieces[structure])) return bad(`${structure}: expected the structure-check station`);
	const touched = new Set();
	const unowned = [];
	for (const path of new Set(changes.flatMap(change => [change.path, ...(change.from === undefined ? [] : [change.from])]))) {
		if (path === "structure.json" || path === RULEBOOK_PATH) continue;
		const owner = ownerOf(folders, path);
		if (owner === undefined) {
			if (!allowUnowned) return bad(`${path}: expected one owner, found 0`);
			unowned.push(path);
			continue;
		}
		touched.add(owner);
	}
	const check = (name, station, command, guardsTouched) => ({ name, station, guardsTouched, run: ["sh", "-c", command], required: true, timeoutMs: rulebook.structureChecks.timeoutMs });
	const kinds = rulebook.structureChecks.kinds ?? STATION_CHECK_KINDS;
	// A guarding station of a selected kind, or a touched piece's own check; `kinds` filters stations only.
	const command = (name, row) => {
		if (row.check !== undefined) return touched.has(name) ? row.check.command : undefined;
		return name !== structure && kinds.includes(row.kind) && row.guards.some(target => touched.has(target)) ? row.command : undefined;
	};
	const selected = pieces.flatMap(([name, row], index) => {
		const run = command(name, row);
		return run === undefined ? [] : [check(`structure-${index + 1}`, name, run, true)];
	});
	const station = table.pieces[structure];
	const checks = [check("structure", structure, station.command, station.guards.some(target => touched.has(target))), ...rulebook.checks, ...selected];
	if (new Set(checks.map(check => check.name)).size !== checks.length) return bad("derived check names collide with explicit checks");
	const { structureChecks, ...fixed } = rulebook;
	return { ok: true, value: { ...fixed, checks }, unowned };
}
