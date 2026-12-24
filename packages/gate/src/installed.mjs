import { mkdirSync, readdirSync, readlinkSync, symlinkSync } from "node:fs";
import { isAbsolute, join } from "node:path";

/**
 * A repository's installed packages for another checkout of it, without installing again: each entry of `from` (a
 * `node_modules` folder) becomes a link to it in `to`, except the repository's OWN packages (relative links, such as
 * `@crete/protocol -> ../../packages/protocol`), which are made as the same relative links and so resolve to the other
 * checkout's code, as do the commands in `.bin`. (One link to the whole folder would run that checkout against the repository's copies of them.)
 * A check that writes through a link writes into the repository's installed packages.
 */
export function linkInstalled(from, to) {
	mkdirSync(to);
	for (const entry of readdirSync(from, { withFileTypes: true })) {
		const source = join(from, entry.name);
		if (entry.isSymbolicLink() && !isAbsolute(readlinkSync(source))) symlinkSync(readlinkSync(source), join(to, entry.name));
		else if (entry.isDirectory() && (entry.name.startsWith("@") || entry.name === ".bin")) linkInstalled(source, join(to, entry.name));
		else symlinkSync(source, join(to, entry.name));
	}
}
