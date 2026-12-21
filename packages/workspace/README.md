# @crete/workspace

Run `crete-workspace add`, `land`, and `drop` from the governed repository's main checkout. `owner init` writes owner state under `CRETE_HOME` and does not depend on the current directory. Install the kit with `npm ci --no-audit --no-fund` at its pinned clone first.

- `add <branch>` creates a clone on a new branch at main and prints its path.
- `land <branch>` runs main's rulebook through the gate, fast-forwards main and removes the clone. It prints each check result and count, the commit, and an audit command, and saves executed guards for the map. Refusal summaries use station names, with derived ids only to distinguish duplicate names.
- `land <branch> --owner` authorizes protected changes. If main has no rulebook, the candidate's first rulebook supplies the checks. Otherwise main's rules apply, and a rulebook edit must raise its version.
- `land <branch> -- <command> [args...]` runs the given command in a workspace without a rulebook, then fast-forwards main and removes the clone if the command exits zero. A governed repository refuses this form.
- `drop <branch>` preserves an unlanded tip as `kept/<branch>`, removes the clone, and prints the tag and its commit. If the tip is already on main, it confirms removal and prints that commit without creating a tag. Commit any files you want to preserve first.
- `owner init --key-file <path>` creates an exclusive mode-0600 key file on every platform, registers its hash, and prints the exact export line without the key. Relative key-file paths resolve from the current directory. Use this for agents and CI, keeping credentials in the owner or trusted CI session.
- `owner init` initializes the owner credential once. It refuses an existing hash.

`CRETE_HOME` selects state storage, defaulting to `~/.crete-next`. `CRETE_WORKSPACES` can override the workspace parent. The owner hash is `CRETE_HOME/gate/operator.sha256`; `CRETE_OPERATOR_HASH` overrides that path for existing integrations.

Set `CRETE_OWNER_KEY_COMMAND` to a trusted shell command whose stdout is the key. This works on every platform, including macOS, and takes precedence over Keychain and `GATE_OPERATOR_TOKEN`. The key is any non-empty string; use `openssl rand -hex 32` to generate one. Command output is trimmed. A configured command never falls back to Keychain, even when the command is empty or fails. A failed or empty command is refused, and its output is withheld. If the key does not match, check that the command returns the key registered by `owner init`, or ask the owner. `owner init` registers that command's key when configured. Otherwise it generates a random key. On macOS it stores the key in Keychain under service `crete-gate-operator`; elsewhere it writes a mode-0600 `CRETE_HOME/gate/owner.key` and prints the command to read it. No command displays the key. Job agents never hold credentials. For protected changes, they ask the owner to run `land <branch> --owner`. `GATE_OPERATOR_TOKEN` remains available to existing test integrations.

Without a configured command, macOS reads Keychain. Other platforms refuse and name `CRETE_OWNER_KEY_COMMAND`. This prevents accidental rule edits; it is not a boundary against a hostile agent on the owner's account. Host checks run with a minimal environment without the owner command or token. Container confinement requires a separately configured gate runner.

A repository without rules may still use `land <branch> -- <command>` for an ordinary change. To adopt governance, commit the table and rulebook in a workspace and use `land <branch> --owner`.
