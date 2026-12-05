import { expect, test } from "bun:test";
import { installToolGate } from "../../host-omp/src/host/tool-gate.mjs";

const inventory = [
	...["todo", "bash", "eval", "task", "read", "edit", "write", "goal", "todo_dispatch", "todo_side"].map((name) => ({ name })),
	{ name: "mcp__docs_lookup", sourceInfo: { source: "mcp" } },
];

function start(role, { live = true, preserveTools = role === "worker" } = {}) {
	const handlers = new Map();
	const extensionSelections = [];
	const sessionSelections = [];
	const infos = [...inventory];
	const sessionManager = {};
	let active = infos.map(({ name }) => name);
	class AgentSession {
		sessionManager = sessionManager;
		getAllToolInfos() {
			return infos;
		}
		getEnabledToolNames() {
			return active;
		}
		async setActiveToolsByName(names) {
			expect(this).toBe(session);
			sessionSelections.push(names);
			active = names;
		}
	}
	const session = live ? new AgentSession() : null;
	const pi = {
		on: (event, handler) => handlers.set(event, handler),
		getAllTools: () => session?.getAllToolInfos() ?? infos,
		getActiveTools: () => active,
		async setActiveTools(names) {
			extensionSelections.push(names);
			active = names;
		},
	};
	const ctx = { sessionManager, cwd: "/tmp" };
	installToolGate({
		pi,
		roleOf: () => ({ role, preserveTools, epoch: 1, workerId: role === "worker" ? "W-001" : null }),
		writeQueue: { serializeWrite: (_n, _a, _c, run) => run() },
		protocolFor: () => ({}),
		loadOmp: async () => ({ AgentSession }),
	});
	return { handlers, ctx, pi, extensionSelections, sessionSelections, infos };
}

const workerTools = ["bash", "eval", "read", "edit", "write", "todo_side", "mcp__docs_lookup"];
const stewardTools = ["bash", "eval", "read", "edit", "write", "goal", "todo_dispatch", "mcp__docs_lookup"];
for (const [role, allowed, forbidden] of [
	["worker", workerTools, ["todo", "goal", "task", "todo_dispatch"]],
	["steward", stewardTools, ["todo", "task", "todo_side"]],
]) {
	test(`${role} enforces its tool surface, including MCP`, async () => {
		const { handlers, ctx, pi, extensionSelections, sessionSelections } = start(role);
		await handlers.get("session_start")({}, ctx);
		expect(pi.getActiveTools()).toEqual(allowed);
		expect(sessionSelections).toEqual(role === "steward" ? [] : [allowed]);
		expect(extensionSelections).toEqual(role === "steward" ? [allowed] : []);
		for (const name of forbidden) {
			expect(await handlers.get("tool_call")({ toolName: name, input: { path: "todo://T-001/value" } }, ctx)).toMatchObject({
				block: true,
			});
		}
		expect(await handlers.get("tool_call")({ toolName: "mcp__docs_lookup", input: {} }, ctx)).toBeUndefined();
		if (role === "steward") {
			expect(await handlers.get("tool_call")({ toolName: "goal", input: { op: "complete" } }, ctx)).toBeUndefined();
			expect(await handlers.get("tool_call")({ toolName: "bash", input: { command: "echo ok" } }, ctx)).toBeUndefined();
			expect(await handlers.get("tool_call")({ toolName: "read", input: { path: "README.md" } }, ctx)).toBeUndefined();
		}
	});
}

test("late MCP discovery enters Steward's tool selection and is callable", async () => {
	const { handlers, ctx, pi, infos } = start("steward");
	await handlers.get("session_start")({}, ctx);
	const name = "mcp__docs_summarize";
	infos.push({ name, sourceInfo: { source: "mcp" } });
	pi.getActiveTools().push(name);
	await handlers.get("before_agent_start")({}, ctx);
	expect(pi.getActiveTools()).toContain(name);
	expect(await handlers.get("tool_call")({ toolName: name, input: {} }, ctx)).toBeUndefined();
});

