// The copy of a checkout a check container reads: a tar archive whose owners and modes are set here, never taken from
// the host. Every entry is owned by uid 0 / gid 0 (root); directories are 0755, files 0644, or 0755 when the owner may
// execute them on the host; symbolic links are kept as links. So the check's user in the container reads and traverses
// every file whatever the operator's umask or user id was, and nothing in the copy is group- or world-writable. The
// host's own files are not changed.
import { closeSync, lstatSync, openSync, readdirSync, readlinkSync, readSync, writeSync } from "node:fs";
import { join } from "node:path";

const BLOCK = 512;
const MAX_OCTAL_SIZE = 0o77777777777;

/** `value` as zero-padded octal in `width` bytes of `block` at `offset`, NUL-terminated. */
function octal(block, offset, width, value) {
	block.write(`${value.toString(8).padStart(width - 1, "0")}\0`, offset, width, "ascii");
}

/** A PAX extended header record: `<length> <key>=<value>\n`, the length counting itself. */
function paxRecord(key, value) {
	const body = ` ${key}=${value}\n`;
	const base = Buffer.byteLength(body);
	let length = base + String(base).length;
	if (String(length).length > String(base).length) length = base + String(length).length;
	return `${length}${body}`;
}

function header({ name, mode, size, mtime, type, linkname = "" }) {
	const block = Buffer.alloc(BLOCK);
	block.write(name, 0, 100, "utf8");
	octal(block, 100, 8, mode);
	octal(block, 108, 8, 0);
	octal(block, 116, 8, 0);
	octal(block, 124, 12, size);
	octal(block, 136, 12, mtime);
	block.fill(" ", 148, 156);
	block.write(type, 156, 1, "ascii");
	block.write(linkname, 157, 100, "utf8");
	block.write("ustar\0", 257, 6, "ascii");
	block.write("00", 263, 2, "ascii");
	block.write("root", 265, 32, "ascii");
	block.write("root", 297, 32, "ascii");
	let sum = 0;
	for (const byte of block) sum += byte;
	block.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
	return block;
}

/**
 * Write `root`'s whole tree (its own directory first, as `./`) to the file `file` as a tar archive with the owners and
 * modes above. Entries are in a fixed order (names sorted per directory). Returns how many entries it wrote.
 */
export function writeTreeTar(root, file) {
	const fd = openSync(file, "w", 0o600);
	const chunk = Buffer.alloc(64 * 1024);
	let entries = 0;
	const put = (buffer) => writeSync(fd, buffer);
	const pad = (size) => {
		if (size % BLOCK !== 0) put(Buffer.alloc(BLOCK - (size % BLOCK)));
	};
	const entry = ({ name, mode, size, mtime, type, linkname }) => {
		const records = [];
		if (Buffer.byteLength(name) > 100) records.push(paxRecord("path", name));
		if (linkname !== undefined && Buffer.byteLength(linkname) > 100) records.push(paxRecord("linkpath", linkname));
		if (size > MAX_OCTAL_SIZE) records.push(paxRecord("size", String(size)));
		if (records.length > 0) {
			const pax = Buffer.from(records.join(""));
			put(header({ name: "././@PaxHeader", mode: 0o644, size: pax.length, mtime, type: "x" }));
			put(pax);
			pad(pax.length);
		}
		const fit = (text) => (Buffer.byteLength(text) > 100 ? "" : text);
		put(header({ name: fit(name), mode, size: size > MAX_OCTAL_SIZE ? 0 : size, mtime, type, linkname: linkname === undefined ? "" : fit(linkname) }));
		entries += 1;
	};
	const walk = (path, name) => {
		const stat = lstatSync(path);
		const mtime = Math.floor(stat.mtimeMs / 1000);
		if (stat.isSymbolicLink()) {
			entry({ name, mode: 0o777, size: 0, mtime, type: "2", linkname: readlinkSync(path) });
		} else if (stat.isDirectory()) {
			entry({ name: `${name}/`, mode: 0o755, size: 0, mtime, type: "5" });
			for (const child of readdirSync(path).sort()) walk(join(path, child), name === "." ? `./${child}` : `${name}/${child}`);
		} else if (stat.isFile()) {
			entry({ name, mode: stat.mode & 0o100 ? 0o755 : 0o644, size: stat.size, mtime, type: "0" });
			const input = openSync(path, "r");
			try {
				let left = stat.size;
				while (left > 0) {
					const read = readSync(input, chunk, 0, Math.min(chunk.length, left), null);
					if (read === 0) throw new Error(`${path} became shorter while it was copied`);
					put(read === chunk.length ? chunk : chunk.subarray(0, read));
					left -= read;
				}
			} finally {
				closeSync(input);
			}
			pad(stat.size);
		}
		// Anything else (a socket, a FIFO) is not part of a checkout and is not copied.
	};
	try {
		walk(root, ".");
		put(Buffer.alloc(2 * BLOCK));
	} finally {
		closeSync(fd);
	}
	return entries;
}
