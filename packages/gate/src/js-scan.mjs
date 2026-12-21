// Which parts of a JavaScript or TypeScript file are code, for the test guard's marker scan: a small scanner, not a
// parser, with no dependency. It blanks out (replaces with spaces, keeping every line break) the text of string
// literals, template literals and regular expression literals, and comments, and keeps code, including the code inside
// a template literal's `${...}`, so a marker written as data (`".skip("` in a test of the rulebook) is not read as a
// marker, while `it.skip(` in code, also inside `${...}`, still is.
//
// Known limits (each errs towards reading data as code, the safe direction for the guard, except where noted):
// - A `/` is a regular expression only where a division cannot stand: at the start, after an operator or punctuation
//   other than `)`, `]` and `++`/`--`, or after a keyword such as `return` or `typeof`; and only when it closes on the
//   same line. So a regular expression right after `)` (`if (c) /re/.test(s)`) is read as a division and its text as
//   code. If such a misread regular expression holds a quote, the rest of that line may be read as a string; if it
//   holds a backtick, text up to the next backtick may be read as a template literal: a marker there would be missed.
// - A `/` after `}` is read as the start of a regular expression (the end of a block), never a division after an
//   object literal; the regular expression must close on the same line, so at most the rest of that line is misread.
// - Single and double quoted strings end at their line's end if unterminated, so a stray quote hides at most the rest
//   of its line.
// - JSX text (`<p>it.skip(</p>`) is read as code; HTML in a template literal is data.
// - A file that ends inside a block comment, a template literal or a template's `${...}` is not well formed for this
//   scanner: `complete` is false, and the guard reads that file as plain text.

const SCRIPT = /\.(?:[cm]?[jt]sx?)$/i;
const WORD = /[A-Za-z0-9_$\u0080-\uffff]/;
/** Keywords after which a `/` starts a regular expression. */
const BEFORE_REGEX = new Set(["return", "typeof", "instanceof", "in", "of", "new", "delete", "void", "throw", "case", "do", "else", "yield", "await"]);

/** Whether the guard scans `path` as JavaScript or TypeScript. */
export const isScript = (path) => SCRIPT.test(path);

/**
 * `source` with everything that is not code replaced by spaces (line breaks kept, so lines and columns stay where they
 * were), and whether the scan ended outside any comment, template literal or template expression.
 * @param {string} source
 * @returns {{ code: string, complete: boolean }}
 */
export function codeOnly(source) {
	const n = source.length;
	const out = source.split("");
	const blank = (from, to) => {
		for (let k = from; k < Math.min(to, n); k++) if (out[k] !== "\n" && out[k] !== "\r") out[k] = " ";
	};
	const done = (complete) => ({ code: out.join(""), complete });
	const lineEnd = (from) => {
		const end = source.indexOf("\n", from);
		return end === -1 ? n : end;
	};
	/** From inside a template literal's text: `{ close }` after its closing backtick, `{ open }` after a `${`, or {}. */
	const templateText = (from) => {
		for (let j = from; j < n; j++) {
			if (source[j] === "\\") j++;
			else if (source[j] === "`") return { close: j + 1 };
			else if (source[j] === "$" && source[j + 1] === "{") return { open: j + 2 };
		}
		return {};
	};
	/** The end of a regular expression literal starting at `from` (its flags included), or -1 if it does not close on its line. */
	const regexEnd = (from) => {
		let inClass = false;
		for (let j = from + 1; j < n; j++) {
			const ch = source[j];
			if (ch === "\n" || ch === "\r") return -1;
			if (ch === "\\") j++;
			else if (inClass) inClass = ch !== "]";
			else if (ch === "[") inClass = true;
			else if (ch === "/") {
				let end = j + 1;
				while (end < n && /[A-Za-z]/.test(source[end])) end++;
				return end;
			}
		}
		return -1;
	};
	const stringEnd = (from, quote) => {
		for (let j = from + 1; j < n; j++) {
			if (source[j] === "\\") j++;
			else if (source[j] === quote) return j + 1;
			else if (source[j] === "\n") return j;
		}
		return n;
	};
	// The open template expressions, innermost last: the number of `{` opened inside each and not yet closed.
	const braces = [];
	// The last code token before the current position: "" at the start, a word, "value" (a literal), or punctuation.
	let previous = "";
	const regexMayStart = () => {
		if (previous === "" || previous === "}") return true;
		if (previous === "value" || previous === ")" || previous === "]" || previous === "++" || previous === "--") return false;
		if (WORD.test(previous[0])) return BEFORE_REGEX.has(previous);
		return true;
	};
	/** Continue in a template literal's text from `from` (just after a backtick or an expression's `}`); the next index. */
	const template = (start, from) => {
		const at = templateText(from);
		if (at.close !== undefined) {
			blank(start, at.close);
			previous = "value";
			return at.close;
		}
		if (at.open !== undefined) {
			blank(start, at.open);
			braces.push(0);
			previous = "(";
			return at.open;
		}
		blank(start, n);
		return -1;
	};
	let i = 0;
	if (source.startsWith("#!")) {
		blank(0, lineEnd(0));
		i = lineEnd(0);
	}
	while (i < n) {
		const c = source[i];
		const next = source[i + 1];
		if (c === "/" && next === "/") {
			const end = lineEnd(i);
			blank(i, end);
			i = end;
		} else if (c === "/" && next === "*") {
			const end = source.indexOf("*/", i + 2);
			if (end === -1) {
				blank(i, n);
				return done(false);
			}
			blank(i, end + 2);
			i = end + 2;
		} else if (c === "'" || c === '"') {
			const end = stringEnd(i, c);
			blank(i, end);
			previous = "value";
			i = end;
		} else if (c === "`") {
			i = template(i, i + 1);
			if (i === -1) return done(false);
		} else if (c === "}" && braces.length > 0 && braces.at(-1) === 0) {
			braces.pop();
			i = template(i, i + 1);
			if (i === -1) return done(false);
		} else if (c === "/" && regexMayStart() && regexEnd(i) !== -1) {
			const end = regexEnd(i);
			blank(i, end);
			previous = "value";
			i = end;
		} else if (WORD.test(c)) {
			let end = i + 1;
			while (end < n && WORD.test(source[end])) end++;
			previous = source.slice(i, end);
			i = end;
		} else if (/\s/.test(c)) {
			i++;
		} else {
			if (c === "{" && braces.length > 0) braces[braces.length - 1]++;
			if (c === "}" && braces.length > 0) braces[braces.length - 1]--;
			if ((c === "+" || c === "-") && next === c) {
				previous = c + c;
				i += 2;
			} else {
				previous = c;
				i++;
			}
		}
	}
	return done(braces.length === 0);
}