test("Steward preserves host-activated goal tool across Worker runs while Worker stays blocked", async () => {
	const handlers = new Map();
	const infos = [...inventory];
	const stewardManager = {};
	const workerManager = {};
	let stewardActive = infos.map(({ name }) => name).filter((name) => name !== "goal");
	let workerActive = infos.map(({ name }) => name);
	class AgentSession {
		constructor(sessionManager, getActive, setActive) {
			this.sessionManager = sessionManager;
			this.getEnabledToolNames = getActive;
			this.setActiveToolsByName = async (names) => setActive(names);
		}
		getAllToolInfos() {
			return infos;
		}
	}
	const stewardSession = new AgentSession(
		stewardManager,
		() => stewardActive,
		(names) => {
			stewardActive = names;
		},
	);
	const workerSession = new AgentSession(
		workerManager,
		() => workerActive,
		(names) => {
			workerActive = names;
		},
	);
	const pi = {
		on: (event, handler) => handlers.set(event, handler),
		getAllTools: () => infos,
		getActiveTools: () => stewardActive,
		async setActiveTools(names) {
			stewardActive = names;
		},
	};
	const stewardCtx = { sessionManager: stewardManager, session: stewardSession, cwd: "/tmp" };
	const workerCtx = { sessionManager: workerManager, session: workerSession, cwd: "/tmp", agent: { id: "W-001" } };
	installToolGate({
		pi,
		roleOf: (ctx) =>
			ctx === workerCtx
				? { role: "worker", preserveTools: true, epoch: 1, workerId: "W-001" }
				: { role: "steward", preserveTools: false, epoch: 1, workerId: null },
		writeQueue: { serializeWrite: (_n, _a, _c, run) => run() },
		protocolFor: () => ({}),
		loadOmp: async () => ({ AgentSession }),
	});

	// Non-goal session: hidden `goal` tool is not forced active.
	await handlers.get("session_start")({}, stewardCtx);
	expect(stewardActive).not.toContain("goal");

	// Host activates `/goal`, then a Worker runs before Steward's next turn.
	stewardActive = [...stewardActive, "goal"];
	await handlers.get("session_start")({}, workerCtx);
	expect(workerActive).not.toContain("goal");
	expect(await handlers.get("tool_call")({ toolName: "goal", input: { op: "complete" } }, workerCtx)).toMatchObject({
		block: true,
	});

	// Returning to Steward must retain host-activated `goal` and allow invoking it.
	await handlers.get("before_agent_start")({}, stewardCtx);
	expect(stewardActive).toContain("goal");
	expect(await handlers.get("tool_call")({ toolName: "goal", input: { op: "complete" } }, stewardCtx)).toBeUndefined();
});

test("worker tool selection falls back to extension API without a live session", async () => {
	const { handlers, ctx, pi, extensionSelections, sessionSelections } = start("worker", { live: false });
	await handlers.get("session_start")({}, ctx);
	expect(pi.getActiveTools()).toEqual(workerTools);
	expect(extensionSelections).toEqual([pi.getActiveTools()]);
	expect(sessionSelections).toEqual([]);
});

