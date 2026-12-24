/** A valid structure table: one part `a` in a/, permitted to load what it computes while running, and a check that covers it. */
export function fixtureTable() {
	const row = (paths, rest) => ({ paths: [paths], consumes: [], produces: [], imports: { runtime: [], test: [] }, launches: [], external: { runtime: [], test: [], programs: { runtime: [], test: [] } }, readers: ["node"], ...rest });
	return {
		version: 1, pieceRoots: [], testPaths: ["**/test/**"], contractRoots: ["README"],
		artifacts: { in: { meaning: "in", contract: "README" }, out: { meaning: "out", contract: "README" } }, inputs: ["in"], deliverables: ["out"],
		pieces: {
			a: row("a/**", { kind: "runtime", consumes: ["in"], produces: ["out"], dynamic: { runtime: "loads plugins by name" } }),
			graph: row("**", { kind: "check", testOnly: true, guards: ["a"], command: "node graph.mjs" }),
		},
		exceptions: [],
	};
}
