#!/usr/bin/env node
// Clone-based workspaces for any repository. Run from its main checkout.
// crete-workspace add <branch> | land <branch> [--owner | -- <command>] | drop <branch>
// State lives in CRETE_HOME (default ~/.crete-next); CRETE_WORKSPACES overrides the clone directory.
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { linkInstalled } from "@crete/gate/installed";

const home = process.env.CRETE_HOME ?? join(homedir(), ".crete-next");

const git = (dir, ...args) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }).trim();
const fail = (message) => {
	throw new Error(message);
};

// Git runs this before any ref moves. `main` of a governed repository moves only by `land`, which says so, or to a
// commit its remote's main already holds (a pull). It stops accidents, not a hostile process of the same user.
const HOOK = `#!/bin/sh
# Written by crete-workspace: main moves only through Crete's gate.
[ "$1" = prepared ] && [ -z "$CRETE_LANDING" ] || exit 0
while read -r old new ref; do
	[ "$ref" = refs/heads/main ] || continue
	# Git's housekeeping rewrites a ref to its own value and drops the spare copy, which it reports as a deletion.
	case "$new" in *[!0]*) ;; *) continue ;; esac
	[ "$new" = "$(git rev-parse -q --verify refs/heads/main)" ] && continue
	git merge-base --is-ancestor "$new" refs/remotes/origin/main 2>/dev/null && continue
	echo "main moves only through Crete's gate: commit in a workspace (crete-workspace add <branch>), then crete-workspace land <branch>" >&2
	exit 1
done
`;

/** Close every way to move `main` but the gate's in a governed checkout; a hook someone else wrote is left, and named. */
function closeSideDoor(repo) {
	const file = resolve(repo, git(repo, "rev-parse", "--git-path", "hooks/reference-transaction"));
	const found = existsSync(file) ? readFileSync(file, "utf8") : undefined;
	if (found === HOOK) return;
	if (found !== undefined && !found.includes("# Written by crete-workspace")) return console.error(`${file} is not Crete's: main can still be moved without the gate`);
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, HOOK);
	chmodSync(file, 0o755);
}

/** How long `land` waits for other landings before it gives up. */
const LAND_WAIT_MS = 10 * 60_000;
const gateModule = () =>
	import("@crete/gate").catch((error) =>
		fail(`Crete's gate could not load (${error.message}): run npm ci --no-audit --no-fund in the pinned Crete kit clone`),
	);

/**
 * Bring `base` (main) into `branch`, which lacks it, with a merge commit in the workspace `dir`; fails, naming why,
 * unless the repository has a table and the two sides changed different pieces since they parted.
 */
async function joinMain({ dir, branch, base }) {
	const byHand = "in the workspace, git pull --no-rebase origin main, then land (the gate must run on what lands)";
	git(dir, "fetch", "-q", "origin", "main");
	const settle = (names) => fail(`${branch} and main both changed ${names.join(", ")}: in the workspace, git pull --no-rebase origin main, settle them, then land`);
	const { touchedPieces, RULEBOOK_PATH } = await gateModule();
	const fork = git(dir, "merge-base", base, branch);
	const [theirPaths, ourPaths] = [base, branch].map((tip) => git(dir, "diff", "--name-only", "--no-renames", "-z", fork, tip).split("\0").filter(Boolean));
	const rules = ["structure.json", RULEBOOK_PATH].filter((path) => theirPaths.includes(path) && ourPaths.includes(path));
	if (rules.length > 0) settle(rules);
	// The table of the merge is the table of whichever side changed it: it says whose each changed file is.
	const table = spawnSync("git", ["-C", dir, "show", `${ourPaths.includes("structure.json") ? branch : base}:structure.json`], { encoding: "utf8" });
	if (table.status !== 0) fail(`${branch} does not contain main: ${byHand}`);
	const [theirs, ours] = [theirPaths, ourPaths].map((paths) => touchedPieces(table.stdout, paths));
	const unread = [theirs, ours].find((side) => !side.ok);
	if (unread) fail(`${branch} does not contain main, and the table does not say which pieces changed (${unread.error}): ${byHand}`);
	const both = [...ours.value].filter((piece) => theirs.value.has(piece));
	if (both.length > 0) settle(both);
	const merged = spawnSync("git", ["-C", dir, "merge", "-q", "--no-ff", "-m", `Merge main into ${branch}`, base], { encoding: "utf8" });
	if (merged.status !== 0) {
		spawnSync("git", ["-C", dir, "merge", "--abort"], { stdio: "ignore" });
		fail(`main could not be merged into ${branch}:\n${(merged.stderr || merged.stdout).trim()}\n${byHand}`);
	}
}

