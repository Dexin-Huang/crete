# Threat model

## The premise

Workers are agents that make mistakes and drift. They are not attackers. The machine, its user account, the container runtime, the operating system and upstream packages are trusted to behave as documented.

## What we defend against

Each of these is an accident an honest worker or system script can cause.

1. **Drift outside the grant.** A worker edits paths outside the job's declared grant.
2. **A false pass.** A check is skipped, weakened or deleted and the change still passes; a check that could not run is counted as a pass; a result for one candidate is used for another; a result is reused after `main` moved.
3. **A crash or race at a bad moment.** A stray container, a half-written or overwritten record, a dirty clone, a slot or a lock never released, a job launched twice, two writers racing on a slot or store, a change that lands after it was cancelled, or an already-landed proposal re-submitted.
4. **Runaway cost or resource use.** A run that spends without limit in turns, time or money, or exhausts host disk, memory, processes or output buffers.
5. **An accidental write or leak of what is protected.** A direct write or push to `main` outside the gate; a job or script that changes the rulebook without operator credentials; or a credential exposed to a container, log, ledger record, or commit.
6. **An unrecoverable bad landing.** Wrong work that passes every check is expected; we defend against landing without a complete audit record or breaking the practised rollback of `main`.

## The two boundaries

The workspace CLI uses host checks. Boundary A requires a separately configured container runner; installing this kit does not confine worker tools. Boundary B applies to the gate in either mode.

- **A. Worker to host.** A worker's tools run in a container with no network, a read-only root, one writable workspace, and no keys or control sockets. The model credential stays on the host side. The host never executes worker-written files or uses them to configure the gate; worker output enters the gate only as a sealed commit.
- **B. Jobs to rulebook.** Ordinary jobs land by fixed checks alone. The rulebook (protected paths, required checks, budgets, credentials, trust roots) changes only by the operator's own credentialed act. No agent holds that credential.

## The stop rule for reviews

A finding blocks only if it shows one of:

- an honest-actor path to any failure in items 1–6 above, including any breach of boundary A or B;
- a gate check that is non-deterministic, fails to run on the exact candidate, counts an error or skip as a pass, or passes a plain violation of its stated rule;
- a crash or concurrency defect that loses or corrupts state, lands the wrong candidate, leaves a leaked container, lock or slot, or leaves recovery unable to determine from durable state what happened.

A blocking finding names the accident, shows how an honest actor reaches it, and gives evidence: a reproduction, or the exact code path. Calling a crafted payload, multi-step evasion, or obfuscated bypass a "confused model" or "hallucination" does not make it an honest accident: if reaching the failure requires an input shaped to circumvent a check or boundary rather than a plain mistake in ordinary work, close it under Out of scope #1. A finding that needs any item in the next section is closed as out of scope, however well constructed.

## Out of scope

1. A worker that deliberately crafts an exploit, hides a backdoor built to pass the checks, or escapes its container on purpose.
2. Prompt injection that turns a worker into such an attacker (crafting exploits, stealth backdoors, or container escapes). Any ordinary boundary violation it causes (editing outside the grant, weakening checks, or writing to protected paths) is already covered by items 1, 2 and 5.
3. An attacker who already controls the operator's user account or the host. Separating keys and sockets from workers prevents accidents; it is not a defence against a compromised machine.
4. Faults in Docker, the kernel, Node, git or cryptographic primitives.
5. A poisoned upstream package or compiler, beyond pinning versions and image digests.
6. Other users, other tenants, and attackers on the network.
7. Proof that a change means what its author intended, beyond the fixed checks.

## Changing this page

Only the operator moves an item between the lists. A reviewer who thinks an out-of-scope item matters says so once, as a note, and does not block on it.
