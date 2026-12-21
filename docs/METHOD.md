# The method

Crete governs software work through a graph and fixed checks. Every project supplies its own `structure.json`; the kit supplies the schema, language readers, checker, drawing, gate, and workspace commands.

The table declares which folders are parts, what each part consumes and produces, and which dependencies are permitted. Every artifact flows from an input to a deliverable. Every runtime part lies on a path from an input to a deliverable. A check is live when it guards a live runtime part; being guarded does not make a runtime part live. This includes the root part that draft creates for repository configuration and shared files. The checker compares the tracked source to this graph. The owner manages the design through the graph; agents change code within it and propose graph changes.

Packages are standalone and replaceable through their public contracts. The protocol defines messages and lifecycle states without assuming a local machine. A proposal identifies commits and a rulebook version, rather than a working directory or process. The gate never launches an agent.

Agents complete ordinary jobs end to end in separate clones. Main stays in the project checkout. Each job commits its candidate, takes in any newer main, and asks the gate to land. Fixed checks alone decide. A reviewing agent's verdict is evidence, not permission to merge. Only the owner's credentialed act changes the graph, rulebook, or protected paths.

The rulebook belongs to main. Its commands run on clean copies of the exact candidate. Missing results, failures, and checks that report zero tests prevent landing. A stale candidate must take in main and run again. The gate records proposals, attempts, check output, and decisions in its ledger. It moves main only from the proposal's recorded base to the checked candidate. The workspace command then fast-forwards the project checkout and removes the job clone. Dropping unfinished work preserves its committed tip as a kept tag.

With the rulebook's `tests` guard enabled, a change cannot reduce the total number of test-definition lines across changed files unless `tests.allow` includes `delete`. This includes inline tests and gate-built reverts. Moving definitions between files preserves the count. The rulebook can supply `tests.definitions` patterns; defaults cover Rust test attributes and Node test, it, and describe calls at statement-line starts.

The first rulebook is an explicit exception to the base-rulebook rule. An authenticated owner proposal installs it only after the candidate's declared checks pass. Later rulebook changes run under the old rules and must increase the version.

The owner holds credentials and decides rules, budgets, and design. Workers can make mistakes and drift. Protection is against those accidents, not a determined attacker controlling the owner's account. See [THREAT-MODEL.md](THREAT-MODEL.md) for the review boundary and the limits of host execution.

Node runs the kit. The table is separate from language readers, so adopting projects may use the supported Node languages, Rust, or a mixture. Adding a reader does not require a second graph. See [STRUCTURE-CONTRACT.md](STRUCTURE-CONTRACT.md) and [FACTORY.md](FACTORY.md).
