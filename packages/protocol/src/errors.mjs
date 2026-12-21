// The typed errors of this package. Move checks and validators return them (`{ ok: false, error }`); only builders
// given invalid input, such as `encode` and `checkpointRef`, throw them.

/** Base class of every error this package returns or throws. */
export class ProtocolError extends Error {
	constructor(message) {
		super(message);
		this.name = "ProtocolError";
	}
}

/**
 * A move a machine's table does not allow.
 * `code`: `unknown_state` (from or to is not a state of the machine), `final` (from is a final state),
 * `not_allowed` (the table has no such move), `condition` (the move exists but its condition is not met).
 */
export class MoveError extends ProtocolError {
	/**
	 * @param {"unknown_state" | "final" | "not_allowed" | "condition"} code
	 * @param {string} machine
	 * @param {string} from
	 * @param {string} to
	 * @param {string} detail
	 */
	constructor(code, machine, from, to, detail) {
		super(`${machine}: ${from} -> ${to}: ${detail}`);
		this.name = "MoveError";
		this.code = code;
		this.machine = machine;
		this.from = from;
		this.to = to;
	}
}

/** A message, identifier or ref that does not match its format. `path` locates the field (`""` for the whole value). */
export class FormatError extends ProtocolError {
	/**
	 * @param {string} subject the message type or identifier kind
	 * @param {string} path
	 * @param {string} reason
	 */
	constructor(subject, path, reason) {
		super(`${subject}${path ? ` ${path}` : ""}: ${reason}`);
		this.name = "FormatError";
		this.subject = subject;
		this.path = path;
		this.reason = reason;
	}
}
