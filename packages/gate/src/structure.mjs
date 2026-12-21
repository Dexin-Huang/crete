import { RULEBOOK_PATH, STATION_CHECK_KINDS } from "./rulebook.mjs";

const isCheck = row => STATION_CHECK_KINDS.includes(row.kind);
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);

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
		const folder = path === "**" ? "" : path.endsWith("/**") ? path.slice(0, -3) : undefined;
		if (folder === undefined || (path !== "**" && folder.split("/").some(part => !part || part === "." || part === ".." || /[\\:*?{}\[\]()!]/.test(part)))) return bad(`${name}: paths must name exactly one whole folder subtree (folder/** or ** for the root)`);
		if ([...folders.values()].includes(folder)) return bad(`${folder || "."}: expected one owner, found 2`);
		folders.set(name, folder);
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
		const owners = [...folders].filter(([, folder]) => folder === "" || path.startsWith(folder + "/")).sort((a, b) => b[1].length - a[1].length);
		if (!owners.length) {
			if (!allowUnowned) return bad(`${path}: expected one owner, found 0`);
			unowned.push(path);
			continue;
		}
		touched.add(owners[0][0]);
	}
	const check = (name, station, row) => ({ name, station, guardsTouched: row.guards.some(target => touched.has(target)), run: ["sh", "-c", row.command], required: true, timeoutMs: rulebook.structureChecks.timeoutMs });
	const kinds = rulebook.structureChecks.kinds ?? STATION_CHECK_KINDS;
	const guards = pieces.flatMap(([name, row], index) => name !== structure && kinds.includes(row.kind) && row.guards.some(target => touched.has(target)) ? [check(`structure-${index + 1}`, name, row)] : []);
	const checks = [check("structure", structure, table.pieces[structure]), ...rulebook.checks, ...guards];
	if (new Set(checks.map(check => check.name)).size !== checks.length) return bad("derived check names collide with explicit checks");
	const { structureChecks, ...fixed } = rulebook;
	return { ok: true, value: { ...fixed, checks }, unowned };
}
