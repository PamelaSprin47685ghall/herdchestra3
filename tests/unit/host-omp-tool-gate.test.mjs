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
