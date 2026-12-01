// Ticket Station Method & Clean-Break Boundary Ratchet for Herdchestra 3.
//
// AGENTS.md §2.1: every station method is a plain synchronous function.
// `async`, `await`, and `for await` are statically prohibited in station trees
// and pure domain trees. Layering boundaries are enforced identically here and
// in `tests/architecture/`.

const noAsyncDecl = {
	selector: "FunctionDeclaration[async=true]",
	message:
		"A station method is a plain synchronous function. Move the wait into a ticket (AGENTS.md §2.1).",
};

const noAsyncArrow = {
	selector: "ArrowFunctionExpression[async=true]",
	message:
		"A station method is a plain synchronous function. Move the wait into a ticket (AGENTS.md §2.1).",
};

const noAsyncExpr = {
	selector: "FunctionExpression[async=true]",
	message:
		"A station method is a plain synchronous function. Move the wait into a ticket (AGENTS.md §2.1).",
};

const noAwait = {
	selector: "AwaitExpression",
	message:
		"Stations never await. Return or hand off the ticket Promise instead (AGENTS.md §2.1).",
};

const noForAwait = {
	selector: "ForOfStatement[await=true]",
	message:
		"Stations never await. Move the loop into a ticket (AGENTS.md §2.1).",
};

const STATION_SYNC_RULES = {
	"no-dupe-class-members": "error",
	"no-restricted-syntax": [
		"error",
		noAsyncDecl,
		noAsyncArrow,
		noAsyncExpr,
		noAwait,
		noForAwait,
	],
};

export default [
	{
		ignores: [
			"node_modules/**",
			"host-omp/node_modules/**",
			"host-omp-ui/node_modules/**",
			"host-omp-ui/web/**",
			".kanban/**",
		],
	},
	{
		files: ["src/station/**/*.mjs"],
		languageOptions: {
			ecmaVersion: 2024,
			sourceType: "module",
		},
		rules: STATION_SYNC_RULES,
	},
	{
		// Core is host-agnostic: capabilities enter via injected host bag only.
		files: ["src/**/*.mjs"],
		languageOptions: {
			ecmaVersion: 2024,
			sourceType: "module",
		},
		rules: {
			"no-restricted-imports": [
				"error",
				{
					patterns: [
						{
							group: [
								"../host/*",
								"../../host/*",
								"**/host/*",
								"../activation/*",
								"../../activation/*",
								"@oh-my-pi/*",
								"herdchestra3-host-omp",
								"herdchestra3-host-omp/*",
								"herdchestra3-host-omp-ui",
								"herdchestra3-host-omp-ui/*",
								"../host-omp/*",
								"../host-omp-ui/*",
							],
							message:
								"Core receives host capabilities through an injected bag; direct host imports are forbidden.",
						},
					],
				},
			],
		},
	},
	{
		// Pure domain modules never import the station, tickets, tools, or engine.
		files: ["src/station/domain/**/*.mjs"],
		rules: {
			"no-restricted-imports": [
				"error",
				{
					patterns: [
						{
							group: [
								"../board-station*",
								"../../tickets/*",
								"../../tools/*",
								"../../engine*",
								"../../index*",
								"@oh-my-pi/*",
								"herdchestra3-host-omp*",
								"herdchestra3-host-omp-ui*",
							],
							message:
								"Domain modules are pure and point one way; they never import stations, tickets, tools, or host code.",
						},
					],
				},
			],
		},
	},
	{
		// host-omp imports core strictly by package name ("herdchestra3").
		files: ["host-omp/src/**/*.mjs"],
		languageOptions: {
			ecmaVersion: 2024,
			sourceType: "module",
		},
		rules: {
			"no-restricted-imports": [
				"error",
				{
					patterns: [
						{
							group: ["../src/*", "../../src/*", "../../../src/*"],
							message:
								"Import the core by package name (`herdchestra3`), never by a relative path.",
						},
						{
							group: [
								"herdchestra3-host-omp-ui",
								"herdchestra3-host-omp-ui/*",
								"../host-omp-ui/*",
								"../../host-omp-ui/*",
							],
							message:
								"host-omp and host-omp-ui are independent plugins and must never import each other.",
						},
					],
				},
			],
		},
	},
	{
		// host-omp-ui is independent: no host-omp imports, no relative core escapes.
		files: ["host-omp-ui/src/**/*.mjs"],
		languageOptions: {
			ecmaVersion: 2024,
			sourceType: "module",
		},
		rules: {
			"no-restricted-imports": [
				"error",
				{
					patterns: [
						{
							group: [
								"herdchestra3-host-omp",
								"herdchestra3-host-omp/*",
								"../host-omp/*",
								"../../host-omp/*",
							],
							message:
								"host-omp-ui is an independent plugin and must not import host-omp.",
						},
						{
							group: ["../src/*", "../../src/*", "../../../src/*"],
							message:
								"host-omp-ui must not reach into the core src/ tree.",
						},
					],
				},
			],
		},
	},
	{
		// UI bridge & manager stations follow the same synchronous Station rule.
		files: [
			"host-omp-ui/src/station/**/*.mjs",
			"host-omp-ui/src/manager/station.mjs",
		],
		languageOptions: {
			ecmaVersion: 2024,
			sourceType: "module",
		},
		rules: {
			...STATION_SYNC_RULES,
			"no-restricted-imports": [
				"error",
				{
					patterns: [
						{
							group: ["../host/*", "../../host/*"],
							message:
								"UI stations never import host/ modules directly; delegate through tickets.",
						},
					],
				},
			],
		},
	},
];
