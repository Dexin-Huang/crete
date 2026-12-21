// Deterministic JSON: object keys sorted by UTF-16 code unit at every depth, array order kept, no whitespace.
// The same value always gives the same text, so an encoded record can be fingerprinted.

/**
 * @param {unknown} value null, a boolean, a finite number, a string, an array or a plain object of these
 * @returns {string}
 */
export function canonicalJson(value) {
	if (value === null || typeof value === "boolean" || typeof value === "string") return JSON.stringify(value);
	if (typeof value === "number") {
		if (!Number.isFinite(value)) throw new TypeError("canonicalJson: numbers must be finite");
		return JSON.stringify(value);
	}
	if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
	if (typeof value === "object") {
		const prototype = Object.getPrototypeOf(value);
		if (prototype !== Object.prototype && prototype !== null) throw new TypeError("canonicalJson: only plain objects");
		const keys = Object.keys(value).sort();
		return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
	}
	throw new TypeError(`canonicalJson: cannot encode ${typeof value}`);
}