test("goal completion is blocked with remaining items while pending todos or active board work remain", async () => {
	const handlers = new Map();
	const sessionManager = {};
	let goalExecutions = 0;
	const goalTool = {
		name: "goal",
		async execute(_id, params) {
			goalExecutions += 1;
			return { content: [{ type: "text", text: `goal:${params?.op ?? "complete"}` }] };
		},
	};
	const infos = [
		...inventory.filter(({ name }) => name !== "goal"),
		goalTool,
	];
	let active = infos.map(({ name }) => name);
	let snapshot = {
		facts: [
			{ id: "F-001", covered: true, value: "finish everything", uncoveredSnippets: [] },
			{ id: "F-002", covered: false, value: "also add docs", uncoveredSnippets: ["also add docs"] },
		],
		todos: [
			{ id: "T-001", status: "done", value: "already done", ready: false, depend: [], inWorkerId: null },
			{ id: "T-002", status: "pending", value: "implement goal completion guard", ready: true, depend: [], inWorkerId: null },
			{ id: "T-003", status: "pending", value: "add regression tests", ready: false, depend: ["T-002"], inWorkerId: null },
			{ id: "T-004", status: "pending", value: "run worker verification", ready: false, depend: [], inWorkerId: "W-001" },
		],
		assumptions: [
			{ id: "A-001", kind: "complete", key: ["T-004"], value: "Worker finished check", ack: false },
		],
		workers: [
			{ id: "W-001", status: "running", todos: ["T-004"] },
		],
	};
	const session = {
		sessionManager,
		getAllToolInfos: () => infos,
		getEnabledToolNames: () => active,
		getToolByName: (name) => (name === "goal" ? goalTool : null),
	};
	const pi = {
		on: (event, handler) => handlers.set(event, handler),
		getAllTools: () => infos,
		getActiveTools: () => active,
		async setActiveTools(names) {
			active = names;
		},
	};
	const ctx = { sessionManager, session, cwd: "/tmp" };
	installToolGate({
		pi,
		roleOf: () => ({ role: "steward", preserveTools: false, epoch: 1, workerId: null }),
		writeQueue: { serializeWrite: (_n, _a, _c, run) => run() },
		protocolFor: () => ({ engine: { station: { snapshot: () => snapshot } } }),
		loadOmp: async () => ({}),
	});

	await handlers.get("session_start")({}, ctx);

	// Completing goal via tool_call hook is blocked and lists all unfinished items.
	const blockedCall = await handlers.get("tool_call")({ toolName: "goal", input: { op: "complete" } }, ctx);
	expect(blockedCall).toMatchObject({ block: true });
	expect(blockedCall.reason).toContain("T-002 [ready]: implement goal completion guard");
	expect(blockedCall.reason).toContain("T-003 [blocked on T-002]: add regression tests");
	expect(blockedCall.reason).toContain("T-004 [in worker W-001]: run worker verification");
	expect(blockedCall.reason).toContain("F-002: also add docs");
	expect(blockedCall.reason).toContain("A-001 [complete] (T-004): Worker finished check");
	expect(blockedCall.reason).toContain("W-001 [running]: T-004");
	expect(blockedCall.reason).not.toContain("T-001");

	// Calling wrapped goal.execute directly (including omitted op) is also blocked without running native goal.
	const blockedExec = await goalTool.execute("g1", { op: "complete" }, undefined, undefined, ctx);
	expect(blockedExec.isError).toBe(true);
	expect(blockedExec.details).toEqual({ code: "GOAL_INCOMPLETE" });
	expect(blockedExec.content[0].text).toContain("T-002 [ready]: implement goal completion guard");
	const blockedDefaultOp = await goalTool.execute("g2", {}, undefined, undefined, ctx);
	expect(blockedDefaultOp.isError).toBe(true);
	expect(goalExecutions).toBe(0);

	// Non-completing goal ops remain allowed while cards are pending.
	for (const op of ["get", "create", "pause", "resume", "drop"]) {
		expect(await handlers.get("tool_call")({ toolName: "goal", input: { op } }, ctx)).toBeUndefined();
		const res = await goalTool.execute(`g-${op}`, { op }, undefined, undefined, ctx);
		expect(res.isError).toBeUndefined();
		expect(res.content[0].text).toBe(`goal:${op}`);
	}
	expect(goalExecutions).toBe(5);

	// Once all todos are terminal (done/blocked) and no uncovered facts, open assumptions, or active workers remain, complete succeeds.
	snapshot = {
		facts: [
			{ id: "F-001", covered: true, value: "finish everything", uncoveredSnippets: [] },
			{ id: "F-002", covered: true, value: "also add docs", uncoveredSnippets: [] },
		],
		todos: [
			{ id: "T-001", status: "done", value: "already done", ready: false, depend: [], inWorkerId: null },
			{ id: "T-002", status: "done", value: "implement goal completion guard", ready: false, depend: [], inWorkerId: null },
			{ id: "T-003", status: "done", value: "add regression tests", ready: false, depend: [], inWorkerId: null },
			{ id: "T-004", status: "blocked", value: "run worker verification", ready: false, depend: [], inWorkerId: null },
		],
		assumptions: [
			{ id: "A-001", kind: "complete", key: ["T-004"], value: "Worker finished check", ack: true },
		],
		workers: [
			{ id: "W-001", status: "completed", todos: ["T-004"] },
		],
	};
	expect(await handlers.get("tool_call")({ toolName: "goal", input: { op: "complete" } }, ctx)).toBeUndefined();
	const allowedExec = await goalTool.execute("g3", { op: "complete" }, undefined, undefined, ctx);
	expect(allowedExec.isError).toBeUndefined();
	expect(allowedExec.content[0].text).toBe("goal:complete");
	expect(goalExecutions).toBe(6);
});

