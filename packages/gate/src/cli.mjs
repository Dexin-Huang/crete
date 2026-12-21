#!/usr/bin/env node
// gate submit|decision|audit|run|serve|recover|revert|stop|resume|rollback-drill
//
//   gate submit   --dir DIR --repo REPO [--rule-change] [--operator-hash FILE] < proposal.json
//   gate decision --dir DIR < get-decision.json
//   gate audit    --dir DIR [--proposal ID]           the audit record, one row per line (reads; no owner needed)
//   gate run      --dir DIR --repo REPO [--image IMAGE [--memory 2g]] [--check-concurrency 2]
//   gate serve    --dir DIR --repo REPO [--image IMAGE [--memory 2g]] [--check-concurrency 2] [--recheck-ms 1000]
//                 [--recheck-max-ms 30000]
//                 one long-lived gate: Proposal / GetDecision lines on stdin, replies on stdout (see serve.mjs)
//   gate recover  --dir DIR --repo REPO
//   gate revert   --dir DIR --repo REPO --proposal ID [--image IMAGE [--memory 2g]] [--check-concurrency 2]
//                 build the revert of a landed proposal (proposeRevert), submit it and run the gate: it lands through
//                 the same checks and stop switch as anything else, and is exempt from the landing budget
//   gate stop     --dir DIR [--reason TEXT]
//   gate resume   --dir DIR
//   gate rollback-drill [--repo REPO] [--image IMAGE]
//
// `--check-concurrency N`: how many proposals are checked at once (default 2); landing is always one at a time.
//
// stdout: protocol JSON, one message per line (a GetDecisionReply per proposal; the drill writes one report object).
// stderr: `{"warning": ...}` lines for what the host should know (a non-bare repository with main checked out).
// `--rule-change` reads the operator token from GATE_OPERATOR_TOKEN (never from the command line). Exit code: 0 done;
// 1 the rollback drill failed; 3 usage, input, credential or ledger error (`{"error": ..., "code": ...}` on stderr).
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { rollbackDrill } from "./drill.mjs";
import { Gate, readDecision, resumeGate, stopGate } from "./gate.mjs";
import { readAudit } from "./ledger.mjs";
import { serve } from "./serve.mjs";
import { dropSqliteWarning } from "./warnings.mjs";

dropSqliteWarning();

const COMMANDS = ["submit", "decision", "audit", "run", "serve", "recover", "revert", "stop", "resume", "rollback-drill"];

class UsageError extends Error {
	constructor(message) {
		super(message);
		this.code = "usage";
	}
}

const write = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);

function readInput() {
	const text = readFileSync(0, "utf8").trim();
	if (text === "") throw new UsageError("expected one JSON message on stdin");
	try {
		return JSON.parse(text);
	} catch {
		throw Object.assign(new Error("stdin is not JSON"), { code: "invalid_message" });
	}
}

function need(values, ...names) {
	for (const name of names) if (typeof values[name] !== "string" || values[name] === "") throw new UsageError(`--${name} is required`);
}

async function withGate(values, fn) {
	need(values, "dir", "repo");
	let checkConcurrency;
	if (values["check-concurrency"] !== undefined) {
		checkConcurrency = Number(values["check-concurrency"]);
		if (!Number.isSafeInteger(checkConcurrency) || checkConcurrency < 1) throw new UsageError("--check-concurrency must be an integer from 1");
	}
	const gate = await Gate.open({ dir: values.dir, repo: values.repo, image: values.image, containerMemory: values.memory, operatorTokenHashFile: values["operator-hash"], checkConcurrency });
	for (const warning of gate.warnings) process.stderr.write(`${JSON.stringify({ warning })}\n`);
	try {
		return await fn(gate);
	} finally {
		gate.close();
	}
}

async function main(argv) {
	const [command, ...rest] = argv;
	if (!COMMANDS.includes(command)) throw new UsageError(`usage: gate ${COMMANDS.join("|")} [options]`);
	const { values } = parseArgs({
		args: rest,
		options: {
			dir: { type: "string" },
			repo: { type: "string" },
			image: { type: "string" },
			memory: { type: "string" },
			"operator-hash": { type: "string" },
			"rule-change": { type: "boolean" },
			reason: { type: "string" },
			proposal: { type: "string" },
			"recheck-ms": { type: "string" },
			"recheck-max-ms": { type: "string" },
			"check-concurrency": { type: "string" },
		},
		strict: true,
	});
	switch (command) {
		case "submit": {
			const message = readInput();
			await withGate(values, (gate) => write(values["rule-change"] ? gate.submitRuleChange(message, process.env.GATE_OPERATOR_TOKEN) : gate.submit(message)));
			return 0;
		}
		case "decision":
			need(values, "dir");
			write(readDecision(values.dir, readInput()));
			return 0;
		case "audit":
			need(values, "dir");
			for (const row of readAudit(values.dir, values.proposal)) write(row);
			return 0;
		case "run":
			await withGate(values, async (gate) => {
				for (const reply of await gate.run()) write(reply);
			});
			return 0;
		case "serve": {
			const milliseconds = (name, fallback) => {
				if (values[name] === undefined) return fallback;
				const value = Number(values[name]);
				if (!Number.isSafeInteger(value) || value < 1) throw new UsageError(`--${name} must be an integer from 1`);
				return value;
			};
			const recheckMs = milliseconds("recheck-ms", 1_000);
			const recheckMaxMs = milliseconds("recheck-max-ms", 30_000);
			await withGate(values, (gate) => serve({ gate, input: process.stdin, write, recheckMs, recheckMaxMs }));
			return 0;
		}
		case "recover":
			await withGate(values, (gate) => {
				for (const row of gate.ledger.nonFinal()) write(gate.reply(row.proposal_id));
			});
			return 0;
		case "revert":
			need(values, "proposal");
			await withGate(values, async (gate) => {
				const proposal = gate.proposeRevert(values.proposal);
				write(proposal);
				gate.submit(proposal);
				await gate.run();
				write(gate.reply(proposal.proposalId));
			});
			return 0;
		case "stop":
			need(values, "dir");
			stopGate(values.dir, values.reason);
			return 0;
		case "resume":
			need(values, "dir");
			resumeGate(values.dir);
			return 0;
		case "rollback-drill": {
			const report = await rollbackDrill({ repo: values.repo, image: values.image });
			write(report);
			return report.ok ? 0 : 1;
		}
	}
	return 3;
}

main(process.argv.slice(2)).then(
	(code) => {
		process.exitCode = code;
	},
	(error) => {
		process.stderr.write(`${JSON.stringify({ error: error?.message ?? String(error), code: error?.code ?? error?.name ?? "error" })}\n`);
		process.exitCode = 3;
	},
);
