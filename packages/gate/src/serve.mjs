// `gate serve`: one long-lived gate holding the ledger, for a host that submits while checks run.
//
// stdin: protocol JSON, one message per line: a `Proposal` (answered with its GetDecisionReply once recorded and
// screened) or a `GetDecision` (answered with the GetDecisionReply). stdout: one JSON object per line:
// - `{"gateServe":"ready"}` once the ledger is taken and recovered;
// - a GetDecisionReply for each message, in the order received;
// - `{"error", "code", "proposalId"?}` for a message that is refused (invalid, a conflict), in its place in that order;
// - after every pass over the proposals that are not final: `{"gateRun":"ok"}`, or `{"error", "code":"run_failed"}`
//   when the pass failed (the host must surface it: a gate that cannot run decides nothing).
// A pass starts as soon as a proposal arrives (one at a time; a proposal that arrives during a pass is taken in it or in
// the next). While proposals are left that are not final (held by the stop switch or the landing budget, a failing ref
// update, a failed pass), they are looked at again on a timer that starts at `recheckMs` and doubles up to
// `recheckMaxMs` while nothing changes; a new proposal or a change resets it. A held proposal writes one `held` audit row
// per reason, however often it is looked at. At the end of stdin the gate finishes the pass it is in, closes the
// ledger and returns.
import { createInterface } from "node:readline";
import { validateMessage } from "@crete/protocol";

/**
 * @param {{ gate: { submit: Function, getDecision: Function, run: Function, ledger: { nonFinal: Function } },
 *   input: NodeJS.ReadableStream, write: (value: object) => void, recheckMs?: number, recheckMaxMs?: number }} options
 * @returns {Promise<void>} resolves when stdin has ended and the last pass is over
 */
export async function serve({ gate, input, write, recheckMs = 1_000, recheckMaxMs = 30_000 }) {
	let running = null;
	let wanted = false;
	let closed = false;
	let timer;
	let delay = recheckMs;
	let lastSnapshot = "";

	const snapshot = () => JSON.stringify(gate.ledger.nonFinal().map((row) => [row.proposal_id, row.state]));

	function schedule(failed) {
		clearTimeout(timer);
		if (closed) return;
		const now = snapshot();
		if (now === "[]" && !failed) {
			delay = recheckMs;
			lastSnapshot = now;
			return;
		}
		delay = now !== lastSnapshot && !failed ? recheckMs : Math.min(delay * 2, recheckMaxMs);
		lastSnapshot = now;
		timer = setTimeout(kick, delay);
		timer.unref?.();
	}

	function kick() {
		wanted = true;
		if (running !== null || closed) return;
		running = (async () => {
			let failed = false;
			while (wanted) {
				wanted = false;
				try {
					await gate.run();
					failed = false;
					write({ gateRun: "ok" });
				} catch (error) {
					failed = true;
					write({ error: `the gate could not run: ${error?.message ?? String(error)}`, code: "run_failed" });
				}
			}
			running = null;
			schedule(failed);
		})();
	}

	write({ gateServe: "ready" });
	if (gate.ledger.nonFinal().length > 0) kick();
	for await (const line of createInterface({ input, crlfDelay: Number.POSITIVE_INFINITY })) {
		if (line.trim() === "") continue;
		let message;
		try {
			message = JSON.parse(line);
		} catch {
			write({ error: "stdin: a line is not JSON", code: "invalid_message" });
			continue;
		}
		const valid = validateMessage(message);
		if (!valid.ok) {
			write({ error: `stdin: ${valid.error.message}`, code: "invalid_message", ...(typeof message?.proposalId === "string" ? { proposalId: message.proposalId } : {}) });
			continue;
		}
		try {
			if (valid.value.type === "Proposal") {
				write(gate.submit(valid.value));
				delay = recheckMs;
				kick();
			} else if (valid.value.type === "GetDecision") {
				write(gate.getDecision(valid.value));
			} else {
				write({ error: `gate serve does not take a ${valid.value.type}`, code: "invalid_message", ...(valid.value.proposalId ? { proposalId: valid.value.proposalId } : {}) });
			}
		} catch (error) {
			write({ error: error?.message ?? String(error), code: error?.code ?? "error", proposalId: valid.value.proposalId });
		}
	}
	closed = true;
	clearTimeout(timer);
	await running;
}