test("Steward execution tools require an active self-dispatched Worker slot while todo:// and orchestration tools stay open", async () => {
	const handlers = new Map();
	const sessionManager = {};
	let bashCalls = 0;
	const bashTool = {
		name: "bash",
		async execute() {
			bashCalls += 1;
			return { content: [{ type: "text", text: "ok" }] };
		},
	};
	const readTool = { name: "read", async execute() { return { content: [{ type: "text", text: "" }] }; } };
	const writeTool = { name: "write", async execute() { return { content: [{ type: "text", text: "" }] }; } };
	const infos = [
		...inventory.filter(({ name }) => name !== "bash" && name !== "read" && name !== "write"),
		readTool,
		writeTool,
		bashTool,
	];
	let active = infos.map(({ name }) => name);
	let snapshot = {
		facts: [{ id: "F-001", covered: true, value: "do task", uncoveredSnippets: [] }],
		todos: [{ id: "T-001", status: "pending", value: "do task", ready: true, depend: [], inWorkerId: null }],
		assumptions: [],
		workers: [],
	};
	const toolMap = new Map([["read", readTool], ["write", writeTool], ["bash", bashTool]]);
	const session = {
		sessionManager,
		getAllToolInfos: () => infos,
		getEnabledToolNames: () => active,
		getToolByName: (name) => toolMap.get(name) ?? null,
	};
	const pi = {
		on: (event, handler) => handlers.set(event, handler),
		getAllTools: () => infos,
		getActiveTools: () => active,
		async setActiveTools(names) {
			active = names;
		},
	};
	const ctx = { sessionManager, session, cwd: "/tmp" };
	installToolGate({
		pi,
		roleOf: () => ({ role: "steward", preserveTools: false, epoch: 1, workerId: null }),
		writeQueue: { serializeWrite: (_n, _a, _c, run) => run() },
		protocolFor: () => ({ engine: { station: { snapshot: () => snapshot } } }),
		loadOmp: async () => ({}),
	});

	await handlers.get("session_start")({}, ctx);

	// Before self-dispatch: todo:// read/write and todo_dispatch are allowed, but repo read/write and bash are blocked.
	expect(await handlers.get("tool_call")({ toolName: "read", input: { path: "todo://T-001" } }, ctx)).toBeUndefined();
	expect(await handlers.get("tool_call")({ toolName: "write", input: { path: "todo://new:s1/key", content: "do task" } }, ctx)).toBeUndefined();
	expect(await handlers.get("tool_call")({ toolName: "todo_dispatch", input: { todos: ["T-001"], model: "self" } }, ctx)).toBeUndefined();
	expect(await handlers.get("tool_call")({ toolName: "read", input: { path: "src/index.mjs" } }, ctx)).toMatchObject({ block: true });
	expect(await handlers.get("tool_call")({ toolName: "write", input: { path: "src/index.mjs", content: "x" } }, ctx)).toMatchObject({ block: true });
	expect(await handlers.get("tool_call")({ toolName: "bash", input: { command: "ls" } }, ctx)).toMatchObject({ block: true });
	const deniedBash = await bashTool.execute("b1", { command: "ls" }, undefined, undefined, ctx);
	expect(deniedBash.isError).toBe(true);
	expect(deniedBash.details).toEqual({ code: "DISPATCH_REQUIRED" });
	expect(bashCalls).toBe(0);

	// After explicit self-dispatch (`model: "self"`), Steward can invoke repo & shell tools.
	snapshot = {
		...snapshot,
		workers: [{ id: "W-001", status: "running", self: true, model: "self", todos: ["T-001"] }],
	};
	expect(await handlers.get("tool_call")({ toolName: "read", input: { path: "src/index.mjs" } }, ctx)).toBeUndefined();
	expect(await handlers.get("tool_call")({ toolName: "write", input: { path: "src/index.mjs", content: "x" } }, ctx)).toBeUndefined();
	expect(await handlers.get("tool_call")({ toolName: "bash", input: { command: "ls" } }, ctx)).toBeUndefined();
	const allowedBash = await bashTool.execute("b2", { command: "ls" }, undefined, undefined, ctx);
	expect(allowedBash.isError).toBeUndefined();
	expect(bashCalls).toBe(1);
});