/** A protocol id body from a branch name: `job/One_two` -> `job-one-two`. */
const idBody = (branch) => branch.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/, "") || "work";

const shellWord = value => "'" + value.replaceAll("'", "'\\''") + "'";

function checkCount(output) {
	const counts = [...output.matchAll(/^(?:#|ℹ) tests (\d+)$/gm)];
	const rust = [...output.matchAll(/^running (\d+) tests?$/gm)];
	if (counts.length || rust.length) {
		const count = [...counts, ...rust].reduce((sum, match) => sum + Number(match[1]), 0);
		return `${count} ${count === 1 ? "test" : "tests"}`;
	}
	const files = /^Structure: (\d+) files checked$/m.exec(output);
	if (files) return `${files[1]} files checked`;
	const definitions = /^test definitions in changed files: (\d+)/m.exec(output);
	if (definitions) return `${definitions[1]} definitions in changed files`;
	return "count not reported";
}

const hashFile = () => process.env.CRETE_OPERATOR_HASH ?? join(home, "gate", "operator.sha256");

function ownerKey() {
	if (process.env.CRETE_OWNER_KEY_COMMAND !== undefined) {
		if (!process.env.CRETE_OWNER_KEY_COMMAND.trim()) fail("CRETE_OWNER_KEY_COMMAND is empty; set a command that returns a non-empty key");
		const read = spawnSync(process.env.CRETE_OWNER_KEY_COMMAND, { shell: true, encoding: "utf8", timeout: 30000 });
		if (read.status !== 0 || !read.stdout.trim()) fail("CRETE_OWNER_KEY_COMMAND failed or returned an empty key; fix the command and retry (its output is withheld)");
		return read.stdout.trim();
	}
	if (process.env.GATE_OPERATOR_TOKEN) return process.env.GATE_OPERATOR_TOKEN;
	if (process.platform !== "darwin") fail("set CRETE_OWNER_KEY_COMMAND to a command whose stdout is the owner key; run crete-workspace owner init to create one");
	const read = spawnSync("security", ["find-generic-password", "-s", "crete-gate-operator", "-w"], { encoding: "utf8" });
	if (read.status !== 0 || !read.stdout.trim()) fail("no owner key from Keychain (crete-gate-operator); run crete-workspace owner init or set CRETE_OWNER_KEY_COMMAND");
	return read.stdout.trim();
}

function ownerInit(keyPath) {
	const file = hashFile();
	if (existsSync(file)) fail(`owner already initialized at ${file}; use the existing key (CRETE_OWNER_KEY_COMMAND), do not initialize again`);
	mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
	let key;
	if (keyPath !== undefined) {
		const keyFile = resolve(keyPath);
		key = randomBytes(32).toString("hex");
		writeFileSync(keyFile, key + "\n", { flag: "wx", mode: 0o600 });
		console.log(`export CRETE_OWNER_KEY_COMMAND=${shellWord(`cat ${shellWord(keyFile)}`)}`);
	} else if (process.env.CRETE_OWNER_KEY_COMMAND !== undefined) {
		key = ownerKey();
	} else {
		key = randomBytes(32).toString("hex");
		if (process.platform === "darwin") {
			const saved = spawnSync("security", ["add-generic-password", "-a", "crete-owner", "-s", "crete-gate-operator", "-w", key], { encoding: "utf8" });
			if (saved.status !== 0) fail("could not store owner key in Keychain; if a key already exists, set CRETE_OWNER_KEY_COMMAND to read it and retry (output withheld)");
		} else {
			const keyFile = join(home, "gate", "owner.key");
			writeFileSync(keyFile, key + "\n", { flag: "wx", mode: 0o600 });
			console.log(`Set CRETE_OWNER_KEY_COMMAND='cat "$CRETE_HOME/gate/owner.key"' with CRETE_HOME set to your state directory. Keep the key outside agent jobs.`);
		}
	}
	writeFileSync(file, createHash("sha256").update(key, "utf8").digest("hex") + "\n", { flag: "wx", mode: 0o600 });
	console.log(`owner initialized: ${file}; key not displayed`);
}

/**
 * Check `branch` of the workspace clone `dir` against main's rulebook with Crete's gate; fails unless it landed there.
 * Returns null, having done nothing, while another landing holds the gate.
 */
async function gateLand({ dir, branch, base, ledger, owner, bootstrap }) {
	const { Gate, parseRulebook, RULEBOOK_PATH, deriveStructureChecks } = await gateModule();
	const rulebook = parseRulebook(git(dir, "show", `${bootstrap ? branch : base}:${RULEBOOK_PATH}`));
	if (!rulebook.ok) fail(`rulebook is invalid: ${rulebook.error}; fix it in the workspace and commit before retrying`);
	const tableText = rulebook.value.structureChecks ? git(dir, "show", `${branch}:structure.json`) : undefined;
	const derived = tableText !== undefined ? deriveStructureChecks(rulebook.value, git(dir, "show", `${bootstrap ? branch : base}:structure.json`),
		git(dir, "diff", "--name-only", "--no-renames", base, branch).split("\n").filter(Boolean).map(path => ({ path })), tableText) : rulebook;
	const specs = derived.ok ? derived.value.checks : [];
	const label = check => {
		const name = specs.find(spec => spec.name === check.name)?.station ?? check.name;
		return specs.filter(spec => (spec.station ?? spec.name) === name).length > 1 ? `${name} (${check.name})` : name;
	};
	// The gate governs the clone: its main is the base, its branch the candidate. The clone has the branch checked out,
	// so moving its main disturbs no working tree.
	git(dir, "update-ref", "refs/heads/main", base);
	const body = `${idBody(branch)}-${Date.now().toString(36)}`;
	const proposalId = `proposal-${body}`;
	mkdirSync(ledger, { recursive: true });
	const operatorTokenHashFile = hashFile();
	if (owner && !existsSync(operatorTokenHashFile)) fail("owner is not initialized; run crete-workspace owner init with the intended CRETE_HOME before land --owner");
	let gate;
	try {
		gate = await Gate.open({ dir: ledger, repo: dir, operatorTokenHashFile });
	} catch (error) {
		if (error?.code === "busy") return null;
		throw error;
	}
	let reply;
	let results;
	try {
		const proposal = { type: "Proposal", version: 1, proposalId, jobId: `job-${body}`, runId: `run-${body}`, try: 1, base, candidate: git(dir, "rev-parse", branch), rulebookVersion: rulebook.value.version };
		reply = owner ? gate.submitRuleChange(proposal, ownerKey()) : gate.submit(proposal);
		if (!reply.decision) reply = (await gate.run()).find((each) => each.proposalId === proposalId) ?? gate.getDecision({ type: "GetDecision", version: 1, proposalId });
		results = gate.results(proposalId);
	} finally {
		gate.close();
	}
	const decision = reply.decision;
	const audit = `node ${shellWord(fileURLToPath(import.meta.resolve("@crete/gate/cli")))} audit --dir ${shellWord(ledger)} --proposal ${proposalId}`;
	if (decision?.state !== "landed") {
		const checks = (decision?.checks ?? []).map((check) => `  ${label(check)}: ${check.result}${check.required ? "" : " (optional)"}`).join("\n");
		const reason = decision?.reason?.replace("<branch>", shellWord(branch));
		const retry = reason?.includes("this changes the rules") ? "" : "fix the finding, commit, and retry land\n";
		let findings = "";
		if (tableText !== undefined && reason?.includes("this changes the rules")) {
			try {
				const table = JSON.parse(tableText);
				const { scan } = await import("@crete/structure/scan");
				findings = scan(dir, table).problems.join("\n");
			} catch (error) {
				findings = error instanceof SyntaxError ? "structure.json: invalid JSON" : `structure scan: ${error.message}`;
			}
		}
		fail(`the gate did not land ${branch}: ${decision?.state ?? reply.state}${reason ? ` (${reason})` : ""}\n${checks}\n${findings}\n${(results ?? []).filter(check => check.result !== "passed").map(check => check.output).join("\n")}\n${retry}audit: ${audit}`);
	}
	return { results, audit, head: decision.main, table: tableText === undefined ? undefined : JSON.parse(tableText), specs, label };
}

function recordMapResults(repo, evidence) {
	if (!evidence?.table) return;
	const store = join(resolve(repo, git(repo, "rev-parse", "--git-common-dir")), "crete/checks.json");
	const saved = existsSync(store) ? JSON.parse(readFileSync(store, "utf8")) : {};
	for (const check of evidence.results) {
		const spec = evidence.specs.find(spec => spec.name === check.name);
		const name = spec?.station;
		// A check row's command, or the own check a runtime row declares: stored under the row's name either way.
		const row = evidence.table.pieces[name];
		if (!name || (row?.command ?? row?.check?.command) !== spec.run[2]) continue;
		saved[name] = { command: spec.run[2], result: check.result, exitCode: check.exitCode,
			head: evidence.head, at: Date.now(), tail: check.output };
	}
	mkdirSync(dirname(store), { recursive: true });
	writeFileSync(store + ".tmp", JSON.stringify(saved, null, 2) + "\n");
	renameSync(store + ".tmp", store);
}

async function main([verb, branch, ...rest]) {
	if (verb === "owner" && branch === "init" && (rest.length === 0 || (rest.length === 2 && rest[0] === "--key-file" && rest[1]))) return ownerInit(rest[1]);
	if (!["add", "land", "drop"].includes(verb) || !branch) fail("usage: crete-workspace add <branch> | land <branch> [--owner | -- <gate command>] | drop <branch> | owner init [--key-file <path>]");
	const repo = git(process.cwd(), "rev-parse", "--show-toplevel");
	const root = join(process.env.CRETE_WORKSPACES ?? join(home, "workspaces"), basename(repo));
	const dir = join(root, branch);
	/** Whether `ancestor` is in `ref`'s history in `where`; a commit `where` does not have is not. */
	const contains = (where, ref, ancestor) => spawnSync("git", ["-C", where, "merge-base", "--is-ancestor", ancestor, ref], { stdio: "ignore" }).status === 0;

	if (verb === "add") {
		if (git(repo, "branch", "--show-current") !== "main") fail(`${repo} is not on main`);
		if (existsSync(join(repo, ".crete/rulebook.json"))) closeSideDoor(repo);
		mkdirSync(dirname(dir), { recursive: true });
		git(repo, "clone", "-q", "--branch", "main", repo, dir);
		git(dir, "checkout", "-q", "-b", branch);
		if (existsSync(join(repo, "node_modules"))) linkInstalled(join(repo, "node_modules"), join(dir, "node_modules"));
		console.log(dir);
		return;
	}

	/** What removing the workspace would lose: uncommitted and untracked files (the node_modules link aside), and commits only another of its branches holds. */
	const refuseLoss = (when) => {
		if (git(dir, "branch", "--show-current") !== branch) fail(`${dir} is not on ${branch}`);
		const files = git(dir, "status", "--porcelain").split("\n").filter((line) => line && line !== "?? node_modules/");
		if (files.length > 0) fail(`${dir} holds uncommitted or untracked files${when}:\n${files.join("\n")}`);
		const stray = git(dir, "for-each-ref", "--format=%(refname:short)", "refs/heads").split("\n").filter((other) => other !== branch && !contains(dir, branch, other));
		if (stray.length > 0) fail(`${dir} has commits on ${stray.join(", ")} that ${branch} does not contain`);
	};
	const remove = () => {
		rmSync(dir, { recursive: true });
		// The folders a branch name with slashes made, and the repository's own, once empty.
		for (let up = dirname(dir); up.startsWith(root); up = dirname(up)) {
			try {
				rmdirSync(up);
			} catch {
				break;
			}
		}
	};

	if (verb === "land") {
		const owner = rest[0] === "--owner";
		const gate = rest[0] === "--" ? rest.slice(1) : [];
		if (git(repo, "branch", "--show-current") !== "main") fail(`${repo} is not on main`);
		// One turn: the branch on the main of this moment, through the gate, onto main. Another turn follows when
		// another landing holds the gate, or moved main while this one's checks ran.
		const deadline = Date.now() + LAND_WAIT_MS;
		for (;;) {
			const base = git(repo, "rev-parse", "main");
			const governed = spawnSync("git", ["-C", repo, "cat-file", "-e", `${base}:.crete/rulebook.json`], { stdio: "ignore" }).status === 0;
			const installsRules = !governed && spawnSync("git", ["-C", dir, "cat-file", "-e", `${branch}:.crete/rulebook.json`], { stdio: "ignore" }).status === 0;
			if (installsRules && !owner) fail("installing the first rulebook is the owner's act: run crete-workspace owner init, then land <branch> --owner");
			if (governed && gate.length > 0) fail(`${basename(repo)} is governed by its rulebook: land without a command, and Crete's gate checks the branch`);
			if (!governed && !owner && gate.length === 0) fail("land runs a gate first: crete-workspace land <branch> -- <command> (or commit .crete/rulebook.json in the workspace and land --owner)");
			refuseLoss("");
			if (!contains(dir, branch, base)) await joinMain({ dir, branch, base });
			// The final fast-forward fails on uncommitted edits in the checkout to a file the branch changes, and a gate
			// that already recorded a landing will not take the same commit again: refuse before the gate, not after it.
			const touched = git(dir, "diff", "--name-only", `${base}..${branch}`).split("\n").filter(Boolean);
			const blocking = touched.length ? git(repo, "status", "--porcelain", "--", ...touched) : "";
			if (blocking) fail(`the checkout has uncommitted edits to files ${branch} changes; commit or move them first:\n${blocking}`);
			let evidence;
			if (governed || owner) evidence = await gateLand({ dir, branch, base, ledger: join(root, ".gate"), owner, bootstrap: !governed });
			else if (spawnSync(gate[0], gate.slice(1), { cwd: dir, stdio: "inherit" }).status !== 0) fail("the gate failed: nothing landed");
			const waited = evidence === null;
			if (!waited) refuseLoss(" after the gate");
			if (!waited && git(repo, "rev-parse", "main") === base) {
				git(repo, "fetch", "-q", dir, branch);
				execFileSync("git", ["-C", repo, "merge", "-q", "--ff-only", "FETCH_HEAD"], { stdio: ["ignore", "ignore", "inherit"], env: { ...process.env, CRETE_LANDING: "1" } });
				if (governed || owner) closeSideDoor(repo);
				recordMapResults(repo, evidence);
				remove();
				if (evidence) {
					for (const check of evidence.results) console.log(`${evidence.label(check)}: ${check.result} (${checkCount(check.output)})`);
					console.log(`landed ${evidence.head}`);
					console.log(`audit: ${evidence.audit}`);
				} else {
					const head = git(repo, "rev-parse", "main");
					console.log(`command: passed (count not reported)\nlanded ${head}\naudit: git show --stat ${head}`);
				}
				return;
			}
			if (Date.now() > deadline) fail(`${branch} did not land in ${LAND_WAIT_MS / 60_000} minutes: ${waited ? "another landing holds the gate" : "main kept moving while its checks ran"}; the work is kept, land again`);
			if (waited) await new Promise((resolve) => setTimeout(resolve, 500));
		}
	}
	refuseLoss("");
	const tip = git(dir, "rev-parse", "HEAD");
	const kept = !contains(repo, "main", tip);
	if (kept) git(repo, "fetch", "-q", dir, `refs/heads/${branch}:refs/tags/kept/${branch}`);
	remove();
	console.log(kept ? `kept tag kept/${branch} at ${tip}` : `dropped ${branch}; ${tip} is already on main`);
}

try {
	await main(process.argv.slice(2));
} catch (error) {
	console.error(error.message);
	process.exit(1);
}
