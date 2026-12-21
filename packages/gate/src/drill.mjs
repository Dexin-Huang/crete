// The rollback drill: on a throwaway bare clone (of a given repository, or of a generated one) with a throwaway ledger,
// land a small proposal through the gate, build its revert with proposeRevert, and land that through the same path.
// It proves the way back works: afterwards `main` has the tree it had before, and it only ever moved forward.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import * as git from "./git.mjs";
import { Gate } from "./gate.mjs";
import { RULEBOOK_PATH } from "./rulebook.mjs";

const IDENTITY = { GIT_AUTHOR_NAME: "crete-gate-drill", GIT_AUTHOR_EMAIL: "drill@crete.invalid", GIT_COMMITTER_NAME: "crete-gate-drill", GIT_COMMITTER_EMAIL: "drill@crete.invalid" };
const DRILL_RULEBOOK = { version: 1, checks: [{ name: "readme", run: ["sh", "-c", "test -f README"], timeoutMs: 60_000, required: true }] };

/** A commit with `files` ({ path: text }) written over `parent`'s tree (or an empty tree), built without a work tree. */
function commitFiles(repo, parent, files, message, index) {
	const env = { GIT_INDEX_FILE: index, ...IDENTITY };
	git.run(repo, parent === null ? ["read-tree", "--empty"] : ["read-tree", parent], { env });
	for (const [path, text] of Object.entries(files)) {
		const blob = git.run(repo, ["hash-object", "-w", "--stdin"], { input: text }).stdout.trim();
		git.run(repo, ["update-index", "--add", "--cacheinfo", `100644,${blob},${path}`], { env });
	}
	const tree = git.run(repo, ["write-tree"], { env }).stdout.trim();
	return git.run(repo, ["commit-tree", tree, ...(parent === null ? [] : ["-p", parent]), "-F", "-"], { input: message, env }).stdout.trim();
}

/**
 * Run the drill. Nothing outside a new temporary directory is written; it is removed afterwards.
 * @param {{ repo?: string, image?: string, docker?: string, tmp?: string }} [options]
 * @returns {Promise<{ ok: boolean, source: string, original: string, steps: object[], main: string | null, restored: boolean, forwardOnly: boolean, error?: string }>}
 */
export async function rollbackDrill({ repo, image, docker, tmp = tmpdir() } = {}) {
	const root = mkdtempSync(join(tmp, "crete-gate-drill-"));
	const governed = join(root, "governed.git");
	const index = join(root, "drill.index");
	const steps = [];
	let gate;
	try {
		if (repo !== undefined) {
			git.run(root, ["clone", "--quiet", "--bare", "--no-hardlinks", resolve(repo), governed]);
		} else {
			git.run(root, ["init", "--quiet", "--bare", "--initial-branch=main", governed]);
			const first = commitFiles(governed, null, { README: "a throwaway repository for the rollback drill\n", [RULEBOOK_PATH]: `${JSON.stringify(DRILL_RULEBOOK, null, 2)}\n` }, "drill base\n", index);
			git.run(governed, ["update-ref", "refs/heads/main", first]);
		}
		const original = git.readMain(governed);
		if (original === null) throw new Error("the repository has no main");
		const change = commitFiles(governed, original, { ".crete-drill/drill.txt": `rollback drill ${new Date().toISOString()}\n` }, "rollback drill: a change to undo\n", index);
		git.setPrivateRef(governed, "refs/crete/drill/change", change);
		gate = await Gate.open({ dir: join(root, "ledger"), repo: governed, image, docker });
		const version = JSON.parse(git.readFile(governed, original, RULEBOOK_PATH) ?? "{}").version;
		const proposal = { type: "Proposal", version: 1, proposalId: "proposal-drill", jobId: "job-drill", runId: "run-drill", try: 1, base: original, candidate: change, rulebookVersion: version };
		for (const message of [proposal, null]) {
			const next = message ?? gate.proposeRevert(proposal.proposalId);
			gate.submit(next);
			await gate.run();
			const reply = gate.reply(next.proposalId);
			steps.push({ proposal: next, state: reply.state, decision: reply.decision ?? null });
			if (reply.state !== "landed") throw new Error(`${next.proposalId} ended ${reply.state}: ${reply.decision?.reason ?? "not final"}`);
		}
		const main = git.readMain(governed);
		const restored = git.treeOf(governed, main) === git.treeOf(governed, original);
		const forwardOnly = git.isAncestor(governed, change, main) && git.isAncestor(governed, original, change);
		return { ok: restored && forwardOnly, source: repo === undefined ? "generated" : resolve(repo), original, steps, main, restored, forwardOnly };
	} catch (error) {
		return { ok: false, source: repo === undefined ? "generated" : resolve(repo), original: null, steps, main: null, restored: false, forwardOnly: false, error: error.message };
	} finally {
		gate?.close();
		rmSync(root, { recursive: true, force: true });
	}
}
