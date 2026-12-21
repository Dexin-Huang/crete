# Gate protocol, version 1

`@crete/protocol` supplies the method's pure data validators, deterministic JSON encoding, identifiers, and lifecycle tables. It performs no I/O. Every message is an object with `type` and `version: 1`; unknown or missing fields are errors. Validators return `{ ok: true, value }` or `{ ok: false, error }`. `encode` validates before serializing; `decode` parses and validates.

## Messages

- `Proposal`: `proposalId`, `jobId`, `runId`, `try`, `base`, `candidate`, `rulebookVersion`.
- `GetDecision`: `proposalId`.
- `GetDecisionReply`: `proposalId`, `state`, and `decision` exactly when final. An optional `reason` explains a nonfinal wait. Unknown proposals return state `unknown`.
- `Decision`: `proposalId`, `state`, `checks`. A landed decision has `main`; rejected and stale decisions have `reason`.

Identifiers have the form `proposal-name`, `job-name`, or `run-name`, with lowercase letters and digits in hyphen-separated groups. Try numbers and rulebook versions are positive integers. Base, candidate, and main are full lowercase hexadecimal Git commit identifiers. Each check is `{ name, result, required }`, with result `passed`, `failed`, or `not-run`. A landed decision requires at least one required check and every required check must pass. Reply and decision identifiers and states must agree.

## Lifecycle

A proposal moves through `received`, `checking`, `passed`, `landing`, then `landed`. It may end `rejected` or `stale`. Final states have no outgoing moves. Checking and landing may have left work behind; recovery resolves or cleans it before declaring a final result. The exported `proposal` table and `checkMove` are the authority for allowed transitions. The generic tool-call, run, and job lifecycle tables describe cleanup obligations for integrations; this kit does not launch or schedule workers.

Submissions are idempotent by proposal ID. A new attempt must name a new ID when its candidate changes. Main must still equal base at landing. Only the gate compares and swaps main. The ledger records the decision and check evidence for audit and recovery. See [the gate contract](../packages/gate/README.md).

Owner credentials are supplied separately to `submitRuleChange`; they are never message fields. Ordinary proposals cannot change `structure.json`, `.crete/rulebook.json`, or rulebook-protected paths. The first owner rule change may supply the first rulebook. Its checks run on its candidate; later proposals use the rulebook from base.
