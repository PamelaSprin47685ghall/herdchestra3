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
for (const [role, allowed, forbidden] of [
	["worker", workerTools, ["todo", "goal", "task", "todo_dispatch"]],
	["steward", ["read", "edit", "write", "todo_dispatch"], ["todo", "goal", "bash", "eval", "task", "todo_side", "mcp__docs_lookup"]],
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
		if (role === "worker") {
			expect(await handlers.get("tool_call")({ toolName: "mcp__docs_lookup", input: {} }, ctx)).toBeUndefined();
		}
	});
}

test("late MCP discovery stays out of Steward's tool selection", async () => {
	const { handlers, ctx, pi, infos } = start("steward");
	await handlers.get("session_start")({}, ctx);
	const name = "mcp__docs_summarize";
	infos.push({ name, sourceInfo: { source: "mcp" } });
	pi.getActiveTools().push(name);
	await handlers.get("before_agent_start")({}, ctx);
	expect(pi.getActiveTools()).not.toContain(name);
	expect(await handlers.get("tool_call")({ toolName: name, input: {} }, ctx)).toMatchObject({ block: true });
});

test("worker tool selection falls back to extension API without a live session", async () => {
	const { handlers, ctx, pi, extensionSelections, sessionSelections } = start("worker", { live: false });
	await handlers.get("session_start")({}, ctx);
	expect(pi.getActiveTools()).toEqual(workerTools);
	expect(extensionSelections).toEqual([pi.getActiveTools()]);
	expect(sessionSelections).toEqual([]);
});
