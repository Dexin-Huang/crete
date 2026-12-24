// packages/workspace/workspace.mjs on a throwaway repository: the repository never shows a worktree or a job branch, landing and
// dropping leave no workspace behind, and neither loses work.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// Every git this test runs, itself or through workspace.mjs, ignores the developer's global and system configuration.
Object.assign(process.env, { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" });

const script = fileURLToPath(new URL("./workspace.mjs", import.meta.url));
const git = (dir, ...args) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();
const passes = ["--", process.execPath, "-e", "process.exit(require('node:fs').existsSync('work.txt') ? 0 : 1)"];

function world() {
	const top = mkdtempSync(join(tmpdir(), "workspace-"));
	const repo = join(top, "thing");
	mkdirSync(repo);
	git(repo, "init", "-q", "-b", "main");
	for (const [key, value] of [["user.name", "t"], ["user.email", "t@example.invalid"], ["commit.gpgsign", "false"], ["tag.gpgsign", "false"]]) git(repo, "config", "--local", key, value);
	const commit = (dir, file) => {
		writeFileSync(join(dir, file), `${file}\n`);
		git(dir, "add", file);
		// Tests move main by hand to stand for another landing, so past the hook that refuses it.
		git(dir, "-c", "core.hooksPath=/dev/null", "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "commit", "-q", "-m", file);
		return git(dir, "rev-parse", "HEAD");
	};
	commit(repo, "base.txt");
	const run = (...args) => spawnSync(process.execPath, [script, ...args], { cwd: repo, encoding: "utf8", env: { ...process.env, CRETE_WORKSPACES: undefined, CRETE_HOME: top } });
	const add = (branch) => {
		const added = run("add", branch);
		assert.equal(added.status, 0, added.stderr);
		const dir = added.stdout.trim();
		assert.ok(dir.startsWith(join(top, "workspaces", "thing")), dir);
		return dir;
	};
	/** The repository as rule 9 wants it at every moment: one checkout, on main, no job branch. */
	const single = () => git(repo, "worktree", "list").split("\n").length === 1 && git(repo, "branch", "--format=%(refname:short)") === "main";
	return { top, repo, run, add, commit, single };
}

test("a workspace is a clone outside the repository: the repository shows no worktree and no branch for it", () => {
	const { repo, add, commit, single } = world();
	const dir = add("job/one");
	commit(dir, "work.txt");
	assert.equal(git(dir, "branch", "--show-current"), "job/one");
	assert.ok(!dir.startsWith(repo) && single());
});

test("landing runs the gate in the workspace, moves main to the branch, and removes the workspace", () => {
	const { top, repo, run, add, commit, single } = world();
	const dir = add("job/one");
	const tip = commit(dir, "work.txt");
	const landed = run("land", "job/one", ...passes);
	assert.equal(landed.status, 0, landed.stderr);
	assert.equal(git(repo, "rev-parse", "main"), tip);
	assert.ok(existsSync(join(repo, "work.txt")) && single());
	assert.ok(!existsSync(join(top, "workspaces", "thing")));
});

test("a failing gate lands nothing and keeps the work; a gate is required", () => {
	const { repo, run, add, commit } = world();
	const dir = add("two");
	const tip = commit(dir, "other.txt");
	const before = git(repo, "rev-parse", "main");
	assert.equal(run("land", "two", ...passes).status, 1);
	assert.equal(run("land", "two").status, 1);
	assert.equal(git(repo, "rev-parse", "main"), before);
	assert.equal(git(dir, "rev-parse", "HEAD"), tip);
});

test("a repository with a rulebook lands only through Crete's gate: a failing check keeps the work, a passing one lands", () => {
	const { repo, add, run, commit } = world();
	mkdirSync(join(repo, ".crete"));
	mkdirSync(join(repo, "node_modules/outside"), { recursive: true });
	writeFileSync(join(repo, "node_modules/outside/ok.txt"), "installed\n");
	writeFileSync(join(repo, ".gitignore"), "node_modules/\n");
	git(repo, "add", ".gitignore");
	// The gate's checkout has no node_modules of its own: the check sees the repository's installed packages.
	const check = "const fs = require('node:fs'); const ok = fs.existsSync('work.txt') && fs.existsSync('node_modules/outside/ok.txt'); console.log(ok ? 'work found' : 'no work'); process.exit(ok ? 0 : 1)";
	writeFileSync(join(repo, ".crete/rulebook.json"), JSON.stringify({ version: 1, checks: [{ name: "work", run: [process.execPath, "-e", check], timeoutMs: 60000 }] }));
	git(repo, "add", ".crete");
	commit(repo, "rules.txt");
	const dir = add("governed");
	commit(dir, "other.txt");
	assert.equal(run("land", "governed", ...passes).status, 1, "a governed repository takes no gate command");
	const refused = run("land", "governed");
	assert.equal(refused.status, 1);
	assert.match(refused.stderr, /did not land governed: rejected[\s\S]*work: failed/);
	assert.ok(existsSync(dir));
	const before = git(repo, "rev-parse", "main");
	commit(dir, "work.txt");
	const landed = run("land", "governed");
	assert.equal(landed.status, 0, landed.stderr);
	assert.notEqual(git(repo, "rev-parse", "main"), before);
	assert.ok(existsSync(join(repo, "work.txt")));
	assert.ok(!existsSync(dir));
});

test("a protected path lands only with the owner's key", (t) => {
	const { top, repo, add, run, commit } = world();
	mkdirSync(join(repo, ".crete"));
	writeFileSync(join(repo, ".crete/rulebook.json"), JSON.stringify({ version: 1, checks: [{ name: "any", run: [process.execPath, "-e", "console.log('ran')"], timeoutMs: 60000 }], protected: ["table.txt"] }));
	git(repo, "add", ".crete");
	commit(repo, "rules.txt");
	const hash = join(top, "operator.sha256");
	writeFileSync(hash, createHash("sha256").update("the-owner", "utf8").digest("hex"));
	process.env.CRETE_OPERATOR_HASH = hash;
	t.after(() => {
		delete process.env.CRETE_OPERATOR_HASH;
		delete process.env.GATE_OPERATOR_TOKEN;
	});
	const dir = add("table");
	commit(dir, "table.txt");
	const refusal = run("land", "table");
	assert.match(refusal.stderr, /this changes the rules/);
	assert.match(refusal.stderr, /crete-workspace land 'table' --owner.*owner's key.*ask the owner/);
	assert.doesNotMatch(refusal.stderr, /submitRuleChange|fix the finding, commit/);
	process.env.GATE_OPERATOR_TOKEN = "not-the-owner";
	const wrongKey = run("land", "table", "--owner");
	assert.equal(wrongKey.status, 1);
	assert.match(wrongKey.stderr, /the operator token does not match; check that CRETE_OWNER_KEY_COMMAND returns the key registered by owner init, or ask the owner/);
	assert.ok(!wrongKey.stderr.includes("not-the-owner"));
	assert.ok(existsSync(dir));
	process.env.GATE_OPERATOR_TOKEN = "the-owner";
	const landed = run("land", "table", "--owner");
	assert.equal(landed.status, 0, landed.stderr);
	assert.ok(existsSync(join(repo, "table.txt")));
});

test('protected-file refusal also reports cheap structure findings without running checks', () => {
	const { repo, add, run, commit } = world();
	const row = paths => ({ paths: [paths], kind: 'runtime', consumes: ['request'], produces: ['answer'], imports: { runtime: [], test: [] }, launches: [], external: { runtime: [], test: [] }, readers: ['node'] });
	const table = { version: 1, pieceRoots: [], testPaths: [], contractRoots: ['structure.json'], artifacts: { request: { meaning: 'Input', contract: 'structure.json' }, answer: { meaning: 'Output', contract: 'structure.json' } }, inputs: ['request'], deliverables: ['answer'], exceptions: [], pieces: {
		root: row('**'), service: row('packages/service/**'),
		graph: { ...row('checks/graph/**'), kind: 'check', guards: ['root', 'service'], command: 'echo CHECK-MUST-NOT-RUN; exit 9' },
	} };
	mkdirSync(join(repo, '.crete'));
	mkdirSync(join(repo, 'packages/service'), { recursive: true });
	writeFileSync(join(repo, 'packages/service/index.mjs'), 'export const answer = 42;\n');
	writeFileSync(join(repo, 'structure.json'), JSON.stringify(table));
	writeFileSync(join(repo, '.crete/rulebook.json'), JSON.stringify({ version: 1, checks: [], structureChecks: { check: 'graph', timeoutMs: 60000 }, protected: ['**/package.json'] }));
	git(repo, 'add', '--', 'structure.json', '.crete/rulebook.json', 'packages/service/index.mjs');
	commit(repo, 'rules.txt');
	const before = git(repo, 'rev-parse', 'main');
	const dir = add('new-package');
	mkdirSync(join(dir, 'packages/cli'));
	writeFileSync(join(dir, 'packages/cli/package.json'), '{"name":"cli","type":"module"}\n');
	writeFileSync(join(dir, 'packages/cli/index.mjs'), "import '../service/index.mjs';\n");
	git(dir, 'add', '--', 'packages/cli');
	commit(dir, 'change.txt');
	const refused = run('land', 'new-package');
	assert.equal(refused.status, 1);
	assert.match(refused.stderr, /this changes the rules/);
	assert.match(refused.stderr, /packages\/cli\/index.mjs \(runtime\): import -> service/);
	assert.doesNotMatch(refused.stderr, /CHECK-MUST-NOT-RUN/);
	assert.equal(git(repo, 'rev-parse', 'main'), before);
	writeFileSync(join(dir, 'structure.json'), '{broken');
	git(dir, 'add', '--', 'structure.json');
	commit(dir, 'invalid-table.txt');
	const invalid = run('land', 'new-package');
	assert.equal(invalid.status, 1);
	assert.match(invalid.stderr, /this changes the rules/);
	assert.match(invalid.stderr, /structure.json: invalid JSON/);
	assert.equal(git(repo, 'rev-parse', 'main'), before);
});

test("a branch that does not contain main is refused until main is pulled in: the gate runs on what lands", () => {
	const { repo, run, add, commit, single } = world();
	const dir = add("three");
	commit(dir, "work.txt");
	const moved = commit(repo, "elsewhere.txt");
	assert.equal(run("land", "three", ...passes).status, 1);
	assert.equal(git(repo, "rev-parse", "main"), moved);
	git(dir, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "pull", "-q", "--no-rebase", "--no-edit", "origin", "main");
	assert.equal(run("land", "three", ...passes).status, 0);
	assert.ok(existsSync(join(repo, "work.txt")) && existsSync(join(repo, "elsewhere.txt")) && single());
	assert.ok(!existsSync(dir));
});

/** A governed repository with a table: pieces a and b, each with a check of its own that says it ran. */
function pieces() {
	const made = world();
	const { top, repo, commit } = made;
	for (const dir of [".crete", "a", "b", "checks/graph"]) mkdirSync(join(repo, dir), { recursive: true });
	const table = { pieces: {
		root: { kind: "runtime", paths: ["**"] },
		a: { kind: "runtime", paths: ["a/**"], check: { command: "echo a-own" } },
		b: { kind: "runtime", paths: ["b/**"], check: { command: "echo b-own" } },
		graph: { kind: "check", paths: ["checks/graph/**"], guards: ["a", "b"], command: "test -f structure.json" },
	} };
	writeFileSync(join(repo, "structure.json"), JSON.stringify(table));
	writeFileSync(join(repo, ".crete/rulebook.json"), JSON.stringify({ version: 1, checks: [], structureChecks: { check: "graph", timeoutMs: 60000 } }));
	writeFileSync(join(repo, "checks/graph/keep"), "");
	git(repo, "add", "structure.json", ".crete", "checks");
	commit(repo, "a/value");
	commit(repo, "b/value");
	const hash = join(top, "operator.sha256");
	writeFileSync(hash, createHash("sha256").update("the-owner", "utf8").digest("hex"));
	const env = { ...process.env, CRETE_WORKSPACES: undefined, CRETE_HOME: top, CRETE_OWNER_KEY_COMMAND: undefined, CRETE_OPERATOR_HASH: hash, GATE_OPERATOR_TOKEN: "the-owner" };
	const run = (...args) => spawnSync(process.execPath, [script, ...args], { cwd: repo, encoding: "utf8", env });
	/** The own checks the gate ran for the latest proposal, by their output. */
	const ownChecks = () => {
		const audit = spawnSync(process.execPath, [fileURLToPath(import.meta.resolve("@crete/gate/cli")), "audit", "--dir", join(top, "workspaces/thing/.gate")], { encoding: "utf8" }).stdout;
		const rows = audit.split("\n").filter(Boolean).map((line) => JSON.parse(line));
		return [...new Set(JSON.stringify(rows.filter((row) => row.proposalId === rows.at(-1).proposalId)).match(/[ab]-own/g))].sort();
	};
	return { ...made, run, env, ownChecks, ledger: join(top, "workspaces/thing/.gate") };
}

test("main moved on in another piece: land merges it in, the gate checks the merge, and only the touched piece's check runs", () => {
	const { repo, run, add, commit, single, ownChecks } = pieces();
	const dir = add("in-a");
	commit(dir, "a/work");
	const moved = commit(repo, "b/elsewhere");
	const landed = run("land", "in-a");
	assert.equal(landed.status, 0, landed.stderr);
	assert.deepEqual(git(repo, "rev-list", "--parents", "-1", "main").split(" ").length, 3, "main is the merge of the two");
	assert.equal(git(repo, "rev-parse", "main^1^"), git(repo, "rev-parse", `${moved}^`), "the branch's own commit is kept as it was");
	assert.equal(git(repo, "rev-parse", "main^2"), moved);
	assert.ok(existsSync(join(repo, "a/work")) && existsSync(join(repo, "b/elsewhere")) && single());
	assert.ok(!existsSync(dir));
	assert.deepEqual(ownChecks(), ["a-own"]);
	// The map keeps the own check's result under its piece's name.
	const stored = JSON.parse(readFileSync(join(repo, ".git/crete/checks.json"), "utf8"));
	assert.deepEqual([stored.a?.command, stored.a?.result, stored.b], ["echo a-own", "passed", undefined]);
});

test("main moved on in the same piece, or the table changed on both sides: land refuses, names it, and leaves the branch as it was", () => {
	const { repo, run, add, commit } = pieces();
	const dir = add("in-a");
	const tip = commit(dir, "a/work");
	const moved = commit(repo, "a/elsewhere");
	const refused = run("land", "in-a");
	assert.equal(refused.status, 1);
	assert.match(refused.stderr, /in-a and main both changed a: /);
	assert.equal(git(dir, "rev-parse", "HEAD"), tip);
	assert.equal(git(repo, "rev-parse", "main"), moved);

	const rules = add("rules");
	const table = JSON.parse(git(repo, "show", "main:structure.json"));
	for (const [where, name] of [[rules, "c"], [repo, "d"]]) {
		mkdirSync(join(where, name));
		writeFileSync(join(where, "structure.json"), JSON.stringify({ pieces: { ...table.pieces, [name]: { kind: "runtime", paths: [`${name}/**`] } } }));
		git(where, "add", "structure.json");
		commit(where, `${name}/value`);
	}
	const both = run("land", "rules", "--owner");
	assert.equal(both.status, 1);
	assert.match(both.stderr, /rules and main both changed structure\.json: /);
	assert.ok(existsSync(rules));
});

test("promise: two changes that each add a test to one test part both land; the same test file changed twice is still theirs to settle", () => {
	const { repo, run, add, commit, single } = pieces();
	const dir = add("in-a");
	commit(dir, "a/work");
	commit(dir, "checks/graph/a-test");
	commit(repo, "b/elsewhere");
	commit(repo, "checks/graph/b-test");
	const landed = run("land", "in-a");
	assert.equal(landed.status, 0, landed.stderr);
	assert.ok(["a/work", "b/elsewhere", "checks/graph/a-test", "checks/graph/b-test"].every((path) => existsSync(join(repo, path))) && single());

	const again = add("same-test");
	for (const where of [again, repo]) {
		writeFileSync(join(where, "checks/graph/keep"), where);
		git(where, "add", "checks");
		commit(where, "checks/graph/one");
	}
	const refused = run("land", "same-test");
	assert.equal(refused.status, 1);
	assert.match(refused.stderr, /same-test and main both changed graph: /);
});

test("promise: two agents who each add a part, a folder with its own row, and its plan both land and settle nothing", () => {
	const { repo, run, add, commit, single } = pieces();
	const dirs = ["c", "d"].map((name) => {
		const dir = add(`add-${name}`);
		mkdirSync(join(dir, name));
		writeFileSync(join(dir, name, "part.json"), JSON.stringify({ name, kind: "runtime", check: { command: `test -f ${name}/value` } }));
		mkdirSync(join(dir, "proposals"));
		writeFileSync(join(dir, "proposals", `${name}.json`), "{}");
		git(dir, "add", `${name}/part.json`, "proposals");
		commit(dir, `${name}/value`);
		return dir;
	});
	for (const name of ["c", "d"]) {
		const landed = run("land", `add-${name}`, "--owner");
		assert.equal(landed.status, 0, landed.stderr);
	}
	assert.ok(["c/part.json", "c/value", "d/part.json", "d/value"].every((file) => existsSync(join(repo, file))) && single());
	assert.ok(dirs.every((dir) => !existsSync(dir)));
});

test("landings take turns: land waits while another holds the gate, then lands", async () => {
	const { repo, env, add, commit, ledger } = pieces();
	const dir = add("in-b");
	commit(dir, "b/work");
	// Another landing: the gate's lock is an exclusive SQLite transaction on gate.lock in its ledger.
	mkdirSync(ledger, { recursive: true });
	const held = new DatabaseSync(join(ledger, "gate.lock"), { timeout: 0 });
	held.exec("BEGIN EXCLUSIVE");
	const child = spawn(process.execPath, [script, "land", "in-b"], { cwd: repo, env, stdio: ["ignore", "ignore", "pipe"] });
	let stderr = "";
	child.stderr.on("data", (chunk) => (stderr += chunk));
	const exited = new Promise((resolve) => child.on("exit", resolve));
	await new Promise((resolve) => setTimeout(resolve, 1500));
	assert.equal(child.exitCode, null, `land ended while the gate was held: ${stderr}`);
	assert.ok(!existsSync(join(repo, "b/work")));
	held.exec("ROLLBACK");
	held.close();
	assert.equal(await exited, 0, stderr);
	assert.ok(existsSync(join(repo, "b/work")) && !existsSync(dir));
});

test("promise: landings in different parts at the same moment all land, each checked once", async () => {
	const { repo, env, add, commit, ledger, single } = pieces();
	const names = ["c", "d", "e", "f"];
	for (const name of names) {
		const dir = add(`add-${name}`);
		mkdirSync(join(dir, name));
		writeFileSync(join(dir, name, "part.json"), JSON.stringify({ name, kind: "runtime", check: { command: "sleep 1" } }));
		git(dir, "add", `${name}/part.json`);
		commit(dir, `${name}/value`);
	}
	const ended = await Promise.all(names.map((name) => new Promise((resolve) => {
		const child = spawn(process.execPath, [script, "land", `add-${name}`, "--owner"], { cwd: repo, env, stdio: ["ignore", "ignore", "pipe"] });
		let stderr = "";
		child.stderr.on("data", (chunk) => (stderr += chunk));
		child.on("exit", (code) => resolve({ code, stderr }));
	})));
	assert.deepEqual(ended.map(({ code }) => code), [0, 0, 0, 0], ended.map(({ stderr }) => stderr).join(""));
	assert.ok(names.every((name) => existsSync(join(repo, name, "value"))) && single());
	const gate = new DatabaseSync(join(ledger, "gate.sqlite"), { readOnly: true });
	assert.equal(gate.prepare("SELECT count(*) AS n FROM proposals").get().n, names.length);
	gate.close();
});

/** New parts, each with the check command given, landing one behind the other: `start(name)` resolves once it is in line. */
function inLine(commands) {
	const made = pieces();
	const { top, repo, env, add, commit, ledger } = made;
	const marks = join(top, "marks");
	mkdirSync(marks);
	for (const [name, command] of Object.entries(commands)) {
		const dir = add(`add-${name}`);
		mkdirSync(join(dir, name));
		writeFileSync(join(dir, name, "part.json"), JSON.stringify({ name, kind: "runtime", check: { command: command(marks) } }));
		git(dir, "add", `${name}/part.json`);
		commit(dir, `${name}/value`);
	}
	const until = async (what, seen) => {
		for (const end = Date.now() + 30_000; !seen(); ) {
			assert.ok(Date.now() < end, `never seen: ${what}`);
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
	};
	const start = async (name) => {
		const child = spawn(process.execPath, [script, "land", `add-${name}`, "--owner"], { cwd: repo, env, stdio: ["ignore", "ignore", "pipe"] });
		let stderr = "";
		child.stderr.on("data", (chunk) => (stderr += chunk));
		const ended = new Promise((resolve) => child.on("exit", (code) => resolve({ code, stderr })));
		await until(`${name}'s check`, () => existsSync(join(marks, name)) || child.exitCode !== null);
		return { child, ended };
	};
	const rows = () => {
		const db = new DatabaseSync(join(ledger, "gate.sqlite"), { readOnly: true });
		try {
			return db.prepare("SELECT job_id, state FROM proposals ORDER BY seq").all().map((row) => `${/^job-(?:add-)?([a-z]+)/.exec(row.job_id)[1]} ${row.state}`);
		} finally {
			db.close();
		}
	};
	return { ...made, start, rows };
}
/** A check that says it runs, then waits for another part's to run: it passes only when the two run at the same time. */
const beside = (name, other, then = "exit 0") => (marks) => `touch '${marks}/${name}'; for i in $(seq 200); do test -e '${marks}/${other}' && ${then}; sleep 0.1; done; exit 1`;

test("promise: landings are checked side by side, each on top of the one ahead, and reach main in order", async () => {
	const { repo, start, rows, single } = inLine({ c: beside("c", "d"), d: beside("d", "c") });
	const [c, d] = [await start("c"), await start("d")];
	for (const { code, stderr } of [await c.ended, await d.ended]) assert.equal(code, 0, stderr);
	assert.deepEqual(rows(), ["c landed", "d landed"], "each was checked once");
	const order = git(repo, "log", "--first-parent", "--reverse", "--format=%H", "main", "--", "c/value", "d/value").split("\n");
	assert.ok(order.length > 0 && existsSync(join(repo, "c/value")) && existsSync(join(repo, "d/value")) && single());
});

test("promise: work the gate refused does not reach main with the landing behind it, which is checked again without it", async () => {
	const { repo, start, rows, single } = inLine({ c: beside("c", "d", "exit 7"), d: beside("d", "c") });
	const [c, d] = [await start("c"), await start("d")];
	assert.equal((await c.ended).code, 1);
	const behind = await d.ended;
	assert.equal(behind.code, 0, behind.stderr);
	assert.deepEqual(rows(), ["c rejected", "d stale", "d landed"]);
	assert.ok(!existsSync(join(repo, "c")) && existsSync(join(repo, "d/value")) && single());
	assert.equal(git(repo, "log", "--all", "--format=%s", "main", "--", "c").trim(), "", "main's history does not hold it either");
});

test("promise: a landing killed in line gives up its place, and the next gate ends what it left in the ledger", async () => {
	const { repo, start, run, rows, add, commit } = inLine({ c: (marks) => `touch '${marks}/c'; sleep 60`, d: beside("d", "c") });
	const [c, d] = [await start("c"), await start("d")];
	c.child.kill("SIGKILL");
	const behind = await d.ended;
	assert.equal(behind.code, 0, behind.stderr);
	assert.ok(!existsSync(join(repo, "c")) && existsSync(join(repo, "d/value")));
	commit(add("in-a"), "a/work");
	const next = run("land", "in-a");
	assert.equal(next.status, 0, next.stderr);
	assert.equal(rows()[0], "c stale");
});

test("a landing in the same part as one ahead waits for it, then is told to settle", async () => {
	const { repo, start, env, add, commit } = inLine({ c: (marks) => `touch '${marks}/c'; sleep 2` });
	const c = await start("c");
	const dir = add("other-c");
	mkdirSync(join(dir, "c"));
	writeFileSync(join(dir, "c/part.json"), JSON.stringify({ name: "c", kind: "runtime", does: "another", check: { command: "true" } }));
	git(dir, "add", "c/part.json");
	const tip = commit(dir, "c/more");
	const child = spawn(process.execPath, [script, "land", "other-c", "--owner"], { cwd: repo, env, stdio: ["ignore", "ignore", "pipe"] });
	let stderr = "";
	child.stderr.on("data", (chunk) => (stderr += chunk));
	const code = await new Promise((resolve) => child.on("exit", resolve));
	assert.equal((await c.ended).code, 0);
	assert.equal(code, 1);
	assert.match(stderr, /other-c and main both changed c: /);
	assert.equal(git(dir, "rev-parse", "HEAD"), tip);
});

test("main moved while the checks ran: land starts again on the new main and lands the merge", () => {
	const { top, repo, run, add, commit, single } = pieces();
	// Piece a's check commits to main in piece b, the first time it runs: another landing arriving mid-check.
	const once = join(top, "moved-once");
	const mover = `test -e '${once}' || { touch '${once}' && echo b > '${repo}/b/arrived' && git -C '${repo}' add b/arrived && git -C '${repo}' -c core.hooksPath=/dev/null -c user.name=t -c user.email=t@example.invalid -c commit.gpgsign=false commit -q -m arrived; }`;
	const table = JSON.parse(git(repo, "show", "main:structure.json"));
	table.pieces.a.check.command = mover;
	writeFileSync(join(repo, "structure.json"), JSON.stringify(table));
	git(repo, "add", "structure.json");
	commit(repo, "checks/graph/note");
	const dir = add("in-a");
	commit(dir, "a/work");
	const landed = run("land", "in-a");
	assert.equal(landed.status, 0, landed.stderr);
	assert.ok(existsSync(join(repo, "a/work")) && existsSync(join(repo, "b/arrived")) && single());
	assert.equal(git(repo, "status", "--porcelain"), "");
	assert.ok(!existsSync(dir));
});

test("work is never removed: uncommitted files, a gate's leftovers and commits on another branch all refuse", () => {
	const { repo, run, add, commit } = world();
	const dir = add("four");
	commit(dir, "work.txt");
	const before = git(repo, "rev-parse", "main");
	const litter = ["--", process.execPath, "-e", "require('node:fs').writeFileSync('left-by-gate.txt', '')"];
	assert.equal(run("land", "four", ...litter).status, 1);
	assert.equal(run("drop", "four").status, 1);
	assert.equal(git(repo, "rev-parse", "main"), before);
	assert.ok(existsSync(join(dir, "left-by-gate.txt")));

	const other = add("five");
	git(other, "checkout", "-q", "-b", "aside");
	commit(other, "aside.txt");
	git(other, "checkout", "-q", "five");
	assert.equal(run("drop", "five").status, 1);
	assert.match(run("drop", "five").stderr, /aside/);
	assert.ok(existsSync(other));
});

test("dropping keeps a tip that is not on main as a tag in the repository, and tags nothing for landed work", () => {
	const { repo, run, add, commit, single } = world();
	const dead = add("cand/dead");
	const tip = commit(dead, "work.txt");
	const dropped = run("drop", "cand/dead");
	assert.equal(dropped.status, 0, dropped.stderr);
	assert.equal(dropped.stdout.trim(), `kept tag kept/cand/dead at ${tip}`);
	assert.equal(git(repo, "rev-parse", "kept/cand/dead"), tip);
	assert.ok(!existsSync(dead) && single());
	const idle = add("idle");
	const idleDrop = run("drop", "idle");
	assert.equal(idleDrop.status, 0, idleDrop.stderr);
	assert.equal(idleDrop.stdout.trim(), `dropped idle; ${git(repo, "rev-parse", "main")} is already on main`);
	assert.equal(git(repo, "tag", "--list", "kept/idle"), "");
	assert.ok(!existsSync(idle) && single());
});

test("the gate runs the workspace's own packages, not the repository's: a package linked into node_modules resolves inside the workspace", () => {
	const { repo, run, add, commit } = world();
	for (const dir of ["packages/own", "node_modules/@scope", "node_modules/outside"]) mkdirSync(join(repo, dir), { recursive: true });
	symlinkSync("../../packages/own", join(repo, "node_modules/@scope/own"));
	mkdirSync(join(repo, "node_modules/.bin"));
	symlinkSync("../@scope/own/value.txt", join(repo, "node_modules/.bin/own"));
	writeFileSync(join(repo, ".gitignore"), "node_modules/\n");
	writeFileSync(join(repo, "packages/own/value.txt"), "old\n");
	git(repo, "add", ".gitignore", "packages");
	git(repo, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "own package");
	const dir = add("six");
	assert.equal(realpathSync(join(dir, "node_modules/@scope/own")), realpathSync(join(dir, "packages/own")));
	assert.equal(realpathSync(join(dir, "node_modules/.bin/own")), realpathSync(join(dir, "packages/own/value.txt")), "its commands too");
	assert.equal(realpathSync(join(dir, "node_modules/outside")), realpathSync(join(repo, "node_modules/outside")));
	writeFileSync(join(dir, "packages/own/value.txt"), "new\n");
	git(dir, "add", "packages");
	git(dir, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "change");
	const gate = ["--", process.execPath, "-e", "process.exit(require('node:fs').readFileSync('node_modules/@scope/own/value.txt', 'utf8') === 'new\\n' ? 0 : 1)"];
	assert.equal(run("land", "six", ...gate).status, 0);
	assert.ok(!existsSync(dir));
});

test("owner init registers a command key without exposing it, refuses reinitialization and empty or failed commands", () => {
	const { top, repo } = world();
	const key = "fixture-owner-secret";
	// No inherited credential path participates in this test.
	const run = command => {
		const env = { ...process.env, CRETE_HOME: top, CRETE_OWNER_KEY_COMMAND: command };
		delete env.CRETE_OPERATOR_HASH;
		return spawnSync(process.execPath, [script, "owner", "init"], { cwd: repo, encoding: "utf8", env });
	};
	assert.equal(run("printf 'leaked diagnostic' >&2; exit 1").status, 1);
	assert.ok(!existsSync(join(top, "gate/operator.sha256")));
	const empty = run("printf ''");
	assert.equal(empty.status, 1);
	assert.match(empty.stderr, /CRETE_OWNER_KEY_COMMAND/);
	const done = run(`printf '${key}'`);
	assert.equal(done.status, 0, done.stderr);
	assert.ok(!(done.stdout + done.stderr).includes(key));
	assert.equal(readFileSync(join(top, "gate/operator.sha256"), "utf8").trim(), createHash("sha256").update(key).digest("hex"));
	assert.equal(statSync(join(top, "gate/operator.sha256")).mode & 0o777, 0o600);
	assert.match(run(`printf '${key}'`).stderr, /already initialized/);
});

for (const platform of ['darwin', 'linux']) test(`owner init --key-file creates an exclusive private key on ${platform}`, () => {
	const { top, repo } = world();
	const keyFile = join(top, "owner's key.txt");
	const preload = join(top, 'platform.mjs');
	writeFileSync(preload, `Object.defineProperty(process, 'platform', { value: '${platform}' });\n`);
	const env = { ...process.env, CRETE_HOME: top, NODE_OPTIONS: `--import=${preload}`, CRETE_OWNER_KEY_COMMAND: 'exit 7' };
	delete env.CRETE_OPERATOR_HASH;
	const run = (...args) => spawnSync(process.execPath, [script, 'owner', 'init', ...args], { cwd: repo, encoding: 'utf8', env });
	const done = run('--key-file', keyFile);
	assert.equal(done.status, 0, done.stderr);
	const key = readFileSync(keyFile, 'utf8').trim();
	assert.equal(key.length, 64);
	assert.equal(statSync(keyFile).mode & 0o777, 0o600);
	assert.equal(readFileSync(join(top, 'gate/operator.sha256'), 'utf8').trim(), createHash('sha256').update(key).digest('hex'));
	assert.ok(!(done.stdout + done.stderr).includes(key));
	const line = done.stdout.split('\n').find(line => line.startsWith('export CRETE_OWNER_KEY_COMMAND='));
	assert.ok(line, done.stdout);
	const read = spawnSync('/bin/sh', ['-c', `${line}\neval "$CRETE_OWNER_KEY_COMMAND"`], { encoding: 'utf8' });
	assert.equal(read.status, 0, read.stderr);
	assert.equal(read.stdout.trim(), key);
	assert.equal(run('--key-file', keyFile).status, 1);
	env.CRETE_OPERATOR_HASH = join(top, 'another.sha256');
	assert.equal(run('--key-file', keyFile).status, 1);
	assert.equal(readFileSync(keyFile, 'utf8').trim(), key);
	assert.ok(!existsSync(env.CRETE_OPERATOR_HASH));
});

test("the owner installs the first rulebook through its checks; a failing bootstrap does not move main", t => {
	const { top, repo, run, add, commit } = world();
	const command = "printf 'bootstrap-owner'";
	process.env.CRETE_OWNER_KEY_COMMAND = command;
	t.after(() => delete process.env.CRETE_OWNER_KEY_COMMAND);
	assert.equal(run("owner", "init").status, 0);
	const dir = add("adopt");
	mkdirSync(join(dir, ".crete"));
	writeFileSync(join(dir, ".crete/rulebook.json"), JSON.stringify({ version: 1, checks: [{ name: "work", run: [process.execPath, "-e", "require('node:fs').accessSync('work.txt')"], timeoutMs: 60000 }] }));
	git(dir, "add", ".crete/rulebook.json");
	commit(dir, "table.txt");
	const before = git(repo, "rev-parse", "main");
	assert.equal(run("land", "adopt").status, 1);
	assert.match(run("land", "adopt", ...passes).stderr, /first rulebook is the owner/);
	const failed = run("land", "adopt", "--owner");
	assert.equal(failed.status, 1, failed.stderr);
	assert.match(failed.stderr, /work: failed/);
	assert.equal(git(repo, "rev-parse", "main"), before);
	commit(dir, "work.txt");
	const landed = run("land", "adopt", "--owner");
	assert.equal(landed.status, 0, landed.stderr);
	assert.ok(existsSync(join(repo, ".crete/rulebook.json")));
	assert.ok(!existsSync(dir));
});

test("non-macOS owner init generates a private key and explains the command source", () => {
	const { top, repo } = world();
	const preload = join(top, "platform.mjs");
	writeFileSync(preload, "Object.defineProperty(process, 'platform', { value: 'linux' });\n");
	const env = { ...process.env, CRETE_HOME: top, NODE_OPTIONS: `--import=${preload}` };
	for (const name of ["CRETE_OWNER_KEY_COMMAND", "CRETE_OPERATOR_HASH", "GATE_OPERATOR_TOKEN"]) delete env[name];
	const run = (...args) => spawnSync(process.execPath, [script, ...args], { cwd: repo, encoding: "utf8", env });
	const done = run("owner", "init");
	assert.equal(done.status, 0, done.stderr);
	const key = readFileSync(join(top, "gate/owner.key"), "utf8").trim();
	assert.equal(key.length, 64);
	assert.equal(statSync(join(top, "gate/owner.key")).mode & 0o777, 0o600);
	assert.ok(!(done.stdout + done.stderr).includes(key));
	assert.match(done.stdout, /CRETE_OWNER_KEY_COMMAND/);
	assert.equal(readFileSync(join(top, "gate/operator.sha256"), "utf8").trim(), createHash("sha256").update(key).digest("hex"));
	assert.equal(run("owner", "init").status, 1);
});

test("ordinary landing publishes the executed guards to the project's map", () => {
	const { repo, add, run, commit } = world();
	const row = paths => ({ paths: [paths], kind: 'runtime', consumes: ['request'], produces: ['answer'], imports: { runtime: [], test: [] }, launches: [], external: { runtime: [], test: [] }, readers: [] });
	const table = { version: 1, pieceRoots: [], testPaths: [], contractRoots: ['structure.json'], artifacts: { request: { meaning: 'Input', contract: 'structure.json' }, answer: { meaning: 'Output', contract: 'structure.json' } }, inputs: ['request'], deliverables: ['answer'], exceptions: [], pieces: {
		root: row('**'), a: row('a/**'), b: row('b/**'),
		graph: { ...row('checks/graph/**'), kind: 'check', guards: ['root', 'a', 'b'], command: 'echo graph-checked' },
		'a-test': { ...row('checks/a/**'), kind: 'check', guards: ['a'], command: "printf '# tests 1\\n# pass 1\\n'" },
		'b-test': { ...row('checks/b/**'), kind: 'check', guards: ['b'], command: "printf '# tests 1\\n# pass 1\\n'" },
	} };
	mkdirSync(join(repo, '.crete'));
	mkdirSync(join(repo, 'a'));
	writeFileSync(join(repo, 'structure.json'), JSON.stringify(table));
	writeFileSync(join(repo, '.crete/rulebook.json'), JSON.stringify({ version: 1, checks: [{ name: 'structure-6', run: [process.execPath, '-e', "console.log('explicit check, not b-test')"], timeoutMs: 60000 }], structureChecks: { check: 'graph', timeoutMs: 60000 } }));
	git(repo, 'add', '--', 'structure.json', '.crete/rulebook.json');
	commit(repo, 'a/value.txt');
	const dir = add('mapped');
	const tip = commit(dir, 'a/README.md');
	const landed = run('land', 'mapped');
	assert.equal(landed.status, 0, landed.stderr);
	assert.match(landed.stdout, /graph: passed \(count not reported\)/);
	assert.match(landed.stdout, /a-test: passed \(1 test\)/);
	assert.ok(landed.stdout.includes(`landed ${tip}`));
	assert.match(landed.stdout, /audit: .* audit --dir .* --proposal proposal-mapped-/);
	const mapScript = fileURLToPath(new URL('../../structure/view/mcp.mjs', import.meta.url));
	const mapped = spawnSync(process.execPath, [mapScript, '.', '--print', 'crete_map'], { cwd: repo, encoding: 'utf8' });
	assert.equal(mapped.status, 0, mapped.stderr);
	const stations = JSON.parse(mapped.stdout).stations;
	assert.equal(stations.find(s => s.name === 'a').status, 'passed');
	assert.ok(stations.find(s => s.name === 'a').checks.every(c => c.result === 'passed' && !c.stale));
	assert.equal(stations.find(s => s.name === 'b').status, 'unmeasured');
	const stored = JSON.parse(readFileSync(join(repo, '.git/crete/checks.json'), 'utf8'));
	assert.equal(stored['a-test'].head, tip);
	assert.equal(stored['a-test'].command, table.pieces['a-test'].command);
	assert.equal(stored['b-test'], undefined);
});

test('a configured owner command takes precedence on macOS, including empty and failed commands', () => {
	const { top, repo, add, commit } = world();
	const tools = join(top, 'tools');
	mkdirSync(tools);
	const marker = join(top, 'keychain-called');
	writeFileSync(join(tools, 'security'), '#!/bin/sh\nprintf called >> "$KEYCHAIN_PROBE"\nprintf keychain-value\n', { mode: 0o700 });
	const preload = join(top, 'darwin.mjs');
	writeFileSync(preload, "Object.defineProperty(process, 'platform', { value: 'darwin' });\n");
	const env = { ...process.env, CRETE_HOME: top, PATH: `${tools}:${process.env.PATH}`, KEYCHAIN_PROBE: marker, NODE_OPTIONS: `--import=${preload}`, CRETE_OWNER_KEY_COMMAND: 'printf x' };
	delete env.CRETE_OPERATOR_HASH;
	delete env.GATE_OPERATOR_TOKEN;
	const run = (...args) => spawnSync(process.execPath, [script, ...args], { cwd: repo, encoding: 'utf8', env });
	const initialized = run('owner', 'init');
	assert.equal(initialized.status, 0, initialized.stderr);
	assert.ok(!existsSync(marker));
	const dir = add('command-owner');
	mkdirSync(join(dir, '.crete'));
	writeFileSync(join(dir, '.crete/rulebook.json'), JSON.stringify({ version: 1, checks: [{ name: 'ok', run: [process.execPath, '-e', "console.log('checked')"], timeoutMs: 60000 }] }));
	git(dir, 'add', '--', '.crete/rulebook.json');
	commit(dir, 'rules.txt');
	for (const command of ['exit 7', "printf ''", '']) {
		env.CRETE_OWNER_KEY_COMMAND = command;
		const refused = run('land', 'command-owner', '--owner');
		assert.equal(refused.status, 1, command);
		assert.ok(!existsSync(marker), 'a set command must never fall back to Keychain');
		assert.match(refused.stderr, /CRETE_OWNER_KEY_COMMAND/);
	}
	env.CRETE_OWNER_KEY_COMMAND = 'printf x';
	env.GATE_OPERATOR_TOKEN = 'the-command-must-win';
	const landed = run('land', 'command-owner', '--owner');
	assert.equal(landed.status, 0, landed.stderr);
	assert.ok(!existsSync(marker));
});

test('refusal summaries and crete_work name failed and skipped check stations', () => {
	const { top, repo, add, run, commit } = world();
	const row = paths => ({ paths: [paths], kind: 'runtime', consumes: ['request'], produces: ['answer'], imports: { runtime: [], test: [] }, launches: [], external: { runtime: [], test: [] }, readers: [] });
	const table = { version: 1, pieceRoots: [], testPaths: [], contractRoots: ['structure.json'], artifacts: { request: { meaning: 'Input', contract: 'structure.json' }, answer: { meaning: 'Output', contract: 'structure.json' } }, inputs: ['request'], deliverables: ['answer'], exceptions: [], pieces: {
		root: row('**'), lib: row('lib/**'),
		'check-layout': { ...row('checks/layout/**'), kind: 'check', guards: ['root', 'lib'], command: 'echo broken-layout; exit 1' },
		'check-lib': { ...row('checks/lib/**'), kind: 'check', guards: ['lib'], command: 'echo lib-checked' },
	} };
	mkdirSync(join(repo, '.crete'));
	mkdirSync(join(repo, 'lib'));
	writeFileSync(join(repo, 'structure.json'), JSON.stringify(table));
	writeFileSync(join(repo, '.crete/rulebook.json'), JSON.stringify({ version: 1, checks: [], structureChecks: { check: 'check-layout', timeoutMs: 60000 } }));
	git(repo, 'add', '--', 'structure.json', '.crete/rulebook.json');
	const before = commit(repo, 'lib/value.txt');
	const dir = add('failed-layout');
	commit(dir, 'lib/README.md');
	const refused = run('land', 'failed-layout');
	assert.equal(refused.status, 1);
	const reason = 'required checks did not pass: check-layout exit 1; check-lib not run: check-layout did not pass';
	assert.ok(refused.stderr.includes(`rejected (${reason})`), refused.stderr);
	assert.match(refused.stderr, /check-layout: failed/);
	assert.match(refused.stderr, /check-lib: not-run/);
	const workScript = fileURLToPath(new URL('../../structure/view/mcp.mjs', import.meta.url));
	const measured = spawnSync(process.execPath, [workScript, '.', '--print', 'crete_work'], { cwd: repo, encoding: 'utf8', env: { ...process.env, CRETE_HOME: top, CRETE_WORKSPACES: undefined } });
	assert.equal(measured.status, 0, measured.stderr);
	assert.ok(measured.stdout.includes(reason), measured.stdout);
	assert.equal(git(repo, 'rev-parse', 'main'), before);
});

test("in a governed checkout main moves only by land or by a pull: a direct commit, reset or branch update is refused and loses nothing", () => {
	const { top, repo, run, add, commit } = world();
	mkdirSync(join(repo, ".crete"));
	writeFileSync(join(repo, ".crete/rulebook.json"), JSON.stringify({ version: 1, checks: [{ name: "ok", run: ["node", "-e", "0"], timeoutMs: 60000 }], tests: { paths: [] }, protected: [] }));
	git(repo, "add", ".");
	const start = commit(repo, "governed.txt");
	const dir = add("job/one");
	const by = (...args) => spawnSync("git", ["-C", repo, ...args], { encoding: "utf8" });
	writeFileSync(join(repo, "direct.txt"), "direct\n");
	git(repo, "add", "direct.txt");
	const refused = by("commit", "-q", "-m", "direct");
	assert.notEqual(refused.status, 0);
	assert.match(refused.stderr, /main moves only through Crete's gate/);
	assert.notEqual(by("reset", "-q", "--soft", "HEAD~1").status, 0);
	assert.notEqual(by("update-ref", "refs/heads/main", `${start}~1`).status, 0);
	assert.notEqual(by("branch", "-D", "main").status, 0);
	assert.equal(git(repo, "rev-parse", "main"), start);
	assert.equal(git(repo, "status", "--porcelain"), "A  direct.txt");
	// Other branches, and git's own housekeeping, are free.
	git(repo, "pack-refs", "--all");
	git(repo, "gc", "-q");
	git(repo, "branch", "side");
	git(repo, "branch", "-D", "side");
	git(repo, "rm", "-q", "--cached", "direct.txt");
	const tip = commit(dir, "work.txt");
	const landed = run("land", "job/one");
	assert.equal(landed.status, 0, landed.stderr);
	assert.equal(git(repo, "rev-parse", "main"), tip);
	// What the remote's main already holds may be pulled.
	const remote = join(top, "remote.git");
	git(repo, "clone", "-q", "--bare", repo, remote);
	const other = join(top, "other");
	git(top, "clone", "-q", remote, other);
	const theirs = commit(other, "theirs.txt");
	git(other, "push", "-q", "origin", "main");
	git(repo, "remote", "add", "origin", remote);
	git(repo, "pull", "-q", "--ff-only", "origin", "main");
	assert.equal(git(repo, "rev-parse", "main"), theirs);
});
